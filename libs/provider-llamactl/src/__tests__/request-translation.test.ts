import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { UnifiedAiRequest, UnifiedEmbeddingRequest } from '@sirius/core';
import { LlamactlAdapter } from '../llamactl.adapter.js';
import { mockFetch } from '../../../sirius-core/src/__tests__/test-helpers.js';

/**
 * Pins what LlamactlAdapter puts on the wire to an llamactl node and how it
 * reads the reply, beyond what adapter.test.ts covers: optional sampling
 * fields under their OpenAI names with a zero temperature or top_p kept,
 * content parts with the image detail only when set, message name,
 * tool_call_id and assistant tool_calls, the same translation on the
 * streaming path, the finish reason and zero usage on a reply without usage,
 * the embedding request fields, the embedding vectors in input order with
 * a bad index or a base64 vector rejected, and the health states for a 4xx,
 * a 5xx and a failed connection.
 *
 * The node is an in-process fake fetch installed before each adapter is
 * built (the nova provider binds fetch at construction), so every request
 * is captured and nothing reaches the network.
 */

const BASE_URL = 'http://llamactl-node.test/v1';

interface Captured {
  method: string;
  url: string;
  authorization: string | null;
  body: Record<string, unknown> | undefined;
}

let captured: Captured[] = [];
let chatReply: Record<string, unknown> = {};
let embeddingReply: Record<string, unknown> = {};
let modelsStatus = 200;
let refuse = false;
let restoreFetch: (() => void) | undefined;
let bearer = '';

