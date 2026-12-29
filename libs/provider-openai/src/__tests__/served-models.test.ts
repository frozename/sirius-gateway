import { afterEach, expect, test } from 'bun:test';
import type { UnifiedAiRequest } from '@sirius/core';
import { toCapabilityMatrix } from '@sirius/model-registry';
import { OpenAiAdapter } from '../openai.adapter.js';
import { parseOpenAiStream } from '../openai.stream-parser.js';
import { saveOnlyModelEnv, setOnlyModel } from './only-model-env';

const real = globalThis.fetch;
const restoreEnv = saveOnlyModelEnv();
afterEach(() => { globalThis.fetch = real; restoreEnv(); });
const adapter = () => new OpenAiAdapter('k', 'https://upstream.test', {
  name: 'hosted', models: [{ id: 'big', tools: true }, { id: 'small', tools: false }],
});
const call = { id: 'c1', type: 'function' as const, function: { name: 'read', arguments: '{}' } };
const request = (model: string): UnifiedAiRequest => ({
  model, stream: false, seed: 7, thinkingTokenBudget: 4096,
  tools: [{ type: 'function', function: { name: 'read', parameters: {} } }],
  messages: [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: '', reasoningContent: 'earlier', toolCalls: [call] },
  ],
} as UnifiedAiRequest);
const capture = (reply: object) => {
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(reply);
  }) as typeof fetch;
  return bodies;
};
const reply = (model: string) => ({
  id: 'r', object: 'chat.completion', created: 1, model,
  choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: '', reasoning_content: 'now', tool_calls: [call] } }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
});

test('a model served with tools gets seed, reasoning budget and reasoning replay both ways', async () => {
  const bodies = capture(reply('big'));
  const res = await adapter().createResponse(request('big'));
  expect(bodies[0]).toMatchObject({ seed: 7, reasoning_budget_tokens: 4096, tools: [{ function: { name: 'read' } }] });
  expect((bodies[0]!.messages as Record<string, unknown>[])[1]).toHaveProperty('reasoning_content', 'earlier');
  expect(res.provider).toBe('hosted');
  expect(res.metadata).toEqual({ reasoningContent: 'now' });
});

test('a model served without tools gets none of that', async () => {
  const bodies = capture(reply('small'));
  const res = await adapter().createResponse(request('small'));
  expect(bodies[0]).not.toHaveProperty('seed');
  expect(bodies[0]).not.toHaveProperty('reasoning_budget_tokens');
  expect((bodies[0]!.messages as Record<string, unknown>[])[1]).not.toHaveProperty('reasoning_content');
  expect(res.metadata).toBeUndefined();
});

const sse = (...lines: string[]) => new Response(lines.map((l) => `data: ${l}\n\n`).join(''));
test('a served provider reports an upstream error frame; the default parser still skips it', async () => {
  const frame = () => sse('{"error":{"code":"insufficient_credits"}}', '[DONE]');
  const served: string[] = [];
  for await (const e of parseOpenAiStream(frame(), { streamErrors: true })) served.push(e.type);
  expect(served[0]).toBe('error');
  const plain: string[] = [];
  for await (const e of parseOpenAiStream(frame())) plain.push(e.type);
  expect(plain).not.toContain('error');
});

test('the served stream path forwards tools and reports error frames', async () => {
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return sse('{"error":{"code":"insufficient_credits"}}');
  }) as typeof fetch;
  const events = [];
  for await (const e of adapter().streamResponse({ ...request('big'), stream: true })) events.push(e);
  expect(bodies[0]).toMatchObject({ stream: true, seed: 7 });
  expect(events[0]).toMatchObject({ type: 'error' });
});

test('capabilities come from the provider listing, not from an environment switch', () => {
  const info = { id: 'big', provider: 'hosted', agentic: true, maxOutputTokens: 65536, contextWindow: 1048576 };
  const m = toCapabilityMatrix(info, 'hosted');
  expect(m.capabilities).toMatchObject({ tools: true, jsonMode: true, chat: true });
  expect(m.maxOutputTokens).toBe(65536);
  expect(m.contextWindow).toBe(1048576);
  expect(toCapabilityMatrix({ id: 'small', provider: 'hosted' }, 'hosted').capabilities.tools).toBe(false);
  setOnlyModel({ model: 'small' });
  expect(toCapabilityMatrix({ id: 'small', provider: 'openai' }, 'openai').capabilities.tools).toBe(false);
});

test('the only model is marked agentic only when its owner matches', async () => {
  globalThis.fetch = (async () => Response.json({ data: [
    { id: 'only-model', owned_by: 'someone-else' },
    { id: 'other', owned_by: 'example-owner' },
  ] })) as unknown as typeof fetch;
  const plain = new OpenAiAdapter('k', 'https://upstream.test');
  setOnlyModel({ model: 'only-model', ownedBy: 'example-owner' });
  const listed = await plain.listModels();
  expect(listed.map((m) => m.id)).toEqual(['only-model', 'other']);
  expect(listed.some((m) => m.agentic)).toBe(false);
  setOnlyModel({ model: 'only-model' });
  const [only, other] = await plain.listModels();
  expect(only).toMatchObject({ id: 'only-model', agentic: true });
  expect(only).not.toHaveProperty('exactId');
  expect(other).not.toHaveProperty('agentic');
  setOnlyModel({ model: 'only-model', provider: 'hosted' });
  expect((await plain.listModels()).some((m) => m.agentic)).toBe(false);
});

test('the built-in adapter keeps its name and its full listing', async () => {
  globalThis.fetch = (async () => Response.json({ data: [{ id: "a" }, { id: "b" }] })) as unknown as typeof fetch;
  const plain = new OpenAiAdapter('k', 'https://upstream.test');
  expect(plain.name).toBe('openai');
  expect((await plain.listModels()).map((m) => m.id)).toEqual(['a', 'b']);
});

test('a served model keeps its exact id, slash included', async () => {
  globalThis.fetch = (async () => Response.json({ data: [{ id: 'org/big' }] })) as unknown as typeof fetch;
  const a = new OpenAiAdapter('k', 'https://upstream.test', { name: 'hosted', models: [{ id: 'org/big', tools: true }] });
  const [info] = await a.listModels();
  expect(info).toMatchObject({ id: 'org/big', exactId: true, agentic: true });
  expect(toCapabilityMatrix(info!, 'hosted').modelId).toBe('org/big');
  expect(toCapabilityMatrix({ id: 'org/big', provider: 'x' }, 'x').modelId).toBe('big');
});
