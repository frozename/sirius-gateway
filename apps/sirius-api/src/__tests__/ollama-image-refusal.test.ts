import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AiProvider } from '@sirius/core';
import { ChatCompletionsController } from '../controllers/chat-completions.controller';
import { GatewayService } from '../gateway.service';
import { PolicyService } from '@sirius/policy';
import { OpenAiCompatService } from '@sirius/compat-openai';
import { LatencyTracker, StreamingObserver, UsageRecorderService } from '@sirius/observability';
import { OllamaAdapter } from '@sirius/provider-ollama';

/**
 * #87: an http(s) image URL sent to an Ollama-routed model is refused with
 * a 400 invalid_request_error before any call reaches Ollama, instead of
 * failing upstream, being retried and surfacing as a 500. A fallback
 * provider in the chain still gets its turn.
 */

let upstream: ReturnType<typeof Bun.serve>;
let upstreamHits = 0;
let fallbackCalls = 0;

const fallbackProvider = {
  name: 'fallback',
  isConfigured: () => true,
  createResponse: async () => {
    fallbackCalls++;
    return {
      id: 'fb-1',
      model: 'gpt-x',
      provider: 'fallback',
      content: [{ type: 'text' as const, text: 'a cat' }],
      finishReason: 'stop' as const,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      latencyMs: 1,
    };
  },
} as unknown as AiProvider;

function makeController(fallbackChain: string[]): ChatCompletionsController {
  const adapter = new OllamaAdapter(`http://127.0.0.1:${upstream.port}`);
  const providers = new Map<string, AiProvider>([
    [adapter.name, adapter as unknown as AiProvider],
    [fallbackProvider.name, fallbackProvider],
  ]);
  const registry = {
    get: mock((name: string) => providers.get(name)),
    getAll: mock(() => [...providers.values()]),
  };
  const routing = {
    route: mock((input: { model: string }) => ({
      selectedProvider: adapter.name,
      selectedModel: input.model,
      strategy: 'test',
      fallbackChain,
    })),
  };
  const config = {
    get: mock((key: string, fallback: unknown) => (key === 'SIRIUS_RETRY_BASE_DELAY_MS' ? 1 : fallback)),
  };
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
  return new ChatCompletionsController(gateway, new OpenAiCompatService(), usageRecorder);
}

function fakeReply() {
  const written: string[] = [];
  const raw = new EventEmitter() as EventEmitter & Record<string, unknown>;
  raw.writeHead = mock(() => raw);
  raw.write = mock((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  });
  raw.end = mock(() => raw);
  raw.destroyed = false;
  const res = {
    raw,
    header: mock(() => res),
    status: mock((_code: number) => res),
    send: mock((_body: unknown) => res),
  };
  return { res, written };
}

const body = (stream: boolean) => ({
  model: 'llava',
  stream,
  messages: [
    {
      role: 'user' as const,
      content: [
        { type: 'text' as const, text: 'describe this' },
        { type: 'image_url' as const, image_url: { url: 'https://example.com/cat.png' } },
      ],
    },
  ],
});

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      upstreamHits++;
      return new Response('{"error":"illegal base64 data"}', { status: 400 });
    },
  });
});

afterAll(() => {
  upstream?.stop(true);
});

beforeEach(() => {
  upstreamHits = 0;
  fallbackCalls = 0;
});

describe('Ollama remote image URL refusal through the chat controller (#87)', () => {
  test('a non-streaming request is refused with 400 invalid_request_error and no Ollama call', async () => {
    const controller = makeController([]);
    const { res } = fakeReply();

    await controller.chatCompletions(
      body(false) as never,
      { id: 'req-remote-image' } as FastifyRequest,
      res as unknown as FastifyReply,
    );

    expect(res.status).toHaveBeenCalledWith(400);
    const sent = res.send.mock.calls[0]?.[0] as {
      error: { message: string; type: string; code: string | null };
    };
    expect(sent.error.type).toBe('invalid_request_error');
    expect(sent.error.code).toBe('unsupported_image_url');
    expect(sent.error.message).toContain('data:<mime>;base64,');
    expect(upstreamHits).toBe(0);
  });

  test('a fallback provider in the chain still answers the request', async () => {
    const controller = makeController(['fallback/gpt-x']);
    const { res } = fakeReply();

    await controller.chatCompletions(
      body(false) as never,
      { id: 'req-remote-image-fallback' } as FastifyRequest,
      res as unknown as FastifyReply,
    );

    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(fallbackCalls).toBe(1);
    expect(upstreamHits).toBe(0);
  });

  test('a streaming request ends with an error and makes no Ollama call', async () => {
    const controller = makeController([]);
    const { res, written } = fakeReply();

    await controller.chatCompletions(
      body(true) as never,
      { id: 'req-remote-image-stream' } as FastifyRequest,
      res as unknown as FastifyReply,
    );

    const frames = written.join('').split('\n\n').filter((frame) => frame.startsWith('data: '));
    expect(frames.at(-1)).toBe('data: [DONE]');
    const errorFrame = frames.find((frame) => frame.startsWith('data: {"error":'));
    expect(errorFrame).toBeDefined();
    const sent = JSON.parse(errorFrame!.slice('data: '.length)) as {
      error: { message: string; type: string };
    };
    expect(sent.error.type).toBe('server_error');
    expect(sent.error.message).toContain('data:<mime>;base64,');
    expect(upstreamHits).toBe(0);
  });
});