function sse(model: string): Response {
  const frames = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: 'pin' } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ];
  const text =
    frames
      .map(
        (f) =>
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model, ...f })}\n\n`,
      )
      .join('') + 'data: [DONE]\n\n';
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

beforeEach(() => {
  bearer = ['placeholder', 'node', 'bearer'].join('-');
  captured = [];
  modelsStatus = 200;
  refuse = false;
  chatReply = {
    id: 'chatcmpl-pin',
    object: 'chat.completion',
    created: 1,
    model: 'llama-pin',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ack' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };
  embeddingReply = {
    object: 'list',
    model: 'embed-pin',
    data: [
      { object: 'embedding', index: 0, embedding: [0.1, 0.2] },
      { object: 'embedding', index: 1, embedding: [0.3, 0.4] },
    ],
    usage: { prompt_tokens: 2, total_tokens: 2 },
  };
  restoreFetch = mockFetch(async (input) => {
    const req = input as Request;
    if (refuse) throw new Error('connection refused by fixture');
    const text = req.method === 'POST' ? await req.text() : '';
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    captured.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.get('authorization'),
      body,
    });
    const path = new URL(req.url).pathname;
    if (path === '/v1/chat/completions') {
      return body?.stream === true ? sse(String(body.model)) : Response.json(chatReply);
    }
    if (path === '/v1/embeddings') return Response.json(embeddingReply);
    if (path === '/v1/models') {
      return modelsStatus === 200
        ? Response.json({ data: [] })
        : new Response('fixture status', { status: modelsStatus });
    }
    return new Response('not found', { status: 404 });
  });
});

afterEach(() => {
  restoreFetch?.();
});

function makeAdapter(): LlamactlAdapter {
  return new LlamactlAdapter({ nodeName: 'pin', baseUrl: BASE_URL, apiKey: bearer });
}

function chat(overrides: Partial<UnifiedAiRequest> = {}): UnifiedAiRequest {
  return {
    requestId: 'req-pin',
    model: 'llama-pin',
    messages: [{ role: 'user', content: 'Hello' }],
    stream: false,
    ...overrides,
  };
}

async function sentBody(overrides: Partial<UnifiedAiRequest> = {}) {
  await makeAdapter().createResponse(chat(overrides));
  expect(captured).toHaveLength(1);
  return captured[0]!.body!;
}

describe('LlamactlAdapter request translation', () => {
  test('a bare request posts only model, messages and stream to <baseUrl>/chat/completions', async () => {
    await makeAdapter().createResponse(chat());
    expect(captured).toEqual([
      {
        method: 'POST',
        url: `${BASE_URL}/chat/completions`,
        authorization: `Bearer ${bearer}`,
        body: {
          model: 'llama-pin',
          messages: [{ role: 'user', content: 'Hello' }],
          stream: false,
        },
      },
    ]);
  });

  test('maps topP, maxTokens, stop and user to top_p, max_tokens, stop and user', async () => {
    const body = await sentBody({
      temperature: 0.7,
      topP: 0.9,
      maxTokens: 64,
      stop: ['END'],
      user: 'u1',
    });
    expect(body).toEqual({
      model: 'llama-pin',
      messages: [{ role: 'user', content: 'Hello' }],
      stream: false,
      temperature: 0.7,
      top_p: 0.9,
      max_tokens: 64,
      stop: ['END'],
      user: 'u1',
    });
  });

  test('keeps temperature 0 and topP 0 instead of dropping them', async () => {
    const body = await sentBody({ temperature: 0, topP: 0 });
    expect(body.temperature).toBe(0);
    expect(body.top_p).toBe(0);
  });

  test('nests image parts under image_url, with detail only when set', async () => {
    const body = await sentBody({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'compare these' },
            { type: 'image_url', imageUrl: 'https://example.com/a.png', detail: 'low' },
            { type: 'image_url', imageUrl: 'https://example.com/b.png' },
            { type: 'text' },
          ],
        },
      ],
    });
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'compare these' },
          { type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: 'low' } },
          { type: 'image_url', image_url: { url: 'https://example.com/b.png' } },
          { type: 'text', text: '' },
        ],
      },
    ]);
  });

  test('maps name, toolCallId and toolCalls to name, tool_call_id and tool_calls', async () => {
    const call = {
      id: 'call_1',
      type: 'function' as const,
      function: { name: 'lookup', arguments: '{"q":"x"}' },
    };
    const body = await sentBody({
      messages: [
        { role: 'system', content: 'be brief', name: 'policy' },
        { role: 'user', content: 'find x' },
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', content: '{"hits":1}', toolCallId: 'call_1' },
      ],
    });
    expect(body.messages).toEqual([
      { role: 'system', content: 'be brief', name: 'policy' },
      { role: 'user', content: 'find x' },
      { role: 'assistant', content: '', tool_calls: [call] },
      { role: 'tool', content: '{"hits":1}', tool_call_id: 'call_1' },
    ]);
  });

  test('streamResponse sends the same translation with stream true', async () => {
    const events: { type: string }[] = [];
    for await (const ev of makeAdapter().streamResponse(
      chat({
        stream: true,
        temperature: 0,
        topP: 0.9,
        maxTokens: 64,
        stop: ['END'],
        user: 'u1',
        messages: [
          { role: 'system', content: 'be brief', name: 'policy' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              { type: 'image_url', imageUrl: 'https://example.com/a.png', detail: 'high' },
            ],
          },
        ],
      }),
    )) {
      events.push(ev);
    }
    expect(events.at(-1)!.type).toBe('done');
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe(`${BASE_URL}/chat/completions`);
    expect(captured[0]!.body).toEqual({
      model: 'llama-pin',
      messages: [
        { role: 'system', content: 'be brief', name: 'policy' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: 'high' } },
          ],
        },
      ],
      stream: true,
      temperature: 0,
      top_p: 0.9,
      max_tokens: 64,
      stop: ['END'],
      user: 'u1',
    });
  });
});

describe('LlamactlAdapter reply translation', () => {
  test('takes id, model and a length finish reason from the reply and names the node', async () => {
    chatReply = {
      ...chatReply,
      id: 'chatcmpl-length',
      model: 'llama-served',
      choices: [
        { index: 0, message: { role: 'assistant', content: 'cut' }, finish_reason: 'length' },
      ],
    };
    const res = await makeAdapter().createResponse(chat());
    expect(res.id).toBe('chatcmpl-length');
    expect(res.model).toBe('llama-served');
    expect(res.provider).toBe('llamactl-pin');
    expect(res.content).toEqual([{ type: 'text', text: 'cut' }]);
    expect(res.finishReason).toBe('length');
  });

  test('reports finish reason stop when the reply has none', async () => {
    chatReply = {
      ...chatReply,
      choices: [{ index: 0, message: { role: 'assistant', content: 'ack' }, finish_reason: null }],
    };
    expect((await makeAdapter().createResponse(chat())).finishReason).toBe('stop');
  });

  test('reports zero usage when the reply has none', async () => {
    const { usage: _usage, ...rest } = chatReply;
    chatReply = rest;
    expect((await makeAdapter().createResponse(chat())).usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
  });
});

describe('LlamactlAdapter embeddings', () => {
  function embed(overrides: Partial<UnifiedEmbeddingRequest> = {}): UnifiedEmbeddingRequest {
    return { requestId: 'req-emb', model: 'embed-pin', input: ['a', 'b'], ...overrides };
  }

  test('a bare request posts only model and input to <baseUrl>/embeddings', async () => {
    await makeAdapter().createEmbeddings(embed());
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe(`${BASE_URL}/embeddings`);
    expect(captured[0]!.body).toEqual({ model: 'embed-pin', input: ['a', 'b'] });
  });

  test('forwards dimensions and user when set', async () => {
    await makeAdapter().createEmbeddings(embed({ dimensions: 256, user: 'u1' }));
    expect(captured[0]!.body).toEqual({
      model: 'embed-pin',
      input: ['a', 'b'],
      dimensions: 256,
      user: 'u1',
    });
  });

  test('returns the vectors with prompt and total usage, zero output and the node name', async () => {
    const res = await makeAdapter().createEmbeddings(embed());
    expect(res.model).toBe('embed-pin');
    expect(res.provider).toBe('llamactl-pin');
    expect(res.embeddings).toEqual([
      [0.1, 0.2],
      [0.3, 0.4],
    ]);
    expect(res.usage).toEqual({ inputTokens: 2, outputTokens: 0, totalTokens: 2 });
    expect(res.id.startsWith('emb-')).toBe(true);
  });

  test('reports zero usage when the reply has none', async () => {
    const { usage: _usage, ...rest } = embeddingReply;
    embeddingReply = rest;
    expect((await makeAdapter().createEmbeddings(embed())).usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
  });

  test('returns the vectors in input order when the node replies out of order', async () => {
    embeddingReply = {
      ...embeddingReply,
      data: [
        { object: 'embedding', index: 2, embedding: [0.5, 0.6] },
        { object: 'embedding', index: 0, embedding: [0.1, 0.2] },
        { object: 'embedding', index: 1, embedding: [0.3, 0.4] },
      ],
    };
    const res = await makeAdapter().createEmbeddings(embed({ input: ['a', 'b', 'c'] }));
    expect(res.embeddings).toEqual([
      [0.1, 0.2],
      [0.3, 0.4],
      [0.5, 0.6],
    ]);
  });

  test('rejects a reply with a duplicate or missing index', async () => {
    embeddingReply = {
      ...embeddingReply,
      data: [
        { object: 'embedding', index: 0, embedding: [0.1, 0.2] },
        { object: 'embedding', index: 0, embedding: [0.3, 0.4] },
      ],
    };
    await expect(makeAdapter().createEmbeddings(embed())).rejects.toThrow('Duplicate index: 0');

    embeddingReply = {
      ...embeddingReply,
      data: [
        { object: 'embedding', index: 0, embedding: [0.1, 0.2] },
        { object: 'embedding', index: 2, embedding: [0.3, 0.4] },
      ],
    };
    await expect(makeAdapter().createEmbeddings(embed())).rejects.toThrow('Missing index: 1');
  });

  test('rejects a base64 vector instead of returning it as an empty one', async () => {
    embeddingReply = {
      ...embeddingReply,
      data: [
        { object: 'embedding', index: 0, embedding: [0.1, 0.2] },
        { object: 'embedding', index: 1, embedding: 'zczMPc3MTD4=' },
      ],
    };
    await expect(makeAdapter().createEmbeddings(embed())).rejects.toThrow(
      'Embedding at index 1 is not an array of numbers',
    );
  });
});

describe('LlamactlAdapter health', () => {
  test('probes <baseUrl>/models and reports healthy with a latency and no error', async () => {
    const h = await makeAdapter().healthCheck();
    expect(captured.map((c) => [c.method, c.url])).toEqual([['GET', `${BASE_URL}/models`]]);
    expect(h.provider).toBe('llamactl-pin');
    expect(h.status).toBe('healthy');
    expect(typeof h.latencyMs).toBe('number');
    expect('error' in h).toBe(false);
    expect(h.lastChecked).toBeInstanceOf(Date);
  });

  test('reports a 4xx probe as degraded with the status as the error', async () => {
    modelsStatus = 404;
    const h = await makeAdapter().healthCheck();
    expect(h.status).toBe('degraded');
    expect(h.error).toBe('HTTP 404');
    expect(typeof h.latencyMs).toBe('number');
  });

  test('reports a 5xx probe as down with the status as the error', async () => {
    modelsStatus = 503;
    const h = await makeAdapter().healthCheck();
    expect(h.status).toBe('down');
    expect(h.error).toBe('HTTP 503');
  });

  test('reports a failed connection as down with the cause and no latency', async () => {
    refuse = true;
    const h = await makeAdapter().healthCheck();
    expect(h.status).toBe('down');
    expect(h.error).toBe('connection refused by fixture');
    expect('latencyMs' in h).toBe(false);
  });
});
