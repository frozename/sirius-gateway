import { afterEach, describe, expect, it } from 'bun:test';
import { UnsupportedRequestError } from '@sirius/core';
import { OllamaAdapter } from '../ollama.adapter.js';
import { collectAsync, mockFetch } from '../../../sirius-core/src/__tests__/test-helpers.js';
import { makeUnifiedRequest } from '../../../sirius-core/src/__tests__/fixtures.js';

/** #87: a refused image URL never reaches Ollama on either chat path. */

const remoteImageRequest = (stream: boolean) =>
  makeUnifiedRequest({
    model: 'llava',
    stream,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe this' },
          { type: 'image_url', imageUrl: 'https://example.com/cat.png' },
        ],
      },
    ],
  });

describe('OllamaAdapter remote image refusal (#87)', () => {
  const adapter = new OllamaAdapter('http://ollama.invalid:11434');
  let restoreFetch: (() => void) | undefined;
  let fetchCalls = 0;

  afterEach(() => {
    restoreFetch?.();
    restoreFetch = undefined;
    fetchCalls = 0;
  });

  function countFetches() {
    restoreFetch = mockFetch(() => {
      fetchCalls++;
      return new Response('{}', { status: 200 });
    });
  }

  it('createResponse rejects with UnsupportedRequestError and makes no fetch', async () => {
    countFetches();
    await expect(adapter.createResponse(remoteImageRequest(false))).rejects.toBeInstanceOf(
      UnsupportedRequestError,
    );
    expect(fetchCalls).toBe(0);
  });

  it('streamResponse throws UnsupportedRequestError and makes no fetch', async () => {
    countFetches();
    await expect(collectAsync(adapter.streamResponse(remoteImageRequest(true)))).rejects.toBeInstanceOf(
      UnsupportedRequestError,
    );
    expect(fetchCalls).toBe(0);
  });
});
