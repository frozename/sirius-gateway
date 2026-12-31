import { describe, it, expect, beforeEach } from 'bun:test';
import type { ModelCapabilityMatrix } from '../../../sirius-core/src/index.js';
import type { ProviderRegistry } from '../../../sirius-core/src/index.js';
import { ModelRegistryService } from '../../../sirius-model-registry/src/index.js';
import { LatencyTracker } from '../../../sirius-observability/src/index.js';
import { RoutingService } from '../routing.service.js';
import type { RoutingContext, RoutingStrategy } from '../strategies/routing-strategy.interface.js';
import type { PinnedStrategy } from '../strategies/pinned.strategy.js';
import type { FastestStrategy } from '../strategies/fastest.strategy.js';
import type { CheapestStrategy } from '../strategies/cheapest.strategy.js';
import type { BalancedStrategy } from '../strategies/balanced.strategy.js';
import type { LocalFirstStrategy } from '../strategies/local-first.strategy.js';
import type { PrivacyFirstStrategy } from '../strategies/privacy-first.strategy.js';

/**
 * Pins the decisions RoutingService builds around its strategies: the
 * exact capability list derived from a request, which registry entries
 * become candidates, every noRoute reason string and shape, and the
 * pinned fallback for an unknown strategy name. The real model registry
 * and latency tracker are used with inline fixtures under provider names
 * that the default catalog does not use; strategies are recording stubs
 * that pick the first candidate and chain the rest.
 */

interface RecordingStrategy extends RoutingStrategy {
  selectCalls: RoutingContext[];
  chainCalls: RoutingContext[];
  pick: boolean;
}

function recordingStrategy(name: string): RecordingStrategy {
  const strategy: RecordingStrategy = {
    name,
    selectCalls: [],
    chainCalls: [],
    pick: true,
    select(context) {
      strategy.selectCalls.push(context);
      return strategy.pick ? (context.candidates[0] ?? null) : null;
    },
    buildFallbackChain(context) {
      strategy.chainCalls.push(context);
      return context.candidates.slice(1);
    },
  };
  return strategy;
}

function model(
  provider: string,
  modelId: string,
  capabilities: Partial<ModelCapabilityMatrix['capabilities']>,
  aliases: string[] = [],
): ModelCapabilityMatrix {
  return {
    modelId,
    provider,
    aliases,
    capabilities: capabilities as ModelCapabilityMatrix['capabilities'],
    contextWindow: 8192,
    maxOutputTokens: 4096,
  };
}

const ALL_CAPS = { chat: true, streaming: true, tools: true, embeddings: true, vision: false, jsonMode: false };

