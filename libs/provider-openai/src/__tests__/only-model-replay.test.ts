import { afterEach, expect, test } from 'bun:test';
import { OpenAiCompatService } from '@sirius/compat-openai';
import { OpenAiAdapter } from '../openai.adapter.js';
import { fromOpenAiResponse } from '../openai.mapper.js';
import { parseOpenAiStream } from '../openai.stream-parser.js';
import { captureFetch, saveOnlyModelEnv, setOnlyModel } from './only-model-env';

const restoreEnv = saveOnlyModelEnv();
const realFetch = globalThis.fetch;
afterEach(() => {
  restoreEnv();
  globalThis.fetch = realFetch;
});

test('the only model replays tool reasoning and keeps the seed only on its own route', async () => {
  const model = 'only-model';
  setOnlyModel({ model });
  const compat = new OpenAiCompatService();
  const call = { id: 'one', type: 'function' as const, function: { name: 'receipt', arguments: '{}' } };
  const message = { role: 'assistant' as const, content: '', reasoning_content: 'prior work', tool_calls: [call] };
  const raw = (id: unknown) => ({ id: 'one', object: 'chat.completion', created: 1, model: id, choices: [{ index: 0, message, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } });
  const bodies = captureFetch((body) => Response.json(raw(body.model)));
  const adapter = new OpenAiAdapter('k', 'https://upstream.test');
  const req = compat.parseChatCompletionRequest({ model, reasoning_effort: 'high', seed: 42, messages: [message] }, 'test');
  const result = compat.formatChatCompletionResponse(await adapter.createResponse(req));
  expect(result.choices[0]?.message).toHaveProperty('reasoning_content', 'prior work');
  const mapped = bodies[0]!;
  expect((mapped.messages as unknown[])[0]).toEqual(message);
  expect(mapped).toHaveProperty('seed', 42);
  expect(mapped.reasoning_effort).toBe('high');

  const other = compat.formatChatCompletionResponse(await adapter.createResponse({ ...req, model: 'other' }));
  expect((bodies[1]!.messages as unknown[])[0]).not.toHaveProperty('reasoning_content');
  expect(bodies[1]).not.toHaveProperty('seed');
  expect(other.choices[0]?.message).not.toHaveProperty('reasoning_content');
});

test('the mapper returns reasoning only when told the model is agentic', () => {
  const call = { id: 'one', type: 'function' as const, function: { name: 'receipt', arguments: '{}' } };
  const raw = { id: 'one', object: 'chat.completion', created: 1, model: 'only-model', choices: [{ index: 0, message: { role: 'assistant' as const, content: '', reasoning_content: 'prior work', tool_calls: [call] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
  setOnlyModel({ model: 'only-model' });
  expect(fromOpenAiResponse(raw, 'openai', 1).metadata).toBeUndefined();
  expect(fromOpenAiResponse(raw, 'openai', 1, true).metadata).toEqual({ reasoningContent: 'prior work' });
});

test('exiting a live SSE iterator cancels its transport', async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"one"}}]}\n\n'));
    },
    cancel() { cancelled = true; },
  });
  for await (const _ of parseOpenAiStream(new Response(stream))) break;
  expect(cancelled).toBe(true);
});
