import { describe, it, expect } from 'bun:test';
import { fromOpenAiEmbeddingResponse } from './openai.mapper';
import type { OpenAiEmbeddingResponse } from './openai.types';

function response(
  data: { index: number; embedding: number[] }[],
): OpenAiEmbeddingResponse {
  return {
    object: 'list',
    model: 'text-embedding-3-small',
    data: data.map((d) => ({ object: 'embedding', ...d })),
    usage: { prompt_tokens: 3, total_tokens: 3 },
  };
}

describe('fromOpenAiEmbeddingResponse embedding order', () => {
  it('returns embeddings in input order when the provider returns them out of order', () => {
    const raw = response([
      { index: 2, embedding: [0.3, 0.33] },
      { index: 0, embedding: [0.1, 0.11] },
      { index: 1, embedding: [0.2, 0.22] },
    ]);

    const unified = fromOpenAiEmbeddingResponse(raw, 'openai', 10);

    expect(unified.embeddings).toEqual([
      [0.1, 0.11],
      [0.2, 0.22],
      [0.3, 0.33],
    ]);
  });

  it('returns copies that do not alias the provider response', () => {
    const raw = response([
      { index: 1, embedding: [0.5] },
      { index: 0, embedding: [0.4] },
    ]);

    const unified = fromOpenAiEmbeddingResponse(raw, 'openai', 10);
    for (const vector of unified.embeddings) {
      for (const item of raw.data) expect(vector).not.toBe(item.embedding);
    }
    unified.embeddings[0]![0] = 99;
    unified.embeddings[1]![0] = 98;

    expect(raw.data[0]!.embedding).toEqual([0.5]);
    expect(raw.data[1]!.embedding).toEqual([0.4]);
  });

  it('maps an empty data array to no embeddings', () => {
    const unified = fromOpenAiEmbeddingResponse(response([]), 'openai', 10);

    expect(unified.embeddings).toEqual([]);
  });

  it('rejects a response with a duplicate index', () => {
    const raw = response([
      { index: 0, embedding: [0.1] },
      { index: 0, embedding: [0.2] },
    ]);

    expect(() => fromOpenAiEmbeddingResponse(raw, 'openai', 10)).toThrow();
  });

  it('rejects a response with a missing index', () => {
    const raw = response([
      { index: 0, embedding: [0.1] },
      { index: 2, embedding: [0.3] },
    ]);

    expect(() => fromOpenAiEmbeddingResponse(raw, 'openai', 10)).toThrow();
  });

  it('rejects a response with a non-integer index', () => {
    const raw = response([
      { index: 0, embedding: [0.1] },
      { index: 0.5, embedding: [0.2] },
    ]);

    expect(() => fromOpenAiEmbeddingResponse(raw, 'openai', 10)).toThrow();
  });

  it('rejects a base64 string embedding instead of splitting it into characters', () => {
    const raw = response([{ index: 0, embedding: [0.1] }]);
    (raw.data[0] as { embedding: unknown }).embedding = 'zczMPc3MTD4=';

    expect(() => fromOpenAiEmbeddingResponse(raw, 'openai', 10)).toThrow(
      'Embedding at index 0 is not an array of numbers',
    );
  });

  it('rejects an embedding that is missing or not an array', () => {
    for (const embedding of [undefined, null, 0.1, { 0: 0.1 }]) {
      const raw = response([{ index: 0, embedding: [0.1] }]);
      (raw.data[0] as { embedding: unknown }).embedding = embedding;

      expect(() => fromOpenAiEmbeddingResponse(raw, 'openai', 10)).toThrow(
        'Embedding at index 0 is not an array of numbers',
      );
    }
  });
});
