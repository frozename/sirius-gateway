import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { ProviderRegistry } from '@sirius/core';
import { OllamaAdapter } from '../ollama.adapter.js';
import { OllamaProviderModule } from '../ollama-provider.module.js';
import type { OllamaChatResponse } from '../ollama.types.js';
import {
  createJsonResponse,
  mockFetch,
} from '../../../sirius-core/src/__tests__/test-helpers.js';
import { makeUnifiedRequest } from '../../../sirius-core/src/__tests__/fixtures.js';

/**
 * Pins how OllamaProviderModule turns configuration into a registered
 * adapter: forRootAsync reads OLLAMA_BASE_URL with the local default and
 * always registers the adapter (Ollama needs no key), and forRoot builds the
 * adapter from the given config with the same default base URL. The factories
 * are called directly with a stubbed ConfigService and a real
 * ProviderRegistry, so no Nest container boots. The base URL an adapter was
 * built with is read off one createResponse call to an in-process fake
 * fetch; nothing reaches the network.
 */

type ModuleDef = ReturnType<typeof OllamaProviderModule.forRootAsync>;
type ConfigStub = { get: (name: string, fallback: string) => string };
type AdapterFactory = (config?: ConfigStub) => OllamaAdapter;
type RegisterFactory = (registry: ProviderRegistry, adapter: OllamaAdapter) => void;

const DEFAULT_BASE_URL = 'http://localhost:11434';

const REPLY: OllamaChatResponse = {
  model: 'ollama-module-pin',
  created_at: '2024-01-01T00:00:00Z',
  message: { role: 'assistant', content: 'ok' },
  done: true,
  done_reason: 'stop',
  prompt_eval_count: 1,
  eval_count: 1,
};

function providerFor(mod: ModuleDef, token: unknown): { useFactory: unknown; inject: unknown } {
  for (const p of mod.providers ?? []) {
    if (typeof p === 'object' && 'provide' in p && p.provide === token && 'useFactory' in p) {
      return { useFactory: p.useFactory, inject: p.inject };
    }
  }
  throw new Error(`no factory provider for ${String(token)}`);
}

let seen: string[][] = [];
let urls: string[] = [];
let restoreFetch: (() => void) | undefined;

function config(values: Record<string, string>): ConfigStub {
  return {
    get: (name: string, fallback: string): string => {
      seen.push([name, fallback]);
      return values[name] ?? fallback;
    },
  };
}

function asyncAdapter(values: Record<string, string>): OllamaAdapter {
  const factory = providerFor(OllamaProviderModule.forRootAsync(), OllamaAdapter)
    .useFactory as AdapterFactory;
  return factory(config(values));
}

function register(mod: ModuleDef, adapter: OllamaAdapter): ProviderRegistry {
  const entry = providerFor(mod, 'REGISTER_OLLAMA');
  expect(entry.inject).toEqual([ProviderRegistry, OllamaAdapter]);
  const registry = new ProviderRegistry();
  (entry.useFactory as RegisterFactory)(registry, adapter);
  return registry;
}

async function chatUrl(adapter: OllamaAdapter): Promise<string> {
  await adapter.createResponse(makeUnifiedRequest({ model: 'ollama-module-pin' }));
  expect(urls).toHaveLength(1);
  return urls[0]!;
}

beforeEach(() => {
  seen = [];
  urls = [];
  restoreFetch = mockFetch((req) => {
    urls.push((req as Request).url);
    return createJsonResponse(REPLY);
  });
});

afterEach(() => {
  restoreFetch?.();
});

describe('forRootAsync configuration', () => {
  test('reads only OLLAMA_BASE_URL, with the local default', () => {
    asyncAdapter({});
    expect(seen).toEqual([['OLLAMA_BASE_URL', DEFAULT_BASE_URL]]);
  });

  test('injects ConfigService into the adapter factory and exports the adapter', () => {
    const mod = OllamaProviderModule.forRootAsync();
    expect(providerFor(mod, OllamaAdapter).inject).toEqual([ConfigService]);
    expect(mod.exports).toEqual([OllamaAdapter]);
    expect(mod.module).toBe(OllamaProviderModule);
  });

  test('builds the adapter from the configured base URL', async () => {
    const adapter = asyncAdapter({ OLLAMA_BASE_URL: 'http://upstream.test/ollama-proxy' });
    expect(adapter).toBeInstanceOf(OllamaAdapter);
    expect(await chatUrl(adapter)).toBe('http://upstream.test/ollama-proxy/api/chat');
  });

  test('falls back to the local base URL when nothing is set', async () => {
    expect(await chatUrl(asyncAdapter({}))).toBe(`${DEFAULT_BASE_URL}/api/chat`);
  });
});

describe('forRootAsync registration', () => {
  test('registers the adapter as ollama even with no configuration at all', () => {
    const adapter = asyncAdapter({});
    expect(adapter.isConfigured()).toBe(true);
    const registry = register(OllamaProviderModule.forRootAsync(), adapter);
    expect(registry.getNames()).toEqual(['ollama']);
    expect(registry.get('ollama')).toBe(adapter);
  });

  test('builds and registers the adapter without any network call', () => {
    register(OllamaProviderModule.forRootAsync(), asyncAdapter({}));
    expect(urls).toEqual([]);
  });
});

describe('forRoot', () => {
  test('builds the adapter with the local base URL when no config is given', async () => {
    const mod = OllamaProviderModule.forRoot();
    const adapter = (providerFor(mod, OllamaAdapter).useFactory as AdapterFactory)();
    expect(await chatUrl(adapter)).toBe(`${DEFAULT_BASE_URL}/api/chat`);
    expect(seen).toEqual([]);
  });

  test('falls back to the local base URL when the config omits it', async () => {
    const mod = OllamaProviderModule.forRoot({});
    const adapter = (providerFor(mod, OllamaAdapter).useFactory as AdapterFactory)();
    expect(await chatUrl(adapter)).toBe(`${DEFAULT_BASE_URL}/api/chat`);
  });

  test('uses the given base URL', async () => {
    const mod = OllamaProviderModule.forRoot({ baseUrl: 'http://upstream.test' });
    const adapter = (providerFor(mod, OllamaAdapter).useFactory as AdapterFactory)();
    expect(await chatUrl(adapter)).toBe('http://upstream.test/api/chat');
  });

  test('registers the adapter as ollama and exports it', () => {
    const mod = OllamaProviderModule.forRoot({ baseUrl: 'http://upstream.test' });
    expect(mod.exports).toEqual([OllamaAdapter]);
    expect(mod.module).toBe(OllamaProviderModule);
    const adapter = (providerFor(mod, OllamaAdapter).useFactory as AdapterFactory)();
    const registry = register(mod, adapter);
    expect(registry.getNames()).toEqual(['ollama']);
    expect(registry.get('ollama')).toBe(adapter);
    expect(urls).toEqual([]);
  });
});
