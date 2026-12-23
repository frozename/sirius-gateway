import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Drives the real stdio entry point as a subprocess. The SDK's
 * StdioServerTransport caps its read buffer at 10 MiB and closes itself
 * when one incoming JSON-RPC line grows past it; the server has to say
 * so on stderr and exit non-zero instead of ending quietly with status 0,
 * which leaves the client with no reason for the lost session.
 */

const BIN = join(import.meta.dir, '..', 'bin', 'sirius-mcp.ts');
const READ_BUFFER_LIMIT = 10 * 1024 * 1024;
const CONTENT_MARKER = 'request-content-marker';
const OVERFLOW_LINE = `sirius-mcp: stdio transport closed: a message on stdin exceeded the ${READ_BUFFER_LIMIT}-byte read buffer limit`;

let scratch = '';

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'sirius-mcp-stdio-'));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function spawnServer() {
  return Bun.spawn([process.execPath, BIN], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      LLAMACTL_PROVIDERS_FILE: join(scratch, 'sirius-providers.yaml'),
      LLAMACTL_MCP_AUDIT_DIR: join(scratch, 'audit'),
      SIRIUS_URL: 'http://127.0.0.1:1', // unreachable on purpose
    },
  });
}

/**
 * Exactly one byte over the limit and no newline: the server has to read
 * every byte before the buffer overflows, so the write always drains and
 * the outcome does not depend on pipe timing.
 */
function oversizedLine(): string {
  const prefix = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"sirius.chat","arguments":{"pad":"${CONTENT_MARKER}`;
  return prefix + 'x'.repeat(READ_BUFFER_LIMIT + 1 - prefix.length);
}

function closeQuietly(sink: { end(): unknown }): void {
  try {
    sink.end();
  } catch {
    // the server already exited and closed its end of the pipe
  }
}

describe('sirius-mcp stdio entry point', () => {
  test('an oversized line names the cause on stderr and exits 1 while stdin stays open', async () => {
    const proc = spawnServer();
    try {
      const output = Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const payload = oversizedLine();
      expect(Buffer.byteLength(payload)).toBe(READ_BUFFER_LIMIT + 1);
      proc.stdin.write(payload);
      await proc.stdin.flush();

      const [exitCode, stdout, stderr] = await output;
      const lines = stderr.trimEnd().split('\n');

      expect(exitCode).toBe(1);
      expect(stdout).toBe('');
      expect(lines.filter((line) => line.includes('transport closed'))).toEqual([OVERFLOW_LINE]);
      expect(lines.at(-1)).toBe(OVERFLOW_LINE);
      expect(stderr).not.toContain(CONTENT_MARKER);
    } finally {
      closeQuietly(proc.stdin);
      proc.kill();
    }
  }, 30_000);

  test('a normal session that ends at stdin EOF still exits 0 without a failure line', async () => {
    const proc = spawnServer();
    try {
      const output = Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      const initialize = {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'stdio-test', version: '0.0.0' },
        },
      };
      proc.stdin.write(`${JSON.stringify(initialize)}\n`);
      await proc.stdin.flush();
      proc.stdin.end();

      const [exitCode, stdout, stderr] = await output;
      const response = JSON.parse(stdout.trim().split('\n')[0] ?? '{}') as {
        id?: number;
        result?: { serverInfo?: { name?: string } };
      };

      expect(exitCode).toBe(0);
      expect(response.id).toBe(1);
      expect(response.result?.serverInfo?.name).toBeString();
      expect(stderr).toBe('sirius-mcp: ready (stdio)\n');
    } finally {
      proc.kill();
    }
  }, 30_000);
});
