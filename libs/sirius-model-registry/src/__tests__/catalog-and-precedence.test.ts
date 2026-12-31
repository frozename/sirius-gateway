import { describe, it, expect, beforeEach } from 'bun:test';
import type { ModelCapabilityMatrix } from '@sirius/core';
import { DEFAULT_MODEL_CATALOG } from '../model-catalog';
import { ModelRegistryService } from '../model-registry.service';

/**
 * Pins the invariants the default catalog must keep for resolveModel to
 * be unambiguous, and the resolveModel precedence the registry tests do
 * not cover: canonical id over alias, and aliases that contain a colon.
 */
describe('DEFAULT_MODEL_CATALOG invariants', () => {
  it('has unique model ids', () => {
    const ids = DEFAULT_MODEL_CATALOG.map((m) => m.modelId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('has aliases that are unique and never shadow a model id', () => {
    const ids = new Set(DEFAULT_MODEL_CATALOG.map((m) => m.modelId));
    const aliases = DEFAULT_MODEL_CATALOG.flatMap((m) => m.aliases);
    expect(new Set(aliases).size).toBe(aliases.length);
    expect(aliases.filter((a) => ids.has(a))).toEqual([]);
  });

  it('gives embedding models maxOutputTokens 0 and no chat, streaming or tools', () => {
    const embedding = DEFAULT_MODEL_CATALOG.filter((m) => m.capabilities.embeddings);
    expect(embedding.map((m) => m.modelId).sort()).toEqual([
      'nomic-embed-text',
      'text-embedding-3-large',
      'text-embedding-3-small',
    ]);
    for (const m of embedding) {
      expect({ id: m.modelId, max: m.maxOutputTokens, ...m.capabilities }).toMatchObject({
        id: m.modelId,
        max: 0,
        chat: false,
        streaming: false,
        tools: false,
      });
    }
  });

  it('gives every chat model a positive output budget within its context window', () => {
    const chat = DEFAULT_MODEL_CATALOG.filter((m) => !m.capabilities.embeddings);
    expect(chat.length).toBeGreaterThan(0);
    for (const m of chat) {
      expect({ id: m.modelId, chat: m.capabilities.chat }).toEqual({ id: m.modelId, chat: true });
      expect(m.maxOutputTokens).toBeGreaterThan(0);
      expect(m.maxOutputTokens).toBeLessThanOrEqual(m.contextWindow);
    }
  });

  it('is registered in full, in catalog order, by the constructor', () => {
    const registry = new ModelRegistryService();
    expect(registry.listModels().map((m) => `${m.provider}:${m.modelId}`)).toEqual(
      DEFAULT_MODEL_CATALOG.map((m) => `${m.provider}:${m.modelId}`),
    );
    for (const m of DEFAULT_MODEL_CATALOG) {
      for (const alias of m.aliases) {
        expect(registry.resolveModel(alias)).toEqual({ modelId: m.modelId, provider: m.provider });
      }
    }
  });
});

function fixture(provider: string, modelId: string, aliases: string[] = []): ModelCapabilityMatrix {
  return {
    modelId,
    provider,
    aliases,
    capabilities: { chat: true, embeddings: false, vision: false, tools: false, streaming: false, jsonMode: false },
    contextWindow: 8192,
    maxOutputTokens: 4096,
  };
}

describe('ModelRegistryService resolve precedence', () => {
  let registry: ModelRegistryService;

  beforeEach(() => {
    registry = new ModelRegistryService();
  });

  it('prefers a canonical id over an earlier model that uses it as an alias', () => {
    registry.addModel(fixture('p-a', 'first', ['shared-name']));
    registry.addModel(fixture('p-b', 'shared-name'));
    expect(registry.resolveModel('shared-name')).toEqual({ modelId: 'shared-name', provider: 'p-b' });
  });

  it('resolves an alias containing a colon after the composite-key lookup misses', () => {
    expect(registry.resolveModel('llama3.2:latest')).toEqual({ modelId: 'llama3.2', provider: 'ollama' });
    registry.addModel(fixture('p-a', 'tagged', ['tagged:v1']));
    expect(registry.resolveModel('tagged:v1')).toEqual({ modelId: 'tagged', provider: 'p-a' });
  });

  it('returns empty results for an id it does not know', () => {
    expect(registry.getProvidersForModel('ghost')).toEqual([]);
    expect(registry.getCapabilities('ghost')).toBeUndefined();
    expect(registry.listModelsForProvider('ghost-provider')).toEqual([]);
  });
});
