import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { ProviderRegistry } from '@sirius/core';
import { AnthropicAdapter } from '../anthropic.adapter.js';
import { AnthropicProviderModule } from '../anthropic-provider.module.js';
import type { AnthropicResponse } from '../anthropic.types.js';
import {
  createJsonResponse,
  mockFetch,
} from '../../../sirius-core/src/__tests__/test-helpers.js';
import { makeUnifiedRequest } from '../../../sirius-core/src/__tests__/fixtures.js';

/**
 * Pins how AnthropicProviderModule turns configuration into a registered
 * adapter: forRootAsync reads ANTHROPIC_API_KEY and ANTHROPIC_BASE_URL with
 * their defaults and registers the adapter only when a key is set, and
 * forRoot builds the adapter from the given config with the same default
 * base URL. The factories are called directly with a stubbed ConfigService
 * and a real ProviderRegistry, so no Nest container boots. The base URL and
 * key an adapter was built with are read off one createResponse call to an
 * in-process fake fetch; nothing reaches the network.
 */

type ModuleDef = ReturnType<typeof AnthropicProviderModule.forRootAsync>;
type ConfigStub = { get: (name: string, fallback: string) => string };
type AdapterFactory = (config?: ConfigStub) => AnthropicAdapter;
type RegisterFactory = (registry: ProviderRegistry, adapter: AnthropicAdapter) => void;

const DEFAULT_BASE_URL = 'https://api.anthropic.com';

const REPLY: AnthropicResponse = {
  id: 'msg_module_1',
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: 'ok' }],
  model: 'messages-module-pin',
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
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
let requests: { url: string; apiKey: string | null }[] = [];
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

function asyncAdapter(values: Record<string, string>): AnthropicAdapter {
  const factory = providerFor(AnthropicProviderModule.forRootAsync(), AnthropicAdapter)
    .useFactory as AdapterFactory;
  return factory(config(values));
}

async function target(adapter: AnthropicAdapter) {
  await adapter.createResponse(makeUnifiedRequest({ model: 'messages-module-pin' }));
  expect(requests).toHaveLength(1);
  return requests[0]!;
}

beforeEach(() => {
  key = ['placeholder', 'anthropic', 'key'].join('-');
  seen = [];
  requests = [];
  restoreFetch = mockFetch((req) => {
    const r = req as Request;
    requests.push({ url: r.url, apiKey: r.headers.get('x-api-key') });
    return createJsonResponse(REPLY);
  });
});

afterEach(() => {
  restoreFetch?.();
});

describe('forRootAsync configuration', () => {
  test('reads ANTHROPIC_API_KEY with an empty default and ANTHROPIC_BASE_URL with the public default', () => {
    asyncAdapter({});
    expect(seen).toEqual([
      ['ANTHROPIC_API_KEY', ''],
      ['ANTHROPIC_BASE_URL', DEFAULT_BASE_URL],
    ]);
  });

  test('injects ConfigService into the adapter factory and exports the adapter', () => {
    const mod = AnthropicProviderModule.forRootAsync();
    expect(providerFor(mod, AnthropicAdapter).inject).toEqual([ConfigService]);
    expect(mod.exports).toEqual([AnthropicAdapter]);
    expect(mod.module).toBe(AnthropicProviderModule);
  });

  test('builds the adapter from the configured key and base URL', async () => {
    const adapter = asyncAdapter({
      ANTHROPIC_API_KEY: key,
      ANTHROPIC_BASE_URL: 'http://upstream.test/messages-proxy',
    });
    expect(adapter).toBeInstanceOf(AnthropicAdapter);
    expect(adapter.isConfigured()).toBe(true);
    expect(await target(adapter)).toEqual({
      url: 'http://upstream.test/messages-proxy/v1/messages',
      apiKey: key,
    });
  });

  test('falls back to the public base URL when only the key is set', async () => {
    const adapter = asyncAdapter({ ANTHROPIC_API_KEY: key });
    expect((await target(adapter)).url).toBe(`${DEFAULT_BASE_URL}/v1/messages`);
  });

  test('builds an unconfigured adapter when nothing is set', () => {
    expect(asyncAdapter({}).isConfigured()).toBe(false);
  });
});

describe('forRootAsync registration', () => {
  function register(adapter: AnthropicAdapter): ProviderRegistry {
    const entry = providerFor(AnthropicProviderModule.forRootAsync(), 'REGISTER_ANTHROPIC');
    expect(entry.inject).toEqual([ProviderRegistry, AnthropicAdapter]);
    const registry = new ProviderRegistry();
    (entry.useFactory as RegisterFactory)(registry, adapter);
    return registry;
  }

  test('registers the adapter as anthropic when a key is set', () => {
    const adapter = asyncAdapter({ ANTHROPIC_API_KEY: key });
    const registry = register(adapter);
    expect(registry.getNames()).toEqual(['anthropic']);
    expect(registry.get('anthropic')).toBe(adapter);
  });

  test('registers nothing when ANTHROPIC_API_KEY is unset or empty', () => {
    expect(register(asyncAdapter({})).getNames()).toEqual([]);
    expect(register(asyncAdapter({ ANTHROPIC_API_KEY: '' })).getNames()).toEqual([]);
  });

  test('builds and registers the adapter without any network call', () => {
    register(asyncAdapter({ ANTHROPIC_API_KEY: key }));
    expect(requests).toEqual([]);
  });
});

describe('forRoot', () => {
  test('builds the adapter from the given key with the public base URL by default', async () => {
    const mod = AnthropicProviderModule.forRoot({ apiKey: key });
    const adapter = (providerFor(mod, AnthropicAdapter).useFactory as AdapterFactory)();
    expect(adapter.isConfigured()).toBe(true);
    expect(await target(adapter)).toEqual({
      url: `${DEFAULT_BASE_URL}/v1/messages`,
      apiKey: key,
    });
    expect(seen).toEqual([]);
  });

  test('uses the given base URL', async () => {
    const mod = AnthropicProviderModule.forRoot({ apiKey: key, baseUrl: 'http://upstream.test' });
    const adapter = (providerFor(mod, AnthropicAdapter).useFactory as AdapterFactory)();
    expect((await target(adapter)).url).toBe('http://upstream.test/v1/messages');
  });

  test('registers the adapter as anthropic and exports it', () => {
    const mod = AnthropicProviderModule.forRoot({ apiKey: key });
    expect(mod.exports).toEqual([AnthropicAdapter]);
    expect(mod.module).toBe(AnthropicProviderModule);
    const adapter = (providerFor(mod, AnthropicAdapter).useFactory as AdapterFactory)();
    const entry = providerFor(mod, 'REGISTER_ANTHROPIC');
    expect(entry.inject).toEqual([ProviderRegistry, AnthropicAdapter]);
    const registry = new ProviderRegistry();
    (entry.useFactory as RegisterFactory)(registry, adapter);
    expect(registry.getNames()).toEqual(['anthropic']);
    expect(registry.get('anthropic')).toBe(adapter);
  });
});
