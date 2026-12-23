import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { nova } from '@sirius/core';
import type { AiProvider, ProviderStatus } from '@sirius/core';
import { overlayAnthropicNativeAuth, toSiriusAdapter } from '../fromfile-provider.module.js';

/**
 * Pins the health and model-list paths of from-file adapters that
 * reconcile.test.ts leaves open: the Anthropic-native probe (URL, headers,
 * status mapping and fetch failure), the created timestamp and skipped
 * entries of the native model list, and how toSiriusAdapter maps a nova
 * health report onto the gateway shape. Fetch is an in-process fake; no
 * request leaves the process.
 */

const KEY_VAR = 'SYNTHETIC_FROMFILE_HEALTH_KEY';
beforeEach(() => {
  process.env[KEY_VAR] = 'synthetic-native-key';
});
afterEach(() => {
  delete process.env[KEY_VAR];
});

interface Seen {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
}

function fakeFetch(
  respond: () => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(input),
      method: init?.method,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    });
    return respond();
  };
  return { fetch: impl as unknown as typeof globalThis.fetch, seen };
}

const base: AiProvider = {
  name: 'synthetic-anthropic',
  async createResponse() {
    throw new Error('unused');
  },
  async *streamResponse() {
    yield { type: 'done', finishReason: 'stop' } as const;
  },
  async createEmbeddings() {
    throw new Error('unused');
  },
  async listModels() {
    return [];
  },
  async healthCheck() {
    const status = 'healthy' as const;
    return { provider: 'synthetic-anthropic', status, lastChecked: new Date(0) };
  },
};

function overlay(fetchImpl: typeof globalThis.fetch, baseUrl?: string) {
  return overlayAnthropicNativeAuth(
    base,
    {
      name: 'synthetic-anthropic',
      apiKeyRef: '$' + KEY_VAR,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
    },
    fetchImpl,
  );
}

describe('Anthropic-native health probe', () => {
  test('a 2xx probe is healthy and asks for one model with native headers', async () => {
    const { fetch, seen } = fakeFetch(() => new Response('{"data":[]}', { status: 200 }));
    const h = await overlay(fetch, 'https://anthropic.test/v1/').healthCheck();

    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('https://anthropic.test/v1/models?limit=1');
    expect(seen[0]!.method).toBe('GET');
    expect(seen[0]!.headers['x-api-key']).toBe('synthetic-native-key');
    expect(seen[0]!.headers['anthropic-version']).toBe('2023-06-01');
    expect(seen[0]!.headers['authorization']).toBeUndefined();

    expect(Object.keys(h).sort()).toEqual(['lastChecked', 'latencyMs', 'provider', 'status']);
    expect(h.provider).toBe('synthetic-anthropic');
    expect(h.status).toBe('healthy');
    expect(h.lastChecked).toBeInstanceOf(Date);
    expect(typeof h.latencyMs).toBe('number');
  });

  test('a 4xx probe is degraded and names the status', async () => {
    for (const status of [400, 401, 404, 429, 499]) {
      const { fetch } = fakeFetch(() => new Response('', { status }));
      const h = await overlay(fetch, 'https://anthropic.test/v1').healthCheck();
      expect(h.status).toBe('degraded');
      expect(h.error).toBe(`HTTP ${status}`);
      expect(typeof h.latencyMs).toBe('number');
    }
  });

  test('a 5xx probe is down and names the status', async () => {
    for (const status of [500, 502, 503]) {
      const { fetch } = fakeFetch(() => new Response('', { status }));
      const h = await overlay(fetch, 'https://anthropic.test/v1').healthCheck();
      expect(h.status).toBe('down');
      expect(h.error).toBe(`HTTP ${status}`);
    }
  });

  test('a fetch that throws is down with its message and no latency', async () => {
    const { fetch } = fakeFetch(() => {
      throw new Error('synthetic connection refused');
    });
    const h = await overlay(fetch, 'https://anthropic.test/v1').healthCheck();
    expect(Object.keys(h).sort()).toEqual(['error', 'lastChecked', 'provider', 'status']);
    expect(h.provider).toBe('synthetic-anthropic');
    expect(h.status).toBe('down');
    expect(h.error).toBe('synthetic connection refused');
    expect(h.lastChecked).toBeInstanceOf(Date);
  });

  test('an entry without baseUrl probes the public default endpoint', async () => {
    const { fetch, seen } = fakeFetch(() => new Response('{"data":[]}', { status: 200 }));
    await overlay(fetch).healthCheck();
    expect(seen.map((s) => s.url)).toEqual(['https://api.anthropic.com/v1/models?limit=1']);
  });

  test('the overlay keeps the wrapped adapter name and chat paths', async () => {
    const { fetch, seen } = fakeFetch(() => new Response('{"data":[]}', { status: 200 }));
    const adapter = overlay(fetch, 'https://anthropic.test/v1');
    expect(adapter.name).toBe('synthetic-anthropic');
    expect(adapter.createResponse).toBe(base.createResponse);
    expect(adapter.streamResponse).toBe(base.streamResponse);
    expect(adapter.createEmbeddings).toBe(base.createEmbeddings);
    expect(seen).toHaveLength(0);
  });
});

