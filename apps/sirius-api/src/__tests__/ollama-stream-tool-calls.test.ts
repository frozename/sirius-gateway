import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ChatCompletionsController } from '../controllers/chat-completions.controller';
import { GatewayService } from '../gateway.service';
import { PolicyService } from '@sirius/policy';
import { OpenAiCompatService } from '@sirius/compat-openai';
import type { OpenAiChatCompletionChunk } from '@sirius/compat-openai';
import { LatencyTracker, StreamingObserver, UsageRecorderService } from '@sirius/observability';
import { OllamaAdapter } from '@sirius/provider-ollama';

/**
 * Ollama streams each tool call whole, one or more per NDJSON record.
 * The OpenAI wire format instead streams fragments that clients merge
 * by `index`. These tests drive an Ollama NDJSON fixture through the
 * real adapter, gateway and chat controller, then merge the emitted
 * SSE chunks the way an OpenAI client does, so a reused index or id
 * shows up as a merged call with invalid JSON arguments (#43).
 */

const RECORDS: Record<string, string[]> = {
  'one-call-per-record': [
    '{"message":{"role":"assistant","content":"","tool_calls":[{"function":{"name":"get_weather","arguments":{"city":"SF"}}}]},"done":false}',
    '{"message":{"role":"assistant","content":"","tool_calls":[{"function":{"name":"get_time","arguments":{"tz":"UTC"}}}]},"done":false}',
    '{"done":true,"prompt_eval_count":10,"eval_count":5}',
  ],
  'two-calls-then-one': [
    '{"message":{"role":"assistant","content":"","tool_calls":[{"function":{"name":"get_weather","arguments":{"city":"SF"}}},{"function":{"name":"get_time","arguments":{"tz":"UTC"}}}]},"done":false}',
    '{"message":{"role":"assistant","content":"","tool_calls":[{"function":{"name":"get_weather","arguments":{"city":"NYC"}}}]},"done":false}',
    '{"done":true,"prompt_eval_count":10,"eval_count":5}',
  ],
};

let upstream: ReturnType<typeof Bun.serve>;
let controller: ChatCompletionsController;

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== '/api/chat' || req.method !== 'POST') {
        return new Response('not found', { status: 404 });
      }
      const { model } = (await req.json()) as { model: string };
      const records = RECORDS[model];
      if (!records) return new Response('unknown model', { status: 404 });
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        async start(stream) {
          for (const record of records) {
            stream.enqueue(encoder.encode(record + '\n'));
            await Bun.sleep(1);
          }
          stream.close();
        },
      });
      return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } });
    },
  });

  const adapter = new OllamaAdapter(`http://127.0.0.1:${upstream.port}`);
  const registry = {
    get: mock((name: string) => (name === adapter.name ? adapter : undefined)),
    getAll: mock(() => [adapter]),
  };
  const routing = {
    route: mock((input: { model: string }) => ({
      selectedProvider: adapter.name,
      selectedModel: input.model,
      strategy: 'test',
      fallbackChain: [],
    })),
  };
  const config = { get: mock((_key: string, fallback: unknown) => fallback) };
  const latency = { record: mock(), getAverageLatency: mock(() => null) };
  const gateway = new GatewayService(
    registry as never,
    routing as never,
    new PolicyService(config as never),
    config as never,
    new StreamingObserver(),
    latency as unknown as LatencyTracker,
  );
  const usageRecorder = { record: mock() } as unknown as UsageRecorderService;
  controller = new ChatCompletionsController(gateway, new OpenAiCompatService(), usageRecorder);
});

afterAll(() => {
  upstream?.stop(true);
});

type ToolCallFragment = NonNullable<OpenAiChatCompletionChunk['choices'][number]['delta']['tool_calls']>[number];

interface StreamedChat {
  chunks: OpenAiChatCompletionChunk[];
  fragments: ToolCallFragment[];
  terminated: boolean;
}

