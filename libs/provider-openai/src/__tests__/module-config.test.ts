import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { ProviderRegistry } from '@sirius/core';
import { OpenAiAdapter } from '../openai.adapter.js';
import { OpenAiProviderModule } from '../openai-provider.module.js';
import {
  createJsonResponse,
  mockFetch,
} from '../../../sirius-core/src/__tests__/test-helpers.js';

/**
 * Pins how OpenAiProviderModule turns configuration into a registered
 * adapter: forRootAsync reads OPENAI_API_KEY and OPENAI_BASE_URL with their
 * defaults and registers the adapter only when a key is set, and forRoot
 * builds the adapter from the given config with the same default base URL.
 * The factories are called directly with a stubbed ConfigService and a real
 * ProviderRegistry, so no Nest container boots. The base URL and key an
 * adapter was built with are read off one listModels call to an in-process
 * fake fetch; nothing reaches the network.
 */

type ModuleDef = ReturnType<typeof OpenAiProviderModule.forRootAsync>;
type ConfigStub = { get: (name: string, fallback: string) => string };
type AdapterFactory = (config?: ConfigStub) => OpenAiAdapter;
type RegisterFactory = (registry: ProviderRegistry, adapter: OpenAiAdapter) => void;

const DEFAULT_BASE_URL = 'https://api.openai.com';

function providerFor(mod: ModuleDef, token: unknown): { useFactory: unknown; inject: unknown } {
  for (const p of mod.providers ?? []) {
    if (typeof p === 'object' && 'provide' in p && p.provide === token && 'useFactory' in p) {
      return { useFactory: p.useFactory, inject: p.inject };
    }
  }
  throw new Error(`no factory provider for ${String(token)}`);
}

let seen: string[][] = [];
let requests: { url: string; authorization: string | null }[] = [];
let restoreFetch: (() => void) | undefined;
let key = '';

function config(values: Record<string, string>): ConfigStub {
  return {
    get: (name: string, fallback: string): string => {
      seen.push([name, fallback]);
      return values[name] ?? fallback;
    },
  };
}

function asyncAdapter(values: Record<string, string>): OpenAiAdapter {
  const factory = providerFor(OpenAiProviderModule.forRootAsync(), OpenAiAdapter)
    .useFactory as AdapterFactory;
  return factory(config(values));
}

async function target(adapter: OpenAiAdapter) {
  await adapter.listModels();
  expect(requests).toHaveLength(1);
  return requests[0]!;
}

beforeEach(() => {
  key = ['placeholder', 'openai', 'key'].join('-');
  seen = [];
  requests = [];
  restoreFetch = mockFetch((req) => {
    const r = req as Request;
    requests.push({ url: r.url, authorization: r.headers.get('authorization') });
    return createJsonResponse({ object: 'list', data: [] });
  });
});

afterEach(() => {
  restoreFetch?.();
});

describe('forRootAsync configuration', () => {
  test('reads OPENAI_API_KEY with an empty default and OPENAI_BASE_URL with the public default', () => {
    asyncAdapter({});
    expect(seen).toEqual([
      ['OPENAI_API_KEY', ''],
      ['OPENAI_BASE_URL', DEFAULT_BASE_URL],
    ]);
  });

  test('injects ConfigService into the adapter factory and exports the adapter', () => {
    const mod = OpenAiProviderModule.forRootAsync();
    expect(providerFor(mod, OpenAiAdapter).inject).toEqual([ConfigService]);
    expect(mod.exports).toEqual([OpenAiAdapter]);
    expect(mod.module).toBe(OpenAiProviderModule);
  });

  test('builds the adapter from the configured key and base URL', async () => {
    const adapter = asyncAdapter({
      OPENAI_API_KEY: key,
      OPENAI_BASE_URL: 'http://upstream.test/compat',
    });
    expect(adapter).toBeInstanceOf(OpenAiAdapter);
    expect(adapter.isConfigured()).toBe(true);
    expect(await target(adapter)).toEqual({
      url: 'http://upstream.test/compat/v1/models',
      authorization: `Bearer ${key}`,
    });
  });

  test('falls back to the public base URL when only the key is set', async () => {
    const adapter = asyncAdapter({ OPENAI_API_KEY: key });
    expect((await target(adapter)).url).toBe(`${DEFAULT_BASE_URL}/v1/models`);
  });

  test('builds an unconfigured adapter when nothing is set', () => {
    expect(asyncAdapter({}).isConfigured()).toBe(false);
  });
});

describe('forRootAsync registration', () => {
  function register(adapter: OpenAiAdapter): ProviderRegistry {
    const entry = providerFor(OpenAiProviderModule.forRootAsync(), 'REGISTER_OPENAI');
    expect(entry.inject).toEqual([ProviderRegistry, OpenAiAdapter]);
    const registry = new ProviderRegistry();
    (entry.useFactory as RegisterFactory)(registry, adapter);
    return registry;
  }

  test('registers the adapter as openai when a key is set', () => {
    const adapter = asyncAdapter({ OPENAI_API_KEY: key });
    const registry = register(adapter);
    expect(registry.getNames()).toEqual(['openai']);
    expect(registry.get('openai')).toBe(adapter);
  });

  test('registers nothing when OPENAI_API_KEY is unset or empty', () => {
    expect(register(asyncAdapter({})).getNames()).toEqual([]);
    expect(register(asyncAdapter({ OPENAI_API_KEY: '' })).getNames()).toEqual([]);
  });

  test('builds the adapter without any network call', () => {
    register(asyncAdapter({ OPENAI_API_KEY: key }));
    expect(requests).toEqual([]);
  });
});

describe('forRoot', () => {
  test('builds the adapter from the given key with the public base URL by default', async () => {
    const mod = OpenAiProviderModule.forRoot({ apiKey: key });
    const adapter = (providerFor(mod, OpenAiAdapter).useFactory as AdapterFactory)();
    expect(adapter.isConfigured()).toBe(true);
    expect(await target(adapter)).toEqual({
      url: `${DEFAULT_BASE_URL}/v1/models`,
      authorization: `Bearer ${key}`,
    });
    expect(seen).toEqual([]);
  });

  test('uses the given base URL', async () => {
    const mod = OpenAiProviderModule.forRoot({ apiKey: key, baseUrl: 'http://upstream.test' });
    const adapter = (providerFor(mod, OpenAiAdapter).useFactory as AdapterFactory)();
    expect((await target(adapter)).url).toBe('http://upstream.test/v1/models');
  });

  test('registers the adapter as openai and exports it', () => {
    const mod = OpenAiProviderModule.forRoot({ apiKey: key });
    expect(mod.exports).toEqual([OpenAiAdapter]);
    expect(mod.module).toBe(OpenAiProviderModule);
    const adapter = (providerFor(mod, OpenAiAdapter).useFactory as AdapterFactory)();
    const entry = providerFor(mod, 'REGISTER_OPENAI');
    expect(entry.inject).toEqual([ProviderRegistry, OpenAiAdapter]);
    const registry = new ProviderRegistry();
    (entry.useFactory as RegisterFactory)(registry, adapter);
    expect(registry.getNames()).toEqual(['openai']);
    expect(registry.get('openai')).toBe(adapter);
  });
});
