import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { buildSiriusMcpServer } from '../src/server.js';

/**
 * Pins how the pinned `@modelcontextprotocol/sdk` validates tool-call
 * input before any sirius handler runs. Since SDK 1.32 a `tools/call`
 * without `arguments` is validated as `{}`; since SDK 1.30 a rejected
 * call names each failing field. A rejected call must never reach
 * sirius-api or the audit log.
 */

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };
let runtimeDir = '';
let auditDir = '';
let fetched: string[] = [];

beforeEach(() => {
  runtimeDir = mkdtempSync(join(tmpdir(), 'sirius-mcp-input-runtime-'));
  auditDir = mkdtempSync(join(tmpdir(), 'sirius-mcp-input-audit-'));
  fetched = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    fetched.push(String(input));
    return new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, originalEnv, {
    LLAMACTL_PROVIDERS_FILE: join(runtimeDir, 'sirius-providers.yaml'),
    LLAMACTL_MCP_AUDIT_DIR: auditDir,
    SIRIUS_URL: 'http://127.0.0.1:3000',
  });
  writeFileSync(
    join(runtimeDir, 'sirius-providers.yaml'),
    stringifyYaml({ providers: [{ name: 'openai', kind: 'openai' }] }),
  );
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, originalEnv);
  rmSync(runtimeDir, { recursive: true, force: true });
  rmSync(auditDir, { recursive: true, force: true });
});

async function connected(): Promise<Client> {
  const server = buildSiriusMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

interface ToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text: string }>;
}

function textOf(result: unknown): string {
  return (result as ToolResult).content?.[0]?.text ?? '';
}

function auditLines(): Array<Record<string, unknown>> {
  if (!existsSync(auditDir)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const f of readdirSync(auditDir).filter((name) => name.startsWith('sirius-'))) {
    for (const line of readFileSync(join(auditDir, f), 'utf8').trim().split('\n')) {
      if (line) out.push(JSON.parse(line));
    }
  }
  return out;
}

describe('@sirius/mcp tool-call input', () => {
  test('sirius.providers.list runs when tools/call omits arguments', async () => {
    const client = await connected();
    const result = await client.callTool({ name: 'sirius.providers.list' });

    expect((result as ToolResult).isError).toBeUndefined();
    const parsed = JSON.parse(textOf(result)) as { count: number; providers: Array<{ name: string }> };
    expect(parsed.count).toBe(1);
    expect(parsed.providers[0]!.name).toBe('openai');
    const audits = auditLines();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.tool).toBe('sirius.providers.list');
    expect(audits[0]!.input).toEqual({});
  });

  test('sirius.models.list and sirius.health.all run when tools/call omits arguments', async () => {
    const client = await connected();
    const models = await client.callTool({ name: 'sirius.models.list' });
    const health = await client.callTool({ name: 'sirius.health.all' });

    expect((models as ToolResult).isError).toBeUndefined();
    expect((health as ToolResult).isError).toBeUndefined();
    expect(JSON.parse(textOf(models))).toMatchObject({ ok: true, status: 200 });
    expect(JSON.parse(textOf(health))).toMatchObject({
      gateway: { ok: true, status: 200 },
      providers: { ok: true, status: 200 },
    });
    expect(fetched.sort()).toEqual([
      'http://127.0.0.1:3000/health',
      'http://127.0.0.1:3000/providers/health',
      'http://127.0.0.1:3000/v1/models',
    ]);
    expect(auditLines().map((a) => a.tool).sort()).toEqual([
      'sirius.health.all',
      'sirius.models.list',
    ]);
  });

  test('tools with required input reject omitted arguments by field and never run', async () => {
    const yamlPath = join(runtimeDir, 'sirius-providers.yaml');
    const yamlBefore = readFileSync(yamlPath, 'utf8');
    const client = await connected();
    const cases: Array<{ name: string; fields: string[] }> = [
      { name: 'sirius.providers.deregister', fields: ['name'] },
      { name: 'sirius.chat', fields: ['model', 'messages'] },
      { name: 'sirius.embed', fields: ['model', 'input'] },
    ];

    for (const { name, fields } of cases) {
      const result = await client.callTool({ name });
      const text = textOf(result);
      expect((result as ToolResult).isError).toBe(true);
      expect(text).toContain(`Input validation error: Invalid arguments for tool ${name}:`);
      for (const field of fields) expect(text).toMatch(new RegExp(` at ${field}$`, 'm'));
    }

    expect(fetched).toEqual([]);
    expect(auditLines()).toEqual([]);
    expect(readFileSync(yamlPath, 'utf8')).toBe(yamlBefore);
  });

  test('invalid arguments report one line per failing field and never reach sirius-api', async () => {
    const client = await connected();
    const result = await client.callTool({
      name: 'sirius.chat',
      arguments: { model: 7, messages: [] },
    });

    expect((result as ToolResult).isError).toBe(true);
    const [, issues = ''] = textOf(result).split('Invalid arguments for tool sirius.chat: ');
    const lines = issues.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\S.* at model$/);
    expect(lines[1]).toMatch(/^\S.* at messages$/);
    expect(issues).not.toContain('"code"');
    expect(fetched).toEqual([]);
    expect(auditLines()).toEqual([]);
  });
});
