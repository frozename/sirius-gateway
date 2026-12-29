import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAiAdapter } from '@sirius/provider-openai';
import { ProviderRegistry } from '@sirius/core';
import { adapterFor, reconcileFromFileProviders, servedModels } from '../fromfile-provider.module.js';
import type { SiriusProviderFileEntry } from '../loader.js';

const dir = mkdtempSync(join(tmpdir(), 'serves-'));
const key = join(dir, 'upstream.key');
writeFileSync(key, 'test-key\n');
const entry = (over: Partial<SiriusProviderFileEntry> & Record<string, unknown> = {}): SiriusProviderFileEntry => ({
  name: 'hosted', kind: 'openai-compatible', baseUrl: 'https://upstream.test/v1', apiKeyRef: key,
  serves: [{ id: 'big', tools: true, contextWindow: 1048576, maxOutputTokens: 65536 }, 'small'], ...over,
});

test('serves lists models with their capabilities, a bare id meaning no tools', () => {
  expect(servedModels(entry())).toEqual([
    { id: 'big', tools: true, contextWindow: 1048576, maxOutputTokens: 65536 },
    { id: 'small', tools: false },
  ]);
  expect(servedModels(entry({ serves: undefined }))).toBeUndefined();
});

test.each([
  ['empty', []],
  ['not a list', 'big'],
  ['unknown key', [{ id: 'big', tool: true }]],
  ['twice', ['big', 'big']],
  ['blank id', [{ id: ' ' }]],
  ['padded id', [' big']],
  ['tools as text', [{ id: 'big', tools: 'yes' }]],
  ['zero window', [{ id: 'big', contextWindow: 0 }]],
  ['fractional limit', [{ id: 'big', maxOutputTokens: 1.5 }]],
  ['not a model', [42]],
])('a malformed serves list (%s) rejects the entry', (_, serves) => {
  expect(() => servedModels(entry({ serves }))).toThrow();
});

test('an entry with serves becomes a named OpenAI adapter on the upstream root', async () => {
  const adapter = adapterFor(entry());
  expect(adapter).toBeInstanceOf(OpenAiAdapter);
  expect(adapter.name).toBe('hosted');
  const seen: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push(String(url), String((init.headers as Record<string, string>).Authorization));
    return Response.json({ data: [{ id: 'big', owned_by: 'x' }, { id: 'small' }, { id: 'other' }] });
  }) as typeof fetch;
  try {
    const models = await adapter.listModels();
    expect(seen).toEqual(['https://upstream.test/v1/models', 'Bearer test-key']);
    expect(models.map((m) => m.id)).toEqual(['big', 'small']);
    expect(models[0]).toMatchObject({ provider: 'hosted', agentic: true, contextWindow: 1048576, maxOutputTokens: 65536 });
    expect(models[1]).not.toHaveProperty('agentic');
  } finally {
    globalThis.fetch = real;
  }
});

test.each([
  ['a kind without the OpenAI wire', { kind: 'anthropic' as const }],
  ['a baseUrl without /v1', { baseUrl: 'https://upstream.test' }],
  ['a key file that is missing', { apiKeyRef: join(dir, 'absent.key') }],
])('serves with %s rejects the entry', (_, over) => {
  expect(() => adapterFor(entry(over))).toThrow();
});

test('entries without serves keep the existing translator', () => {
  expect(adapterFor(entry({ serves: undefined }))).not.toBeInstanceOf(OpenAiAdapter);
});

test('reload skips a bad serves entry and keeps the good one', () => {
  const file = join(dir, 'providers.yaml');
  writeFileSync(file, `providers:
  - name: good
    kind: openai-compatible
    baseUrl: https://upstream.test/v1
    apiKeyRef: ${key}
    serves: [{id: big, tools: true}]
  - name: bad
    kind: openai-compatible
    baseUrl: https://upstream.test/v1
    apiKeyRef: ${key}
    serves: [{id: big, tool: true}]
`);
  const registry = new ProviderRegistry();
  const { result } = reconcileFromFileProviders(file, registry, []);
  expect(result.added).toEqual(['good']);
  expect(result.skipped.map((s) => s.name)).toEqual(['bad']);
  expect(registry.get('good')).toBeInstanceOf(OpenAiAdapter);
});

test('a misspelled entry key rejects the entry instead of falling back to text only', () => {
  expect(() => adapterFor(entry({ serves: undefined, serve: ['big'] }))).toThrow(/unknown keys: serve/);
  expect(() => adapterFor(entry({ ownership: { owner: 'x' } }))).not.toThrow();
});

test('serves needs https unless the upstream is on this machine', () => {
  expect(() => adapterFor(entry({ baseUrl: 'http://upstream.test/v1' }))).toThrow(/https/);
  expect(adapterFor(entry({ baseUrl: 'http://127.0.0.1:8080/v1' }))).toBeInstanceOf(OpenAiAdapter);
});

test('a reload that rejects an entry removes its old adapter, and its key, from service', () => {
  const file = join(dir, 'reload.yaml');
  const yaml = (k: string) => `providers:
  - name: hosted
    kind: openai-compatible
    baseUrl: https://upstream.test/v1
    apiKeyRef: ${k}
    serves: [{id: big, tools: true}]
`;
  writeFileSync(file, yaml(key));
  const registry = new ProviderRegistry();
  const first = reconcileFromFileProviders(file, registry, []);
  expect(registry.get('hosted')).toBeInstanceOf(OpenAiAdapter);
  writeFileSync(file, yaml(join(dir, 'revoked.key')));
  const second = reconcileFromFileProviders(file, registry, first.ownedAfter);
  expect(registry.get('hosted')).toBeUndefined();
  expect(second.result.removed).toEqual(['hosted']);
  expect(second.result.skipped.map((s) => s.name)).toEqual(['hosted']);
});
