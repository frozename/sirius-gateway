import { describe, it, expect } from 'bun:test';
import {
  toOpenAiRequest,
  fromOpenAiResponse,
  mapFinishReason,
  toOpenAiEmbeddingRequest,
  fromOpenAiEmbeddingResponse,
} from '../openai.mapper';
import type { OpenAiChatResponse, OpenAiEmbeddingResponse } from '../openai.types';
import {
  makeUnifiedRequest,
  makeEmbeddingRequest,
} from '../../../../libs/sirius-core/src/__tests__/fixtures';

/**
 * Pins openai.mapper rules that mapper.test.ts and the embedding-order test
 * leave open: which optional request fields reach the wire and under which
 * key, zero sampling values kept, message name and tool fields, the image
 * detail, tool definitions, tool_choice, stream_options and
 * response_format, the finish-reason table, joining of array content in a
 * response, the order of text and tool calls, empty choices, and zero usage
 * when a response has none.
 */

function makeResponse(overrides: Partial<OpenAiChatResponse> = {}): OpenAiChatResponse {
  return {
    id: 'chatcmpl-pin-1',
    object: 'chat.completion',
    created: 1,
    model: 'chat-pin-model',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'pinned answer' },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
    ...overrides,
  };
}

function withoutUsage<T extends object>(raw: T): T {
  const { usage: _usage, ...rest } = raw as T & { usage?: unknown };
  return rest as T;
}

