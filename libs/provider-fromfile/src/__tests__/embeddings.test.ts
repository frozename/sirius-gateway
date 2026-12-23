import { describe, expect, test } from 'bun:test';
import type { nova, UnifiedEmbeddingRequest } from '@sirius/core';
import { toSiriusAdapter } from '../fromfile-provider.module.js';

/**
 * Pins how the from-file shim reads an embedding reply: vectors in input
 * order whatever order the rows arrive in, a duplicate or missing index
 * rejected, and a vector that is not an array (a base64 string) rejected
 * rather than returned as an empty vector. A fake core replays a scripted
 * reply; no network is involved.
 */

type Row = nova.UnifiedEmbeddingResponse['data'][number];

function row(index: number, embedding: number[] | string): Row {
  return { object: 'embedding', index, embedding };
}

function coreReplying(data: Row[]): nova.AiProvider {
  return {
    name: 'scripted-core',
    async createResponse(): Promise<nova.UnifiedAiResponse> {
      throw new Error('unused');
    },
    async createEmbeddings(): Promise<nova.UnifiedEmbeddingResponse> {
      return {
        object: 'list',
        data,
        model: 'emb-m',
        usage: { prompt_tokens: 3, total_tokens: 3 },
      };
    },
  };
}

const embReq: UnifiedEmbeddingRequest = {
  requestId: 'req-emb',
  model: 'emb-m',
  input: ['a', 'b', 'c'],
};

describe('from-file shim embeddings', () => {
  test('returns the vectors in input order when the upstream replies out of order', async () => {
    const adapter = toSiriusAdapter(
      'fake',
      coreReplying([row(2, [0.5, 0.6]), row(0, [0.1, 0.2]), row(1, [0.3, 0.4])]),
    );

    const res = await adapter.createEmbeddings(embReq);

    expect(res.embeddings).toEqual([
      [0.1, 0.2],
      [0.3, 0.4],
      [0.5, 0.6],
    ]);
    expect(res.usage).toEqual({ inputTokens: 3, outputTokens: 0, totalTokens: 3 });
  });

  test('rejects a reply with a duplicate index', async () => {
    const adapter = toSiriusAdapter('fake', coreReplying([row(0, [0.1]), row(0, [0.2])]));

    await expect(adapter.createEmbeddings(embReq)).rejects.toThrow('Duplicate index: 0');
  });

  test('rejects a reply with a missing index', async () => {
    const adapter = toSiriusAdapter('fake', coreReplying([row(0, [0.1]), row(2, [0.3])]));

    await expect(adapter.createEmbeddings(embReq)).rejects.toThrow('Missing index: 1');
  });

  test('rejects a base64 vector instead of returning it as an empty one', async () => {
    const adapter = toSiriusAdapter(
      'fake',
      coreReplying([row(0, [0.1, 0.2]), row(1, 'zczMPc3MTD4=')]),
    );

    await expect(adapter.createEmbeddings(embReq)).rejects.toThrow(
      'Embedding at index 1 is not an array of numbers',
    );
  });
});
