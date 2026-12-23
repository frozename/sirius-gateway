import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { nova, UnifiedAiRequest, UnifiedStreamEvent } from '@sirius/core';
import { LlamactlAdapter } from '../llamactl.adapter.js';
import { mockFetch } from '../../../sirius-core/src/__tests__/test-helpers.js';

/**
 * Pins how LlamactlAdapter carries tool use and output formats to an
 * llamactl node and back: tools, tool_choice and response_format on the
 * wire on both paths, no stream_options (the nova request has no field for
 * it), tool calls in a reply as tool_call content after any text, and
 * streamed tool calls as tool_call_delta events, whether they arrive as
 * indexed chunk deltas, as complete calls without an index, or as nova
 * `tool_call` events.
 *
 * The node is an in-process fake fetch installed before each adapter is
 * built (the nova provider binds fetch at construction), so every request
 * is captured and nothing reaches the network.
 */

const BASE_URL = 'http://llamactl-node.test/v1';

let bodies: Record<string, unknown>[] = [];
let chatReply: Record<string, unknown> = {};
let streamFrames: Record<string, unknown>[] = [];
let restoreFetch: (() => void) | undefined;

function sse(frames: Record<string, unknown>[]): Response {
  const text =
    frames
      .map(
        (f) =>
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'llama-pin', ...f })}\n\n`,
      )
      .join('') + 'data: [DONE]\n\n';
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function reply(message: Record<string, unknown>, finish = 'stop'): Record<string, unknown> {
  return {
    id: 'chatcmpl-tools',
    object: 'chat.completion',
    created: 1,
    model: 'llama-pin',
    choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };
}

beforeEach(() => {
  bodies = [];
  chatReply = reply({ content: 'ack' });
  streamFrames = [
    { choices: [{ index: 0, delta: { role: 'assistant', content: 'ack' } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
  ];
  restoreFetch = mockFetch(async (input) => {
    const req = input as Request;
    const body = JSON.parse(await req.text()) as Record<string, unknown>;
    bodies.push(body);
    return body.stream === true ? sse(streamFrames) : Response.json(chatReply);
  });
});

afterEach(() => {
  restoreFetch?.();
});

function makeAdapter(): LlamactlAdapter {
  return new LlamactlAdapter({
    nodeName: 'pin',
    baseUrl: BASE_URL,
    apiKey: ['placeholder', 'node', 'bearer'].join('-'),
  });
}

function chat(overrides: Partial<UnifiedAiRequest> = {}): UnifiedAiRequest {
  return {
    requestId: 'req-tools',
    model: 'llama-pin',
    messages: [{ role: 'user', content: 'find x' }],
    stream: false,
    ...overrides,
  };
}

async function sentBody(overrides: Partial<UnifiedAiRequest> = {}) {
  await makeAdapter().createResponse(chat(overrides));
  expect(bodies).toHaveLength(1);
  return bodies[0]!;
}

async function collect(
  adapter: LlamactlAdapter,
  overrides: Partial<UnifiedAiRequest> = {},
): Promise<UnifiedStreamEvent[]> {
  const events: UnifiedStreamEvent[] = [];
  for await (const ev of adapter.streamResponse(chat({ stream: true, ...overrides }))) {
    events.push(ev);
  }
  return events;
}

const lookupTool = {
  type: 'function' as const,
  function: {
    name: 'lookup',
    description: 'Search the index',
    parameters: { type: 'object', properties: { q: { type: 'string' } } },
    strict: true,
  },
};

const lookupCall = {
  id: 'call_a',
  type: 'function' as const,
  function: { name: 'lookup', arguments: '{"q":"x"}' },
};

const fetchCall = {
  id: 'call_b',
  type: 'function' as const,
  function: { name: 'fetch', arguments: '{}' },
};

describe('LlamactlAdapter tool and format request fields', () => {
  test('forwards tools with description, parameters and strict, and tool_choice', async () => {
    const body = await sentBody({ tools: [lookupTool], toolChoice: 'auto' });
    expect(body).toEqual({
      model: 'llama-pin',
      messages: [{ role: 'user', content: 'find x' }],
      stream: false,
      tools: [lookupTool],
      tool_choice: 'auto',
    });
  });

  test('sends a tool with only a name as type and name', async () => {
    const body = await sentBody({ tools: [{ type: 'function', function: { name: 'ping' } }] });
    expect(body.tools).toEqual([{ type: 'function', function: { name: 'ping' } }]);
  });

  test('adds no tools key for an empty tool list', async () => {
    const body = await sentBody({ tools: [] });
    expect('tools' in body).toBe(false);
  });

  test('passes tool_choice none, required and a named function through unchanged', async () => {
    expect((await sentBody({ toolChoice: 'none' })).tool_choice).toBe('none');
    bodies = [];
    expect((await sentBody({ toolChoice: 'required' })).tool_choice).toBe('required');
    bodies = [];
    const named = { type: 'function' as const, function: { name: 'lookup' } };
    expect((await sentBody({ toolChoice: named })).tool_choice).toEqual(named);
  });

  test('maps text and json_object formats to their type only', async () => {
    expect((await sentBody({ responseFormat: { type: 'text' } })).response_format).toEqual({
      type: 'text',
    });
    bodies = [];
    expect(
      (await sentBody({ responseFormat: { type: 'json_object' } })).response_format,
    ).toEqual({ type: 'json_object' });
  });

  test('maps a json_schema format to response_format.json_schema', async () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    const body = await sentBody({
      responseFormat: { type: 'json_schema', jsonSchema: { name: 'verdict', schema, strict: true } },
    });
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'verdict', schema, strict: true },
    });
  });

  test('sends a json_schema format without a schema as its type, for the node to judge', async () => {
    const body = await sentBody({ responseFormat: { type: 'json_schema' } });
    expect(body.response_format).toEqual({ type: 'json_schema' });
  });

  test('sends no stream_options on either path: the nova request has no field for it', async () => {
    await makeAdapter().createResponse(chat({ streamOptions: { includeUsage: true } }));
    await collect(makeAdapter(), { streamOptions: { includeUsage: true } });
    expect(bodies).toHaveLength(2);
    for (const body of bodies) expect('stream_options' in body).toBe(false);
  });

  test('streamResponse sends tools, tool_choice and response_format too', async () => {
    const named = { type: 'function' as const, function: { name: 'lookup' } };
    await collect(makeAdapter(), {
      tools: [lookupTool],
      toolChoice: named,
      responseFormat: { type: 'json_object' },
    });
    expect(bodies).toEqual([
      {
        model: 'llama-pin',
        messages: [{ role: 'user', content: 'find x' }],
        stream: true,
        tools: [lookupTool],
        tool_choice: named,
        response_format: { type: 'json_object' },
      },
    ]);
  });
});

describe('LlamactlAdapter tool calls in a reply', () => {
  test('maps tool_calls with null content to tool_call content and finish reason tool_calls', async () => {
    chatReply = reply({ content: null, tool_calls: [lookupCall] }, 'tool_calls');
    const res = await makeAdapter().createResponse(chat());
    expect(res.content).toEqual([{ type: 'tool_call', toolCall: lookupCall }]);
    expect(res.finishReason).toBe('tool_calls');
  });

  test('puts the text before the tool calls, in reply order', async () => {
    chatReply = reply({ content: 'Checking.', tool_calls: [lookupCall, fetchCall] }, 'tool_calls');
    const res = await makeAdapter().createResponse(chat());
    expect(res.content).toEqual([
      { type: 'text', text: 'Checking.' },
      { type: 'tool_call', toolCall: lookupCall },
      { type: 'tool_call', toolCall: fetchCall },
    ]);
  });

  test('joins the text parts of array content', async () => {
    chatReply = reply({
      content: [
        { type: 'text', text: 'two ' },
        { type: 'text', text: 'parts' },
      ],
    });
    const res = await makeAdapter().createResponse(chat());
    expect(res.content).toEqual([{ type: 'text', text: 'two parts' }]);
  });

  test('adds no text item for empty content', async () => {
    chatReply = reply({ content: '' });
    expect((await makeAdapter().createResponse(chat())).content).toEqual([]);
  });
});

describe('LlamactlAdapter streamed tool calls', () => {
  test('maps indexed tool call deltas to tool_call_delta events, then done tool_calls', async () => {
    streamFrames = [
      {
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { index: 0, id: 'call_a', type: 'function', function: { name: 'lookup', arguments: '' } },
              ],
            },
          },
        ],
      },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"q":' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] } }] },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 1, id: 'call_b', type: 'function', function: { name: 'fetch', arguments: '{}' } },
              ],
            },
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ];
    expect(await collect(makeAdapter())).toEqual([
      { type: 'tool_call_delta', index: 0, id: 'call_a', name: 'lookup', argumentsDelta: '' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: '{"q":' },
      { type: 'tool_call_delta', index: 0, argumentsDelta: '"x"}' },
      { type: 'tool_call_delta', index: 1, id: 'call_b', name: 'fetch', argumentsDelta: '{}' },
      { type: 'done', finishReason: 'tool_calls' },
    ]);
  });

  test('emits the content delta before the tool call deltas of the same chunk', async () => {
    streamFrames = [
      {
        choices: [
          {
            index: 0,
            delta: {
              content: 'Checking.',
              tool_calls: [
                { index: 0, id: 'call_a', type: 'function', function: { name: 'lookup', arguments: '{}' } },
              ],
            },
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ];
    expect(await collect(makeAdapter())).toEqual([
      { type: 'content_delta', delta: 'Checking.' },
      { type: 'tool_call_delta', index: 0, id: 'call_a', name: 'lookup', argumentsDelta: '{}' },
      { type: 'done', finishReason: 'tool_calls' },
    ]);
  });

  test('gives complete calls without an index distinct slots across chunks', async () => {
    streamFrames = [
      { choices: [{ index: 0, delta: { tool_calls: [lookupCall] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [fetchCall] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ];
    expect(await collect(makeAdapter())).toEqual([
      { type: 'tool_call_delta', index: 0, id: 'call_a', name: 'lookup', argumentsDelta: '{"q":"x"}' },
      { type: 'tool_call_delta', index: 1, id: 'call_b', name: 'fetch', argumentsDelta: '{}' },
      { type: 'done', finishReason: 'tool_calls' },
    ]);
  });

  test('gives a complete call after indexed deltas the next free slot', async () => {
    streamFrames = [
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: 'call_a', type: 'function', function: { name: 'lookup', arguments: '{}' } },
              ],
            },
          },
        ],
      },
      { choices: [{ index: 0, delta: { tool_calls: [fetchCall] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ];
    const deltas = (await collect(makeAdapter())).filter((e) => e.type === 'tool_call_delta');
    expect(deltas.map((e) => (e as { index: number }).index)).toEqual([0, 1]);
  });

  test('maps nova tool_call events to whole tool_call_delta events with advancing indexes', async () => {
    const adapter = makeAdapter();
    const core: Pick<nova.AiProvider, 'streamResponse'> = {
      async *streamResponse() {
        yield { type: 'tool_call', toolCall: lookupCall, choiceIndex: 0 };
        yield { type: 'tool_call', toolCall: fetchCall, choiceIndex: 0 };
        yield { type: 'done', finish_reason: 'tool_calls', completion: 'upstream' };
      },
    };
    (adapter as unknown as { nova: typeof core }).nova = core;
    expect(await collect(adapter)).toEqual([
      { type: 'tool_call_delta', index: 0, id: 'call_a', name: 'lookup', argumentsDelta: '{"q":"x"}' },
      { type: 'tool_call_delta', index: 1, id: 'call_b', name: 'fetch', argumentsDelta: '{}' },
      { type: 'done', finishReason: 'tool_calls' },
    ]);
  });

  test('drops a nova tool_call event for a choice other than the first', async () => {
    const adapter = makeAdapter();
    const core: Pick<nova.AiProvider, 'streamResponse'> = {
      async *streamResponse() {
        yield { type: 'tool_call', toolCall: fetchCall, choiceIndex: 1 };
        yield { type: 'done', finish_reason: 'stop', completion: 'upstream' };
      },
    };
    (adapter as unknown as { nova: typeof core }).nova = core;
    expect(await collect(adapter)).toEqual([{ type: 'done', finishReason: 'stop' }]);
  });
});