describe('Anthropic-native model list', () => {
  test('created_at is whole seconds, a bad date is dropped, a missing id skipped', async () => {
    const { fetch, seen } = fakeFetch(
      () =>
        new Response(
          JSON.stringify({
            data: [
              { id: 'synthetic-model-20260102', created_at: '2026-01-02T03:04:05.678Z' },
              { id: 'synthetic-plain', created_at: 'not a date' },
              { id: 'synthetic-bare' },
              { id: 'synthetic-short-2026010' },
              { display_name: 'no id' },
              { id: '' },
            ],
          }),
          { status: 200 },
        ),
    );
    const models = await overlay(fetch, 'https://anthropic.test/v1/').listModels();

    expect(seen.map((s) => s.url)).toEqual(['https://anthropic.test/v1/models']);
    expect(models).toEqual([
      {
        id: 'synthetic-model-20260102',
        provider: 'synthetic-anthropic',
        created: Math.floor(Date.UTC(2026, 0, 2, 3, 4, 5, 678) / 1000),
        ownedBy: 'anthropic',
      },
      { id: 'synthetic-model', provider: 'synthetic-anthropic', ownedBy: 'anthropic' },
      { id: 'synthetic-plain', provider: 'synthetic-anthropic', ownedBy: 'anthropic' },
      { id: 'synthetic-bare', provider: 'synthetic-anthropic', ownedBy: 'anthropic' },
      { id: 'synthetic-short-2026010', provider: 'synthetic-anthropic', ownedBy: 'anthropic' },
    ]);
    for (const m of models) {
      if (m.id !== 'synthetic-model-20260102') expect(Object.hasOwn(m, 'created')).toBe(false);
    }
  });

  test('a body without data is an empty list', async () => {
    const { fetch } = fakeFetch(() => new Response('{}', { status: 200 }));
    expect(await overlay(fetch, 'https://anthropic.test/v1').listModels()).toEqual([]);
  });
});

describe('toSiriusAdapter health mapping', () => {
  function core(health?: nova.ProviderHealth): nova.AiProvider {
    return {
      name: 'synthetic-core',
      async createResponse(): Promise<nova.UnifiedAiResponse> {
        throw new Error('unused');
      },
      ...(health ? { healthCheck: async () => health } : {}),
    };
  }

  test('a core without a health check is reported healthy under the adapter name', async () => {
    const h = await toSiriusAdapter('synthetic-adapter', core()).healthCheck();
    expect(Object.keys(h).sort()).toEqual(['lastChecked', 'provider', 'status']);
    expect(h.provider).toBe('synthetic-adapter');
    expect(h.status).toBe('healthy');
    expect(h.lastChecked).toBeInstanceOf(Date);
  });

  test('nova states map to healthy, down and degraded', async () => {
    const lastChecked = '2026-01-02T03:04:05.000Z';
    const cases: Array<[nova.ProviderHealth['state'], ProviderStatus]> = [
      ['healthy', 'healthy'],
      ['unhealthy', 'down'],
      ['degraded', 'degraded'],
      ['unknown', 'degraded'],
    ];
    for (const [state, status] of cases) {
      const adapter = toSiriusAdapter('synthetic-adapter', core({ state, lastChecked }));
      const h = await adapter.healthCheck();
      expect(h.status).toBe(status);
    }
  });

  test('lastChecked becomes a Date, latency and error are kept only when present', async () => {
    const lastChecked = '2026-01-02T03:04:05.000Z';
    const full = await toSiriusAdapter(
      'synthetic-adapter',
      core({ state: 'unhealthy', lastChecked, latencyMs: 0, error: 'synthetic upstream error' }),
    ).healthCheck();
    expect(full).toEqual({
      provider: 'synthetic-adapter',
      status: 'down',
      latencyMs: 0,
      lastChecked: new Date(lastChecked),
      error: 'synthetic upstream error',
    });

    for (const empty of [
      { latencyMs: null, error: null },
      { error: '' },
      {},
    ] satisfies Array<Partial<nova.ProviderHealth>>) {
      const h = await toSiriusAdapter(
        'synthetic-adapter',
        core({ state: 'healthy', lastChecked, ...empty }),
      ).healthCheck();
      expect(Object.keys(h).sort()).toEqual(['lastChecked', 'provider', 'status']);
      expect(h.lastChecked.getTime()).toBe(Date.UTC(2026, 0, 2, 3, 4, 5));
    }
  });
});
