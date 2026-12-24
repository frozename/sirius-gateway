import { describe, it, expect } from 'bun:test';
import { toOllamaRequest } from '../ollama.mapper';
import { makeUnifiedRequest } from '../../../../libs/sirius-core/src/__tests__/fixtures';

/**
 * Pins toOllamaRequest rules that mapper.test.ts leaves open: which
 * generation options reach the wire and under which key, zero values kept,
 * no options object when none is set, the stream flag, tool definitions with
 * their description and parameters defaults, no tools key for an empty list,
 * and how multi-part content is flattened into text and images.
 */

describe('toOllamaRequest generation options', () => {
  it('maps temperature, topP, maxTokens and stop to their Ollama option keys', () => {
    const ollama = toOllamaRequest(
      makeUnifiedRequest({
        model: 'ollama-fields-pin',
        temperature: 0.3,
        topP: 0.9,
        maxTokens: 64,
        stop: ['###', 'END'],
      }),
    );

    expect(ollama.options).toEqual({
      temperature: 0.3,
      top_p: 0.9,
      num_predict: 64,
      stop: ['###', 'END'],
    });
  });

  it('keeps zero values for temperature, topP and maxTokens', () => {
    const ollama = toOllamaRequest(makeUnifiedRequest({ temperature: 0, topP: 0, maxTokens: 0 }));

    expect(ollama.options).toEqual({ temperature: 0, top_p: 0, num_predict: 0 });
  });

  it('adds no options key when no generation option is set', () => {
    const ollama = toOllamaRequest(makeUnifiedRequest());

    expect('options' in ollama).toBe(false);
    expect(Object.keys(ollama)).toEqual(['model', 'messages', 'stream']);
  });

  it('carries the stream flag as given', () => {
    expect(toOllamaRequest(makeUnifiedRequest({ stream: true })).stream).toBe(true);
    expect(toOllamaRequest(makeUnifiedRequest({ stream: false })).stream).toBe(false);
  });

  it('drops fields Ollama /api/chat does not take', () => {
    const ollama = toOllamaRequest(
      makeUnifiedRequest({
        toolChoice: 'auto',
        streamOptions: { includeUsage: true },
        user: 'user-pin',
        metadata: { k: 'v' },
      }),
    );

    expect(Object.keys(ollama)).toEqual(['model', 'messages', 'stream']);
  });
});

describe('toOllamaRequest tool definitions', () => {
  it('maps each tool to a function definition in order', () => {
    const ollama = toOllamaRequest(
      makeUnifiedRequest({
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Current weather',
              parameters: { type: 'object', properties: { loc: { type: 'string' } } },
              strict: true,
            },
          },
          { type: 'function', function: { name: 'get_time', description: 'Clock' } },
        ],
      }),
    );

    expect(ollama.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Current weather',
          parameters: { type: 'object', properties: { loc: { type: 'string' } } },
        },
      },
      {
        type: 'function',
        function: { name: 'get_time', description: 'Clock', parameters: {} },
      },
    ]);
  });

  it('defaults a missing description to an empty string and missing parameters to {}', () => {
    const ollama = toOllamaRequest(
      makeUnifiedRequest({ tools: [{ type: 'function', function: { name: 'noop' } }] }),
    );

    expect(ollama.tools).toEqual([
      { type: 'function', function: { name: 'noop', description: '', parameters: {} } },
    ]);
  });

  it('adds no tools key for an empty or absent tool list', () => {
    expect('tools' in toOllamaRequest(makeUnifiedRequest({ tools: [] }))).toBe(false);
    expect('tools' in toOllamaRequest(makeUnifiedRequest())).toBe(false);
  });
});

describe('toOllamaRequest multi-part content', () => {
  it('joins every text part with no separator and treats a missing text as empty', () => {
    const ollama = toOllamaRequest(
      makeUnifiedRequest({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'first ' },
              { type: 'text' },
              { type: 'image_url', imageUrl: 'aW1hZ2Utb25l' },
              { type: 'text', text: 'second' },
            ],
          },
        ],
      }),
    );

    expect(ollama.messages[0]?.content).toBe('first second');
  });

  it('keeps every image in order and skips image parts with no URL', () => {
    const ollama = toOllamaRequest(
      makeUnifiedRequest({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image_url', imageUrl: 'aW1hZ2Utb25l' },
              { type: 'image_url' },
              { type: 'image_url', imageUrl: '' },
              { type: 'image_url', imageUrl: 'aW1hZ2UtdHdv' },
            ],
          },
        ],
      }),
    );

    expect(ollama.messages[0]).toEqual({
      role: 'user',
      content: '',
      images: ['aW1hZ2Utb25l', 'aW1hZ2UtdHdv'],
    });
  });

  it('adds no images key when multi-part content has no image', () => {
    const ollama = toOllamaRequest(
      makeUnifiedRequest({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'only text' }] }],
      }),
    );

    expect(ollama.messages[0]).toEqual({ role: 'user', content: 'only text' });
  });
});
