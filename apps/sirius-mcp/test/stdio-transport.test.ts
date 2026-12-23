import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Drives the real stdio entry point as a subprocess. The SDK's
 * StdioServerTransport caps its read buffer at 10 MiB and closes itself
 * when one incoming JSON-RPC line grows past it; the server has to say
 * so on stderr and exit non-zero instead of ending quietly with status 0,
 * which leaves the client with no reason for the lost session. A tool call
 * already running when that happens still has to finish and write its
 * audit entry before the process ends.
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

function spawnServer(siriusUrl = 'http://127.0.0.1:1' /* unreachable on purpose */) {
  return Bun.spawn([process.execPath, BIN], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      LLAMACTL_PROVIDERS_FILE: join(scratch, 'sirius-providers.yaml'),
      LLAMACTL_MCP_AUDIT_DIR: join(scratch, 'audit'),
      SIRIUS_URL: siriusUrl,
    },
  });
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'stdio-test', version: '0.0.0' },
  },
};

function jsonLines(...messages: unknown[]): string {
  return messages.map((message) => `${JSON.stringify(message)}\n`).join('');
}

function auditedTools(): string[] {
  const dir = join(scratch, 'audit');
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  return files
    .flatMap((file) => readFileSync(join(dir, file), 'utf8').split('\n'))
    .filter((line) => line.length > 0)
    .map((line) => (JSON.parse(line) as { tool: string }).tool);
}

/** Collects a pipe's text and lets a test wait until some text has arrived. */
function watchText(stream: ReadableStream<Uint8Array>) {
  let text = '';
  let ended = false;
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const done = (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stream) {
        text += decoder.decode(chunk, { stream: true });
        changed();
      }
      text += decoder.decode();
      return text;
    } finally {
      ended = true;
      changed();
    }
  })();
  function waitFor(needle: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (text.includes(needle)) {
          listeners.delete(check);
          resolve();
        } else if (ended) {
          listeners.delete(check);
          reject(new Error(`stream ended without ${JSON.stringify(needle)}: ${JSON.stringify(text)}`));
        }
      };
      listeners.add(check);
      check();
    });
  }
  return { done, waitFor };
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

  test('a tool call in flight when the transport fails finishes and writes its audit entry before exit 1', async () => {
    let markReceived!: () => void;
    const received = new Promise<void>((resolve) => {
      markReceived = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let answered = 0;
    const gateway = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        await request.text();
        markReceived();
        await released;
        answered += 1;
        return Response.json({
          id: 'chatcmpl-in-flight',
          object: 'chat.completion',
          model: 'fixture-model',
          created: 0,
          choices: [
            { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
          ],
        });
      },
    });
    const proc = spawnServer(`http://127.0.0.1:${gateway.port}`);
    try {
      const stdout = new Response(proc.stdout).text();
      const stderr = watchText(proc.stderr);

      proc.stdin.write(
        jsonLines(
          INITIALIZE,
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'sirius.chat',
              arguments: { model: 'fixture-model', messages: [{ role: 'user', content: 'hi' }] },
            },
          },
        ),
      );
      await proc.stdin.flush();
      await received;

      proc.stdin.write(oversizedLine());
      await proc.stdin.flush();
      await stderr.waitFor(`${OVERFLOW_LINE}\n`);
      expect(auditedTools()).toEqual([]);
      release();

      const [exitCode, stderrText] = await Promise.all([proc.exited, stderr.done, stdout]);
      expect(exitCode).toBe(1);
      expect(answered).toBe(1);
      expect(auditedTools()).toEqual(['sirius.chat']);
      expect(stderrText).toBe(`sirius-mcp: ready (stdio)\n${OVERFLOW_LINE}\n`);
      expect(stderrText).not.toContain(CONTENT_MARKER);
    } finally {
      release();
      closeQuietly(proc.stdin);
      proc.kill();
      await gateway.stop(true);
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
      proc.stdin.write(jsonLines(INITIALIZE));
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
