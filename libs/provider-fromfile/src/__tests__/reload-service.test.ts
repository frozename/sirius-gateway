import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { stringify as stringifyYaml } from 'yaml';
import { ProviderRegistry } from '@sirius/core';
import type { AiProvider } from '@sirius/core';
import { FromFileReloadService, reconcileFromFileProviders } from '../fromfile-provider.module.js';

/**
 * Pins FromFileReloadService, the state behind POST /providers/reload
 * whose result body llamactl parses: where the file path comes from, how
 * ownership carries from one reload to the next, that providers it does
 * not own are left alone, that setPath redirects the next reload, and that
 * a file that fails to parse changes nothing. reconcile.test.ts covers the
 * stateless reconcileFromFileProviders. A stubbed ConfigService and a real
 * ProviderRegistry stand in for the Nest container; adapters are built but
 * never called.
 */

let dir = '';
let seenKeys: Array<[string, unknown]> = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reload-service-'));
  seenKeys = [];
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function config(value: string): ConfigService {
  const stub = {
    get: (key: string, fallback: unknown) => {
      seenKeys.push([key, fallback]);
      return key === 'LLAMACTL_PROVIDERS_FILE' ? value : fallback;
    },
  };
  return stub as unknown as ConfigService;
}

function write(path: string, names: string[]): void {
  writeFileSync(
    path,
    stringifyYaml({
      providers: names.map((name) => ({
        name,
        kind: 'openai',
        baseUrl: `https://${name}.test/v1`,
      })),
    }),
  );
}

function native(name: string): AiProvider {
  return {
    name,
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
      return { provider: name, status: 'healthy' as const, lastChecked: new Date(0) };
    },
  };
}

describe('FromFileReloadService path', () => {
  test('the path is LLAMACTL_PROVIDERS_FILE from config, read once at construction', () => {
    const path = join(dir, 'from-config.yaml');
    const service = new FromFileReloadService(config(path), new ProviderRegistry());
    expect(service.getPath()).toBe(path);
    expect(seenKeys).toEqual([['LLAMACTL_PROVIDERS_FILE', '']]);
  });

  test('an empty config value falls back to the loader path resolution', () => {
    const path = join(dir, 'from-env.yaml');
    const saved = process.env.LLAMACTL_PROVIDERS_FILE;
    process.env.LLAMACTL_PROVIDERS_FILE = path;
    try {
      const service = new FromFileReloadService(config(''), new ProviderRegistry());
      expect(service.getPath()).toBe(path);
    } finally {
      if (saved === undefined) delete process.env.LLAMACTL_PROVIDERS_FILE;
      else process.env.LLAMACTL_PROVIDERS_FILE = saved;
    }
  });

  test('setPath redirects the next reload, which reports the new path', () => {
    const first = join(dir, 'first.yaml');
    const second = join(dir, 'second.yaml');
    write(first, ['synthetic-a']);
    write(second, ['synthetic-b']);
    const registry = new ProviderRegistry();
    const service = new FromFileReloadService(config(first), registry);
    expect(service.reload().added).toEqual(['synthetic-a']);

    service.setPath(second);
    expect(service.getPath()).toBe(second);
    expect(service.reload()).toEqual({
      path: second,
      added: ['synthetic-b'],
      removed: ['synthetic-a'],
      kept: [],
      skipped: [],
    });
    expect(registry.getNames()).toEqual(['synthetic-b']);
  });
});

describe('FromFileReloadService ownership', () => {
  test('a first reload without setOwned reports every entry as added', () => {
    const path = join(dir, 'p.yaml');
    write(path, ['synthetic-a', 'synthetic-b']);
    const registry = new ProviderRegistry();
    const service = new FromFileReloadService(config(path), registry);
    expect(service.reload()).toEqual({
      path,
      added: ['synthetic-a', 'synthetic-b'],
      removed: [],
      kept: [],
      skipped: [],
    });
    expect(registry.getNames().sort()).toEqual(['synthetic-a', 'synthetic-b']);
  });

  test('names passed to setOwned at boot are kept by the first reload', () => {
    const path = join(dir, 'p.yaml');
    write(path, ['synthetic-a']);
    const registry = new ProviderRegistry();
    const { ownedAfter } = reconcileFromFileProviders(path, registry, []);
    const service = new FromFileReloadService(config(path), registry);
    service.setOwned(ownedAfter);
    expect(service.reload()).toMatchObject({ added: [], removed: [], kept: ['synthetic-a'] });
  });

  test('ownership carries from one reload to the next', () => {
    const path = join(dir, 'p.yaml');
    const registry = new ProviderRegistry();
    const service = new FromFileReloadService(config(path), registry);

    write(path, ['synthetic-a', 'synthetic-b']);
    service.reload();

    write(path, ['synthetic-b', 'synthetic-c']);
    expect(service.reload()).toMatchObject({
      added: ['synthetic-c'],
      removed: ['synthetic-a'],
      kept: ['synthetic-b'],
    });
    expect(registry.getNames().sort()).toEqual(['synthetic-b', 'synthetic-c']);

    rmSync(path);
    const gone = service.reload();
    expect(gone.added).toEqual([]);
    expect(gone.kept).toEqual([]);
    expect(gone.removed.sort()).toEqual(['synthetic-b', 'synthetic-c']);
    expect(registry.getNames()).toEqual([]);
  });

  test('a provider the service does not own is never removed', () => {
    const path = join(dir, 'p.yaml');
    const registry = new ProviderRegistry();
    registry.register(native('synthetic-native'));
    const service = new FromFileReloadService(config(path), registry);

    write(path, ['synthetic-a']);
    expect(service.reload()).toMatchObject({ added: ['synthetic-a'], removed: [] });
    write(path, []);
    expect(service.reload()).toMatchObject({ added: [], removed: ['synthetic-a'], kept: [] });
    expect(registry.getNames()).toEqual(['synthetic-native']);
  });

  test('setOwned copies its input', () => {
    const path = join(dir, 'p.yaml');
    write(path, ['synthetic-a']);
    const registry = new ProviderRegistry();
    const { ownedAfter } = reconcileFromFileProviders(path, registry, []);
    const service = new FromFileReloadService(config(path), registry);
    const names = [...ownedAfter];
    service.setOwned(names);
    names.push('synthetic-late');

    write(path, []);
    expect(service.reload().removed).toEqual(['synthetic-a']);
  });

  test('a file that fails to parse throws and leaves registry and ownership unchanged', () => {
    const path = join(dir, 'p.yaml');
    const registry = new ProviderRegistry();
    const service = new FromFileReloadService(config(path), registry);
    write(path, ['synthetic-a']);
    service.reload();

    writeFileSync(path, 'providers: [\n');
    expect(() => service.reload()).toThrow();
    expect(registry.getNames()).toEqual(['synthetic-a']);

    write(path, []);
    expect(service.reload()).toMatchObject({ removed: ['synthetic-a'] });
    expect(registry.getNames()).toEqual([]);
  });
});