describe('RoutingService decisions', () => {
  let registry: ModelRegistryService;
  let latency: LatencyTracker;
  let configured: Set<string>;
  let strategies: Record<string, RecordingStrategy>;
  let service: RoutingService;

  beforeEach(() => {
    registry = new ModelRegistryService();
    latency = new LatencyTracker();
    configured = new Set(['p-a', 'p-b']);
    const providers = { get: (name: string) => (configured.has(name) ? {} : undefined) };
    strategies = Object.fromEntries(
      ['pinned', 'fastest', 'cheapest', 'balanced', 'local-first', 'privacy-first'].map((n) => [n, recordingStrategy(n)]),
    );
    service = new RoutingService(
      registry,
      providers as unknown as ProviderRegistry,
      latency,
      strategies['pinned'] as unknown as PinnedStrategy,
      strategies['fastest'] as unknown as FastestStrategy,
      strategies['cheapest'] as unknown as CheapestStrategy,
      strategies['balanced'] as unknown as BalancedStrategy,
      strategies['local-first'] as unknown as LocalFirstStrategy,
      strategies['privacy-first'] as unknown as PrivacyFirstStrategy,
    );
  });

  function routedCaps(request: Parameters<RoutingService['route']>[0]): string[] {
    registry.addModel(model('p-a', 'm', ALL_CAPS));
    service.route(request);
    return strategies['pinned']!.selectCalls[0]!.requiredCapabilities;
  }

  describe('capability derivation', () => {
    it('requires only chat for a plain request', () => {
      expect(routedCaps({ model: 'm', stream: false })).toEqual(['chat']);
    });

    it('requires chat, streaming and tools in that order for a streamed tool request', () => {
      expect(routedCaps({ model: 'm', stream: true, tools: [{ type: 'function' }] })).toEqual(['chat', 'streaming', 'tools']);
    });

    it('does not require tools for an empty tools array', () => {
      expect(routedCaps({ model: 'm', stream: false, tools: [] })).toEqual(['chat']);
    });

    it('replaces chat with embeddings and still adds streaming', () => {
      expect(routedCaps({ model: 'm', stream: true, embeddings: true })).toEqual(['embeddings', 'streaming']);
    });
  });

  describe('candidates', () => {
    it('keeps only entries for the resolved id whose provider is configured and that declare every capability', () => {
      registry.addModel(model('p-a', 'm', { chat: true }));
      registry.addModel(model('p-b', 'm', { chat: true, streaming: true }));
      registry.addModel(model('p-c', 'm', { chat: true, streaming: true }));
      registry.addModel(model('p-a', 'other', { chat: true, streaming: true }));

      const decision = service.route({ model: 'm', stream: true });

      const context = strategies['pinned']!.selectCalls[0]!;
      expect(context.requestedModel).toBe('m');
      expect(context.candidates.map((c) => `${c.model.provider}/${c.model.modelId}`)).toEqual(['p-b/m']);
      expect(decision.selectedProvider).toBe('p-b');
    });

    it('builds a healthy record with latency 0 when the tracker has no data, else the average', () => {
      registry.addModel(model('p-a', 'm', { chat: true }));
      registry.addModel(model('p-b', 'm', { chat: true }));
      latency.record('p-b', 100);
      latency.record('p-b', 300);

      service.route({ model: 'm', stream: false });

      const [a, b] = strategies['pinned']!.selectCalls[0]!.candidates;
      expect(a!.health).toMatchObject({ provider: 'p-a', status: 'healthy', latencyMs: 0 });
      expect(b!.health).toMatchObject({ provider: 'p-b', status: 'healthy', latencyMs: 200 });
      expect(a!.health.lastChecked).toBeInstanceOf(Date);
    });
  });

  describe('selected decision', () => {
    it('passes the resolved id and reports the strategy, its fallback chain as provider/model and attempt 1', () => {
      registry.addModel(model('p-a', 'm', { chat: true }, ['m-alias']));
      registry.addModel(model('p-b', 'm', { chat: true }));

      const decision = service.route({ model: 'm-alias', stream: false }, 'fastest');

      expect(decision).toEqual({
        selectedProvider: 'p-a',
        selectedModel: 'm',
        strategy: 'fastest',
        reason: 'Selected by fastest strategy',
        fallbackChain: ['p-b/m'],
        attemptNumber: 1,
      });
      const fastest = strategies['fastest']!;
      expect(fastest.selectCalls).toHaveLength(1);
      expect(fastest.selectCalls[0]!.requestedModel).toBe('m');
      expect(fastest.chainCalls).toEqual([fastest.selectCalls[0]!]);
      expect(strategies['pinned']!.selectCalls).toHaveLength(0);
    });

    it('runs pinned and reports it for an unknown strategy name', () => {
      registry.addModel(model('p-a', 'm', { chat: true }));

      const decision = service.route({ model: 'm', stream: false }, 'no-such-strategy');

      expect(decision.strategy).toBe('pinned');
      expect(decision.reason).toBe('Selected by pinned strategy');
      expect(strategies['pinned']!.selectCalls).toHaveLength(1);
    });
  });

  describe('noRoute reasons', () => {
    const empty = { selectedProvider: '', fallbackChain: [], attemptNumber: 0 };

    it('names the requested model when it is unknown, under the requested strategy name', () => {
      expect(service.route({ model: 'ghost', stream: false }, 'no-such-strategy')).toEqual({
        ...empty,
        selectedModel: 'ghost',
        strategy: 'no-such-strategy',
        reason: "The model 'ghost' does not exist or you do not have access to it.",
      });
    });

    it('names the resolved id and its providers when none is configured', () => {
      registry.addModel(model('p-x', 'm', { chat: true }, ['m-alias']));
      registry.addModel(model('p-y', 'm', { chat: true }));

      expect(service.route({ model: 'm-alias', stream: false })).toEqual({
        ...empty,
        selectedModel: 'm',
        strategy: 'pinned',
        reason: "The model 'm' requires provider(s) 'p-x, p-y' which are not configured or are unhealthy.",
      });
      expect(strategies['pinned']!.selectCalls).toHaveLength(0);
    });

    it('lists the providers even when they are configured but lack a capability', () => {
      registry.addModel(model('p-a', 'm', { chat: true }));

      expect(service.route({ model: 'm', stream: true }).reason).toBe(
        "The model 'm' requires provider(s) 'p-a' which are not configured or are unhealthy.",
      );
    });

    it('falls back to the generic candidates reason when the registry lists no provider', () => {
      registry.addModel(model('p-x', 'm', { chat: true }));
      registry.getProvidersForModel = () => [];

      expect(service.route({ model: 'm', stream: false }, 'cheapest')).toEqual({
        ...empty,
        selectedModel: 'm',
        strategy: 'cheapest',
        reason: 'No eligible candidates for model=m',
      });
    });

    it('uses the default reason when the strategy selects nothing', () => {
      registry.addModel(model('p-a', 'm', { chat: true }, ['m-alias']));
      strategies['balanced']!.pick = false;

      expect(service.route({ model: 'm-alias', stream: false }, 'balanced')).toEqual({
        ...empty,
        selectedModel: 'm',
        strategy: 'balanced',
        reason: 'No eligible provider found',
      });
    });
  });
});
