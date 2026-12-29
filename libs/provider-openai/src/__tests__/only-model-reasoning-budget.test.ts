import { afterEach, expect, test } from 'bun:test';
import { OpenAiCompatService } from '@sirius/compat-openai';
import { OpenAiAdapter } from '../openai.adapter.js';
import { toOpenAiRequest } from '../openai.mapper.js';
import { captureFetch, saveOnlyModelEnv, setOnlyModel } from './only-model-env';

const model = 'only-model';
const restoreEnv = saveOnlyModelEnv();
const realFetch = globalThis.fetch;
afterEach(() => {
  restoreEnv();
  globalThis.fetch = realFetch;
});
const parse = (extra: Record<string, unknown>, id = model) =>
  new OpenAiCompatService().parseChatCompletionRequest(
    { model: id, messages: [{ role: 'user' as const, content: 'task' }], ...extra },
    'req-1',
  );
const reply = (body: Record<string, unknown>) => Response.json({
  id: 'r', object: 'chat.completion', created: 1, model: body.model,
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});
const sent = async (adapter: OpenAiAdapter, extra: Record<string, unknown>, id = model) => {
  const bodies = captureFetch(reply);
  await adapter.createResponse(parse(extra, id));
  return bodies[0]!;
};

test('forwards the reasoning budget as reasoning_budget_tokens', async () => {
  setOnlyModel({ model });
  const body = await sent(new OpenAiAdapter('k', 'https://upstream.test'), { thinking_token_budget: 8192 });
  expect(body.reasoning_budget_tokens).toBe(8192);
  expect(body).not.toHaveProperty('thinking_token_budget');
});

test('the agentic mapper flag alone drives the budget', () => {
  const req = parse({ thinking_token_budget: 8192 });
  expect(toOpenAiRequest(req, false, true).reasoning_budget_tokens).toBe(8192);
  setOnlyModel({ model });
  expect(toOpenAiRequest(req)).not.toHaveProperty('reasoning_budget_tokens');
});

test('requests without a budget, other models and no only model are unchanged', async () => {
  setOnlyModel({ model });
  const adapter = new OpenAiAdapter('k', 'https://upstream.test');
  expect(await sent(adapter, {})).not.toHaveProperty('reasoning_budget_tokens');
  const other = await sent(adapter, { thinking_token_budget: 8192, seed: 3 }, 'other');
  expect(other).not.toHaveProperty('reasoning_budget_tokens');
  expect(other).not.toHaveProperty('seed');
  setOnlyModel({});
  expect(await sent(adapter, { thinking_token_budget: 8192 })).not.toHaveProperty('reasoning_budget_tokens');
});

test('SIRIUS_ONLY_PROVIDER selects which provider serves the only model', async () => {
  setOnlyModel({ model, provider: 'hosted' });
  const openai = await sent(new OpenAiAdapter('k', 'https://upstream.test'), { thinking_token_budget: 8192 });
  expect(openai).not.toHaveProperty('reasoning_budget_tokens');
  const hosted = await sent(new OpenAiAdapter('k', 'https://upstream.test', { name: 'hosted' }), { thinking_token_budget: 8192 });
  expect(hosted.reasoning_budget_tokens).toBe(8192);
});
