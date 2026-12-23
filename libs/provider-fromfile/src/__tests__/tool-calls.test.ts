import { describe, expect, test } from 'bun:test';
import type { nova, UnifiedAiRequest, UnifiedStreamEvent } from '@sirius/core';
import { toSiriusAdapter } from '../fromfile-provider.module.js';

/**
 * Pins how the from-file shim carries tool use, output formats, stop and
 * user to the nova core: tools, tool_choice, response_format, stop and
 * user on both paths, and no stream_options (the nova request has no
 * field for it). A fake core records every request and replays a
 * scripted reply; no network is involved.
 */

function novaReply(
  message: Partial<nova.ChatMessage>,
  finish: nova.FinishReason = 'stop',
): nova.UnifiedAiResponse {
  return {
    id: 'chatcmpl-fake',
    object: 'chat.completion',
    model: 'm',
    created: 1,
    choices: [
      { index: 0, message: { role: 'assistant', content: 'ok', ...message }, finish_reason: finish },
    ],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  };
}

function chunk(delta: nova.UnifiedStreamChunk['choices'][number]['delta']): nova.UnifiedStreamEvent {
  return {
    type: 'chunk',
    chunk: {
      id: 'chunk-1',
      object: 'chat.completion.chunk',
      model: 'm',
      created: 1,
      choices: [{ index: 0, delta, finish_reason: null }],
    },
  };
}

function done(finish: nova.FinishReason = 'stop'): nova.UnifiedStreamEvent {
  return { type: 'done', finish_reason: finish, completion: 'upstream' };
}

function makeCore(
  reply: nova.UnifiedAiResponse = novaReply({}),
  events: nova.UnifiedStreamEvent[] = [chunk({ content: 'ok' }), done()],
): { core: nova.AiProvider; requests: nova.UnifiedAiRequest[] } {
  const requests: nova.UnifiedAiRequest[] = [];
  const core: nova.AiProvider = {
    name: 'recording-core',
    async createResponse(request: nova.UnifiedAiRequest): Promise<nova.UnifiedAiResponse> {
      requests.push(request);
      return reply;
    },
    async *streamResponse(request: nova.UnifiedAiRequest): AsyncIterable<nova.UnifiedStreamEvent> {
      requests.push(request);
      yield* events;
    },
  };
  return { core, requests };
}

function chat(overrides: Partial<UnifiedAiRequest> = {}): UnifiedAiRequest {
  return {
    requestId: 'req-tools',
    model: 'm',
    messages: [{ role: 'user', content: 'find x' }],
    stream: false,
    ...overrides,
  };
}

async function sentRequest(overrides: Partial<UnifiedAiRequest> = {}) {
  const { core, requests } = makeCore();
  await toSiriusAdapter('fake', core).createResponse(chat(overrides));
  expect(requests).toHaveLength(1);
  return requests[0]!;
}

async function collect(
  core: nova.AiProvider,
  overrides: Partial<UnifiedAiRequest> = {},
): Promise<UnifiedStreamEvent[]> {
  const events: UnifiedStreamEvent[] = [];
  for await (const ev of toSiriusAdapter('fake', core).streamResponse(
    chat({ stream: true, ...overrides }),
  )) {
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

describe('toSiriusAdapter tool, format, stop and user request fields', () => {
  test('forwards tools, tool_choice, response_format, stop and user', async () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    expect(
      await sentRequest({
        tools: [lookupTool],
        toolChoice: 'auto',
        responseFormat: { type: 'json_schema', jsonSchema: { name: 'verdict', schema, strict: true } },
        stop: ['END'],
        user: 'u1',
      }),
    ).toStrictEqual({
      model: 'm',
      messages: [{ role: 'user', content: 'find x' }],
      stream: false,
      stop: ['END'],
      user: 'u1',
      tools: [lookupTool],
      tool_choice: 'auto',
      response_format: { type: 'json_schema', json_schema: { name: 'verdict', schema, strict: true } },
    });
  });

  test('sends a tool with only a name as type and name', async () => {
    const req = await sentRequest({ tools: [{ type: 'function', function: { name: 'ping' } }] });
    expect(req.tools).toStrictEqual([{ type: 'function', function: { name: 'ping' } }]);
  });

  test('adds no tools key for an empty tool list', async () => {
    expect('tools' in (await sentRequest({ tools: [] }))).toBe(false);
  });

  test('passes tool_choice none, required and a named function through unchanged', async () => {
    expect((await sentRequest({ toolChoice: 'none' })).tool_choice).toBe('none');
    expect((await sentRequest({ toolChoice: 'required' })).tool_choice).toBe('required');
    const named = { type: 'function' as const, function: { name: 'lookup' } };
    expect((await sentRequest({ toolChoice: named })).tool_choice).toStrictEqual(named);
  });

  test('maps text and json_object formats to their type only', async () => {
    expect((await sentRequest({ responseFormat: { type: 'text' } })).response_format).toStrictEqual(
      { type: 'text' },
    );
    expect(
      (await sentRequest({ responseFormat: { type: 'json_object' } })).response_format,
    ).toStrictEqual({ type: 'json_object' });
  });

  test('sends a json_schema format without a schema as its type, for the upstream to judge', async () => {
    const sent: unknown = (await sentRequest({ responseFormat: { type: 'json_schema' } }))
      .response_format;
    expect(sent).toStrictEqual({ type: 'json_schema' });
  });

  test('sends no stream_options on either path: the nova request has no field for it', async () => {
    const { core, requests } = makeCore();
    await toSiriusAdapter('fake', core).createResponse(
      chat({ streamOptions: { includeUsage: true } }),
    );
    await collect(core, { streamOptions: { includeUsage: true } });
    expect(requests).toHaveLength(2);
    for (const req of requests) expect('stream_options' in req).toBe(false);
  });

  test('streamResponse sends the same fields with stream true', async () => {
    const { core, requests } = makeCore();
    const named = { type: 'function' as const, function: { name: 'lookup' } };
    await collect(core, {
      tools: [lookupTool],
      toolChoice: named,
      responseFormat: { type: 'json_object' },
      stop: ['END'],
      user: 'u1',
    });
    expect(requests).toStrictEqual([
      {
        model: 'm',
        messages: [{ role: 'user', content: 'find x' }],
        stream: true,
        stop: ['END'],
        user: 'u1',
        tools: [lookupTool],
        tool_choice: named,
        response_format: { type: 'json_object' },
      },
    ]);
  });
});
