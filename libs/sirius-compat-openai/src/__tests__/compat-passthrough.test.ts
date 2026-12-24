import { describe, it, expect } from 'bun:test';
import { HttpException } from '@nestjs/common';
import { OpenAiCompatService } from '../openai-compat.service';
import type {
  OpenAiChatCompletionRequest,
  OpenAiEmbeddingRequest,
  OpenAiResponsesRequest,
} from '../types/index';
import type { UnifiedStreamEvent } from '../../../sirius-core/src/index.js';

/**
 * Pins the OpenAiCompatService paths that compat-validation.test.ts and
 * normalization.test.ts do not reach: tool_choice passthrough on chat,
 * the embeddings model_required refusal, the Responses API mapping of
 * stream_options, tools and tool_choice, and the streamed error event
 * that the caller handles itself.
 */

const service = new OpenAiCompatService();

const WEATHER_TOOL = {
  type: 'function' as const,
  function: {
    name: 'get_weather',
    description: 'Weather for a city',
    parameters: { type: 'object', properties: { city: { type: 'string' } } },
    strict: true,
  },
};

function chat(extra: Partial<OpenAiChatCompletionRequest>) {
  return service.parseChatCompletionRequest(
    { model: 'gpt-4o', messages: [{ role: 'user', content: 'Hi' }], ...extra },
    'req-c',
  );
}

function responses(extra: Record<string, unknown>) {
  return service.parseResponsesRequest(
    { model: 'gpt-4o', input: 'Hi', ...extra } as OpenAiResponsesRequest,
    'req-r',
  );
}

describe('parseChatCompletionRequest tool_choice', () => {
  it('passes a string tool_choice through unchanged', () => {
    expect(chat({ tool_choice: 'required' }).toolChoice).toBe('required');
    expect(chat({ tool_choice: 'none' }).toolChoice).toBe('none');
  });

  it('passes a named function tool_choice through unchanged', () => {
    const choice = { type: 'function' as const, function: { name: 'get_weather' } };
    expect(chat({ tool_choice: choice }).toolChoice).toStrictEqual(choice);
  });

  it('leaves toolChoice unset when the body has no tool_choice', () => {
    expect('toolChoice' in chat({})).toBe(false);
  });
});

describe('parseEmbeddingRequest model', () => {
  it('rejects an embedding request without model with 400 model_required', () => {
    let caught: unknown;
    try {
      service.parseEmbeddingRequest({ input: 'text' } as unknown as OpenAiEmbeddingRequest, 'req-e');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HttpException);
    const error = caught as HttpException;
    expect(error.getStatus()).toBe(400);
    expect(error.getResponse()).toEqual({
      error: {
        message: "The 'model' field is required.",
        type: 'invalid_request_error',
        param: null,
        code: 'model_required',
      },
    });
  });
});

describe('parseResponsesRequest tools and stream options', () => {
  it('maps stream_options.include_usage to streamOptions.includeUsage', () => {
    expect(responses({ stream: true, stream_options: { include_usage: true } }).streamOptions).toStrictEqual({
      includeUsage: true,
    });
    expect(responses({ stream_options: { include_usage: false } }).streamOptions).toStrictEqual({
      includeUsage: false,
    });
  });

  it('leaves streamOptions unset when the body has no stream_options', () => {
    expect('streamOptions' in responses({ stream: true })).toBe(false);
  });

  it('maps each tool with its name, description, parameters and strict flag', () => {
    const request = responses({ tools: [WEATHER_TOOL, { type: 'function', function: { name: 'noop' } }] });
    expect(request.tools).toStrictEqual([
      WEATHER_TOOL,
      {
        type: 'function',
        function: { name: 'noop', description: undefined, parameters: undefined, strict: undefined },
      },
    ]);
  });

  it('leaves tools unset for an empty tools array', () => {
    expect('tools' in responses({ tools: [] })).toBe(false);
  });

  it('passes tool_choice through unchanged', () => {
    expect(responses({ tool_choice: 'auto' }).toolChoice).toBe('auto');
    const choice = { type: 'function' as const, function: { name: 'get_weather' } };
    expect(responses({ tool_choice: choice }).toolChoice).toStrictEqual(choice);
    expect('toolChoice' in responses({})).toBe(false);
  });
});

describe('formatStreamChunk error event', () => {
  it('returns null for an error event so the caller can write its own error frame', () => {
    const event: UnifiedStreamEvent = { type: 'error', error: 'upstream failed' };
    expect(service.formatStreamChunk(event, 'chatcmpl-1', 'gpt-4o')).toBeNull();
  });
});