describe('openai.mapper request fields, finish reasons and content shapes', () => {
  describe('toOpenAiRequest fields', () => {
    it('builds only model, messages and stream from a bare request', () => {
      const req = toOpenAiRequest(makeUnifiedRequest());
      expect(Object.keys(req).sort()).toEqual(['messages', 'model', 'stream']);
      expect(req.model).toBe(makeUnifiedRequest().model);
      expect(req.stream).toBe(false);
      expect(req.messages).toEqual([{ role: 'user', content: 'Hello' }]);
      expect(Object.keys(req.messages[0]!).sort()).toEqual(['content', 'role']);
    });

    it('passes the stream flag through', () => {
      expect(toOpenAiRequest(makeUnifiedRequest({ stream: true })).stream).toBe(true);
    });

    it('forwards temperature 0 and topP 0 instead of dropping them', () => {
      const req = toOpenAiRequest(makeUnifiedRequest({ temperature: 0, topP: 0 }));
      expect(req.temperature).toBe(0);
      expect(req.top_p).toBe(0);
    });

    it('maps topP and user to top_p and user', () => {
      const req = toOpenAiRequest(makeUnifiedRequest({ topP: 0.9, user: 'u1' }));
      expect(req.top_p).toBe(0.9);
      expect(req.user).toBe('u1');
      expect('topP' in req).toBe(false);
    });

    it('drops an empty user', () => {
      const req = toOpenAiRequest(makeUnifiedRequest({ user: '' }));
      expect('user' in req).toBe(false);
    });
  });

  describe('toOpenAiRequest messages', () => {
    it('maps name, toolCallId and toolCalls to name, tool_call_id and tool_calls', () => {
      const call = {
        id: 'call_1',
        type: 'function' as const,
        function: { name: 'lookup', arguments: '{"q":"x"}' },
      };
      const req = toOpenAiRequest(
        makeUnifiedRequest({
          messages: [
            { role: 'system', content: 'be brief', name: 'policy' },
            { role: 'assistant', content: '', toolCalls: [call] },
            { role: 'tool', content: '{"hits":1}', toolCallId: 'call_1' },
          ],
        }),
      );
      expect(req.messages).toEqual([
        { role: 'system', content: 'be brief', name: 'policy' },
        { role: 'assistant', content: '', tool_calls: [call] },
        { role: 'tool', content: '{"hits":1}', tool_call_id: 'call_1' },
      ]);
    });

    it('adds no name, tool_call_id or tool_calls key when the message has none', () => {
      const req = toOpenAiRequest(
        makeUnifiedRequest({
          messages: [{ role: 'assistant', content: 'plain', name: '' }],
        }),
      );
      expect(Object.keys(req.messages[0]!).sort()).toEqual(['content', 'role']);
    });

    it('sends a text part without text as an empty string', () => {
      const req = toOpenAiRequest(
        makeUnifiedRequest({
          messages: [{ role: 'user', content: [{ type: 'text' }] }],
        }),
      );
      expect(req.messages[0]!.content).toEqual([{ type: 'text', text: '' }]);
    });

    it('nests the image detail under image_url when set', () => {
      const req = toOpenAiRequest(
        makeUnifiedRequest({
          messages: [
            {
              role: 'user',
              content: [
                { type: 'image_url', imageUrl: 'https://example.com/low.png', detail: 'low' },
                { type: 'image_url', imageUrl: 'https://example.com/high.png', detail: 'high' },
                { type: 'image_url', imageUrl: 'https://example.com/auto.png', detail: 'auto' },
              ],
            },
          ],
        }),
      );
      expect(req.messages[0]!.content).toEqual([
        { type: 'image_url', image_url: { url: 'https://example.com/low.png', detail: 'low' } },
        { type: 'image_url', image_url: { url: 'https://example.com/high.png', detail: 'high' } },
        { type: 'image_url', image_url: { url: 'https://example.com/auto.png', detail: 'auto' } },
      ]);
    });

    it('adds no detail key to an image part without a detail', () => {
      const req = toOpenAiRequest(
        makeUnifiedRequest({
          messages: [
            { role: 'user', content: [{ type: 'image_url', imageUrl: 'https://example.com/a.png' }] },
          ],
        }),
      );
      const [part] = req.messages[0]!.content as { image_url?: object }[];
      expect(Object.keys(part!.image_url!)).toEqual(['url']);
    });
  });

  describe('toOpenAiRequest tools and formats', () => {
    it('carries tool description, parameters and strict', () => {
      const req = toOpenAiRequest(
        makeUnifiedRequest({
          tools: [
            {
              type: 'function',
              function: {
                name: 'lookup',
                description: 'Search the index',
                parameters: { type: 'object', properties: { q: { type: 'string' } } },
                strict: true,
              },
            },
          ],
        }),
      );
      expect(req.tools).toEqual([
        {
          type: 'function',
          function: {
            name: 'lookup',
            description: 'Search the index',
            parameters: { type: 'object', properties: { q: { type: 'string' } } },
            strict: true,
          },
        },
      ]);
    });

    it('adds no tools key for an empty tool list', () => {
      const req = toOpenAiRequest(makeUnifiedRequest({ tools: [] }));
      expect('tools' in req).toBe(false);
    });

    it('passes tool_choice none and a named function through unchanged', () => {
      expect(toOpenAiRequest(makeUnifiedRequest({ toolChoice: 'none' })).tool_choice).toBe(
        'none',
      );
      const named = { type: 'function' as const, function: { name: 'lookup' } };
      expect(toOpenAiRequest(makeUnifiedRequest({ toolChoice: named })).tool_choice).toEqual(
        named,
      );
    });

    it('maps streamOptions.includeUsage to stream_options.include_usage, false included', () => {
      expect(
        toOpenAiRequest(makeUnifiedRequest({ streamOptions: { includeUsage: true } }))
          .stream_options,
      ).toEqual({ include_usage: true });
      expect(
        toOpenAiRequest(makeUnifiedRequest({ streamOptions: { includeUsage: false } }))
          .stream_options,
      ).toEqual({ include_usage: false });
    });

    it('maps a json_object responseFormat to its type only', () => {
      const req = toOpenAiRequest(
        makeUnifiedRequest({ responseFormat: { type: 'json_object' } }),
      );
      expect(req.response_format).toEqual({ type: 'json_object' });
      expect(Object.keys(req.response_format!)).toEqual(['type']);
    });

    it('maps a json_schema responseFormat to response_format.json_schema', () => {
      const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
      const req = toOpenAiRequest(
        makeUnifiedRequest({
          responseFormat: {
            type: 'json_schema',
            jsonSchema: { name: 'verdict', schema, strict: true },
          },
        }),
      );
      expect(req.response_format).toEqual({
        type: 'json_schema',
        json_schema: { name: 'verdict', schema, strict: true },
      });
    });
  });

  describe('mapFinishReason', () => {
    it('keeps stop, length, tool_calls and content_filter', () => {
      for (const reason of ['stop', 'length', 'tool_calls', 'content_filter']) {
        expect(mapFinishReason(reason)).toBe(reason as ReturnType<typeof mapFinishReason>);
      }
    });

    it('maps null, an empty string and an unknown reason to stop', () => {
      expect(mapFinishReason(null)).toBe('stop');
      expect(mapFinishReason('')).toBe('stop');
      expect(mapFinishReason('not_a_known_reason')).toBe('stop');
    });
  });

  describe('fromOpenAiResponse content and usage', () => {
    it('joins the text parts of array content and skips other parts', () => {
      const raw = makeResponse({
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: [
                { type: 'text', text: 'first ' },
                { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
                { type: 'text' },
                { type: 'text', text: 'second' },
              ],
            },
            finish_reason: 'stop',
          },
        ],
      });
      expect(fromOpenAiResponse(raw, 'openai', 5).content).toEqual([
        { type: 'text', text: 'first second' },
      ]);
    });

    it('adds no text item for empty string content', () => {
      const raw = makeResponse({
        choices: [
          { index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' },
        ],
      });
      expect(fromOpenAiResponse(raw, 'openai', 5).content).toEqual([]);
    });

    it('puts the text before the tool calls, which keep their order', () => {
      const raw = makeResponse({
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: 'checking',
              tool_calls: [
                { id: 'call_a', type: 'function', function: { name: 'a', arguments: '{}' } },
                { id: 'call_b', type: 'function', function: { name: 'b', arguments: '{"n":1}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      });
      const unified = fromOpenAiResponse(raw, 'openai', 5);
      expect(unified.content).toEqual([
        { type: 'text', text: 'checking' },
        {
          type: 'tool_call',
          toolCall: { id: 'call_a', type: 'function', function: { name: 'a', arguments: '{}' } },
        },
        {
          type: 'tool_call',
          toolCall: {
            id: 'call_b',
            type: 'function',
            function: { name: 'b', arguments: '{"n":1}' },
          },
        },
      ]);
      expect(unified.finishReason).toBe('tool_calls');
    });

    it('reads only the first choice', () => {
      const raw = makeResponse({
        choices: [
          { index: 0, message: { role: 'assistant', content: 'one' }, finish_reason: 'length' },
          { index: 1, message: { role: 'assistant', content: 'two' }, finish_reason: 'stop' },
        ],
      });
      const unified = fromOpenAiResponse(raw, 'openai', 5);
      expect(unified.content).toEqual([{ type: 'text', text: 'one' }]);
      expect(unified.finishReason).toBe('length');
    });

    it('maps a response without choices to no content and finish reason stop', () => {
      const unified = fromOpenAiResponse(makeResponse({ choices: [] }), 'openai', 5);
      expect(unified.content).toEqual([]);
      expect(unified.finishReason).toBe('stop');
    });

    it('takes id and model from the response and provider and latency from the caller', () => {
      const unified = fromOpenAiResponse(makeResponse(), 'groq-compat', 42);
      expect(unified.id).toBe('chatcmpl-pin-1');
      expect(unified.model).toBe('chat-pin-model');
      expect(unified.provider).toBe('groq-compat');
      expect(unified.latencyMs).toBe(42);
    });

    it('reports zero usage when the response has none', () => {
      const unified = fromOpenAiResponse(withoutUsage(makeResponse()), 'openai', 5);
      expect(unified.usage).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    });
  });

  describe('embeddings', () => {
    function embeddingResponse(
      usage?: OpenAiEmbeddingResponse['usage'],
    ): OpenAiEmbeddingResponse {
      const raw: OpenAiEmbeddingResponse = {
        object: 'list',
        model: 'text-embedding-pin',
        data: [{ object: 'embedding', index: 0, embedding: [0.5, 0.25] }],
        usage: usage ?? { prompt_tokens: 0, total_tokens: 0 },
      };
      return usage ? raw : withoutUsage(raw);
    }

    it('builds only model and input from a bare embedding request', () => {
      const req = toOpenAiEmbeddingRequest(makeEmbeddingRequest());
      expect(req).toEqual({ model: 'text-embedding-3-small', input: 'Hello world' });
      expect(Object.keys(req).sort()).toEqual(['input', 'model']);
    });

    it('forwards user and an array input', () => {
      const req = toOpenAiEmbeddingRequest(
        makeEmbeddingRequest({ input: ['a', 'b'], user: 'u1' }),
      );
      expect(req.input).toEqual(['a', 'b']);
      expect(req.user).toBe('u1');
    });

    it('falls back to prompt_tokens for totalTokens and reports zero output tokens', () => {
      const raw = embeddingResponse({ prompt_tokens: 4 } as OpenAiEmbeddingResponse['usage']);
      const unified = fromOpenAiEmbeddingResponse(raw, 'openai', 5);
      expect(unified.usage).toEqual({ inputTokens: 4, outputTokens: 0, totalTokens: 4 });
    });

    it('reports zero usage when the response has none', () => {
      const unified = fromOpenAiEmbeddingResponse(embeddingResponse(), 'openai', 5);
      expect(unified.usage).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    });

    it('takes model from the response, provider and latency from the caller, and an emb- id', () => {
      const unified = fromOpenAiEmbeddingResponse(
        embeddingResponse({ prompt_tokens: 2, total_tokens: 2 }),
        'openai',
        9,
      );
      expect(unified.model).toBe('text-embedding-pin');
      expect(unified.provider).toBe('openai');
      expect(unified.latencyMs).toBe(9);
      expect(unified.id.startsWith('emb-')).toBe(true);
      expect(unified.embeddings).toEqual([[0.5, 0.25]]);
    });
  });
});
