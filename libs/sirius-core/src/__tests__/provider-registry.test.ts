import { describe, expect, it } from 'bun:test';
import { ProviderRegistry } from '@sirius/core';
import type { AiProvider } from '@sirius/core';

/**
 * Pins ProviderRegistry, the name-keyed map every provider module registers
 * into and the from-file reload unregisters from. A provider is keyed by its
 * own name; registering a name again replaces the instance in place, keeping
 * its listing position; unregister reports whether anything was removed; and
 * the listings are copies in registration order. The providers are inert
 * stubs, so nothing here calls an upstream.
 */

function provider(name: string): AiProvider {
  const unused = () => {
    throw new Error('not called by the registry');
  };
  return {
    name,
    createResponse: unused,
    streamResponse: unused,
    createEmbeddings: unused,
    listModels: unused,
    healthCheck: unused,
  };
}

describe('ProviderRegistry', () => {
  it('starts empty', () => {
    const registry = new ProviderRegistry();

    expect(registry.getAll()).toEqual([]);
    expect(registry.getNames()).toEqual([]);
    expect(registry.get('openai')).toBeUndefined();
  });

  it('keys a provider by its own name and returns the same instance', () => {
    const registry = new ProviderRegistry();
    const openai = provider('openai');

    registry.register(openai);

    expect(registry.get('openai')).toBe(openai);
    expect(registry.get('OpenAI')).toBeUndefined();
  });

  it('lists providers and names in registration order', () => {
    const registry = new ProviderRegistry();
    const [b, a, c] = [provider('b'), provider('a'), provider('c')];

    registry.register(b);
    registry.register(a);
    registry.register(c);

    expect(registry.getNames()).toEqual(['b', 'a', 'c']);
    expect(registry.getAll()).toEqual([b, a, c]);
  });

  it('replaces a provider registered again under the same name, keeping its position', () => {
    const registry = new ProviderRegistry();
    const first = provider('openai');
    const second = provider('openai');
    registry.register(first);
    registry.register(provider('anthropic'));

    registry.register(second);

    expect(registry.get('openai')).toBe(second);
    expect(registry.getNames()).toEqual(['openai', 'anthropic']);
    expect(registry.getAll()[0]).toBe(second);
    expect(registry.getAll()).toHaveLength(2);
  });

  it('reports true when it removes a provider and false when the name is absent', () => {
    const registry = new ProviderRegistry();
    registry.register(provider('openai'));
    registry.register(provider('ollama'));

    expect(registry.unregister('openai')).toBe(true);
    expect(registry.unregister('openai')).toBe(false);
    expect(registry.unregister('never-registered')).toBe(false);
    expect(registry.get('openai')).toBeUndefined();
    expect(registry.getNames()).toEqual(['ollama']);
  });

  it('appends a provider registered again after removal', () => {
    const registry = new ProviderRegistry();
    registry.register(provider('openai'));
    registry.register(provider('ollama'));
    registry.unregister('openai');

    registry.register(provider('openai'));

    expect(registry.getNames()).toEqual(['ollama', 'openai']);
  });

  it('returns listing copies that do not change the registry', () => {
    const registry = new ProviderRegistry();
    const openai = provider('openai');
    registry.register(openai);

    registry.getAll().pop();
    registry.getNames().push('injected');

    expect(registry.getAll()).toEqual([openai]);
    expect(registry.getNames()).toEqual(['openai']);
    expect(registry.get('injected')).toBeUndefined();
  });
});
