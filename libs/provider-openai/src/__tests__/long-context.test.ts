import { OpenAiAdapter } from '../openai.adapter.js';
import { mockFetch, collectAsync } from '../../../sirius-core/src/__tests__/test-helpers.js';
import { expect, test } from 'bun:test';
import { OpenAiCompatService } from '@sirius/compat-openai';
import { toOpenAiRequest } from '../openai.mapper.js';
import { parseOpenAiStream } from '../openai.stream-parser.js';
const compat = new OpenAiCompatService();
test('Pi reasoning settings survive the OpenAI round trip', () => {
  const body = {
    model: 'qwen',
    messages: [{ role: 'user' as const, content: 'task' }],
    stream: true,
    chat_template_kwargs: { reasoning_effort: 'high' },
  };
  expect(toOpenAiRequest(compat.parseChatCompletionRequest(body, 'trial'))).toEqual(body);
});
test('reasoning and usage-only chunks survive the OpenAI round trip', async () => {
  const events = [
    { choices: [{ delta: { reasoning_content: 'work' } }] },
    { choices: [{ delta: { content: 'done' } }] },
    {
      choices: [],
      usage: {
        prompt_tokens: 506002,
        prompt_tokens_details: { cached_tokens: 506000 },
        completion_tokens: 2,
        completion_tokens_details: { reasoning_tokens: 1 },
        total_tokens: 506004,
      },
    },
  ];
  const chunks = [];
  for await (const event of parseOpenAiStream(
    new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('')),
  ))
    chunks.push(compat.formatStreamChunk(event, 'trial', 'qwen'));
  expect(chunks[0]?.choices[0]?.delta).toEqual(events[0]?.choices[0]?.delta);
  expect(chunks[2]?.usage).toEqual(events[2]?.usage);
});

test('Splash replay retains assistant reasoning and a bounded thinking budget only on the local target', () => {
  const body = {
    model: 'mlx-community/Qwen4-35B-A3B-4bit',
    messages: [{ role: 'assistant' as const, content: '', reasoning_content: 'prior work' }],
    stream: true,
    thinking_token_budget: 12288,
  };
  const unified = compat.parseChatCompletionRequest(body, 'local');
  expect(toOpenAiRequest(unified, true)).toEqual(body);
  expect(toOpenAiRequest(unified).messages[0]).not.toHaveProperty('reasoning_content');
  expect(toOpenAiRequest(unified)).not.toHaveProperty('thinking_token_budget');
  expect(toOpenAiRequest({ ...unified, model: 'other' }, true)).not.toHaveProperty(
    'thinking_token_budget',
  );
  expect(() =>
    compat.parseChatCompletionRequest({ ...body, thinking_token_budget: -2 }, 'local'),
  ).toThrow();
});

test('the local 16K high effort profile leaves 4K tokens for the answer unless explicitly overridden', () => {
  const input = {
    model: 'mlx-community/Qwen4-35B-A3B-4bit',
    messages: [{ role: 'user' as const, content: 'task' }],
    max_tokens: 16384,
    chat_template_kwargs: { reasoning_effort: 'high' },
  };
  const req = compat.parseChatCompletionRequest(input, 'local');
  expect(toOpenAiRequest(req, true).thinking_token_budget).toBe(12288);
  expect(toOpenAiRequest({ ...req, thinkingTokenBudget: 4096 }, true).thinking_token_budget).toBe(
    4096,
  );
  expect(toOpenAiRequest(req)).not.toHaveProperty('thinking_token_budget');
  expect(toOpenAiRequest({ ...req, templateEffort: 'none' }, true)).not.toHaveProperty(
    'thinking_token_budget',
  );
});

test('assistant history stays local when a route falls back to a remote OpenAI provider', async () => {
  const original = process.env.SIRIUS_QWEN_SPLASH;
  const bodies: Record<string, unknown>[] = [];
  const restore = mockFetch(async (req) => {
    bodies.push((await (req as Request).json()) as Record<string, unknown>);
    return new Response('data: [DONE]\n\n');
  });
  try {
    process.env.SIRIUS_QWEN_SPLASH = '1';
    const model = 'mlx-community/Qwen4-35B-A3B-4bit';
    const request = compat.parseChatCompletionRequest(
      {
        model,
        stream: true,
        thinking_token_budget: 256,
        messages: [
          {
            role: 'assistant',
            content: '',
            reasoning_content: 'prior work',
            tool_calls: [
              { id: 'a', type: 'function', function: { name: 'read', arguments: '{}' } },
            ],
          },
          { role: 'tool', content: 'result', tool_call_id: 'a' },
        ],
      },
      'local',
    );
    for (const url of ['http://127.0.0.1:18443', 'https://example.org']) {
      const adapter = new OpenAiAdapter('', url);
      await collectAsync(adapter.streamResponse(request));
    }
    expect(bodies[0]?.messages).toMatchObject([
      { reasoning_content: 'prior work', tool_calls: [{ id: 'a' }] },
      { tool_call_id: 'a' },
    ]);
    expect(JSON.stringify(bodies[1])).not.toContain('prior work');
    expect(bodies[1]).not.toHaveProperty('thinking_token_budget');
  } finally {
    restore();
    if (original === undefined) delete process.env.SIRIUS_QWEN_SPLASH;
    else process.env.SIRIUS_QWEN_SPLASH = original;
  }
});

for (const model of ['local/Qwen4-35B-A3B-oQ4e-mtp', 'Jundot/Qwen4-35B-A3B-oQ4h-mtp']) {
  test(`${model} preserves reasoning only on the local Splash route`, () => {
    const body = {
      model,
      messages: [
        {
          role: 'assistant' as const,
          content: '',
          reasoning_content: 'prior work',
        },
      ],
      stream: true,
      thinking_token_budget: 12288,
    };
    const unified = compat.parseChatCompletionRequest(body, 'local');
    expect(toOpenAiRequest(unified, true)).toEqual(body);
    expect(toOpenAiRequest(unified)).not.toHaveProperty('thinking_token_budget');
    expect(toOpenAiRequest(unified).messages[0]).not.toHaveProperty('reasoning_content');
  });
}