async function streamChat(model: string): Promise<StreamedChat> {
  const written: string[] = [];
  const raw = new EventEmitter() as EventEmitter & Record<string, unknown>;
  raw.writeHead = mock(() => raw);
  raw.write = mock((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  });
  raw.end = mock(() => raw);
  raw.destroyed = false;
  const res = { raw, header: mock(() => res), status: mock(() => res), send: mock(() => res) };

  await controller.chatCompletions(
    { model, messages: [{ role: 'user', content: 'weather and time?' }], stream: true },
    { id: `req-${model}` } as FastifyRequest,
    res as unknown as FastifyReply,
  );

  const events = written
    .join('')
    .split('\n\n')
    .filter((frame) => frame.startsWith('data: '))
    .map((frame) => frame.slice('data: '.length));
  const terminated = events.at(-1) === '[DONE]';
  const chunks = events
    .filter((data) => data !== '[DONE]')
    .map((data) => JSON.parse(data) as OpenAiChatCompletionChunk);
  const fragments = chunks.flatMap((chunk) => chunk.choices[0]?.delta.tool_calls ?? []);
  return { chunks, fragments, terminated };
}

interface MergedCall {
  id?: string;
  type?: string;
  name: string;
  arguments: string;
}

/** Merges tool-call fragments by index, overwriting id/type/name and appending arguments. */
function mergeByIndex(fragments: ToolCallFragment[]): MergedCall[] {
  const calls: MergedCall[] = [];
  for (const fragment of fragments) {
    const call = (calls[fragment.index] ??= { name: '', arguments: '' });
    if (fragment.id) call.id = fragment.id;
    if (fragment.type) call.type = fragment.type;
    if (fragment.function?.name) call.name = fragment.function.name;
    if (fragment.function?.arguments) call.arguments += fragment.function.arguments;
  }
  return calls;
}

function idsByIndex(fragments: ToolCallFragment[]): Map<number, Set<string>> {
  const ids = new Map<number, Set<string>>();
  for (const fragment of fragments) {
    if (!fragment.id) continue;
    const seen = ids.get(fragment.index) ?? new Set<string>();
    seen.add(fragment.id);
    ids.set(fragment.index, seen);
  }
  return ids;
}

function expectDistinctStableCalls(stream: StreamedChat, expected: { name: string; args: unknown }[]): MergedCall[] {
  expect(stream.terminated).toBe(true);
  expect(stream.chunks.flatMap((chunk) => chunk.choices[0]?.finish_reason ?? [])).toEqual(['tool_calls']);
  expect(stream.fragments.map((fragment) => fragment.index)).toEqual(expected.map((_, i) => i));

  const ids = idsByIndex(stream.fragments);
  expect([...ids.keys()]).toEqual(expected.map((_, i) => i));
  for (const seen of ids.values()) expect(seen.size).toBe(1);

  const calls = mergeByIndex(stream.fragments);
  expect(calls).toHaveLength(expected.length);
  expect(new Set(calls.map((call) => call.id)).size).toBe(expected.length);
  expect(calls.every((call) => typeof call.id === 'string' && call.id.length > 0)).toBe(true);
  expect(calls.map((call) => call.type)).toEqual(expected.map(() => 'function'));
  expect(calls.map((call) => call.name)).toEqual(expected.map((call) => call.name));
  expect(calls.map((call) => JSON.parse(call.arguments))).toEqual(expected.map((call) => call.args));
  return calls;
}

describe('Ollama streamed tool calls in OpenAI chat chunks (#43)', () => {
  test('calls in separate NDJSON records get distinct indexes and ids', async () => {
    const stream = await streamChat('one-call-per-record');

    expectDistinctStableCalls(stream, [
      { name: 'get_weather', args: { city: 'SF' } },
      { name: 'get_time', args: { tz: 'UTC' } },
    ]);
  });

  test('the index keeps counting after a record that carried two calls', async () => {
    const stream = await streamChat('two-calls-then-one');

    expectDistinctStableCalls(stream, [
      { name: 'get_weather', args: { city: 'SF' } },
      { name: 'get_time', args: { tz: 'UTC' } },
      { name: 'get_weather', args: { city: 'NYC' } },
    ]);
  });

  test('a second response restarts the index at 0 and issues fresh ids', async () => {
    const first = mergeByIndex((await streamChat('one-call-per-record')).fragments);
    const second = await streamChat('one-call-per-record');

    const calls = expectDistinctStableCalls(second, [
      { name: 'get_weather', args: { city: 'SF' } },
      { name: 'get_time', args: { tz: 'UTC' } },
    ]);
    const firstIds = new Set(first.map((call) => call.id));
    expect(calls.some((call) => firstIds.has(call.id))).toBe(false);
  });
});
