import { afterEach, expect, test } from 'bun:test';
import type { AiProvider, ModelInfo, RoutingDecision } from '@sirius/core';
import { GatewayService } from '../gateway.service';
import { saveOnlyModelEnv, setOnlyModel } from '../../../../libs/provider-openai/src/__tests__/only-model-env';

const restoreEnv = saveOnlyModelEnv();
afterEach(restoreEnv);
const setOnly = (model?: string, provider?: string, ownedBy?: string) => setOnlyModel({ model, provider, ownedBy });

const provider = (name: string, models: ModelInfo[]) =>
  ({ name, listModels: async () => models }) as unknown as AiProvider;
const gateway = (providers: AiProvider[]) => {
  const registry = { get: (n: string) => providers.find((p) => p.name === n), getAll: () => providers };
  return new GatewayService(registry as never, {} as never, {} as never, {} as never, {} as never, {} as never);
};
const chain = (g: GatewayService, decision: Partial<RoutingDecision>) =>
  (g as unknown as { buildProviderChain(d: RoutingDecision): { provider: AiProvider; modelId: string }[] })
    .buildProviderChain({ fallbackChain: [], ...decision } as RoutingDecision);

const openai = provider('openai', [
  { id: 'only-model', provider: 'openai', ownedBy: 'example-owner' },
  { id: 'other', provider: 'openai', ownedBy: 'example-owner' },
]);
const hosted = provider('hosted', [{ id: 'only-model', provider: 'hosted', ownedBy: 'someone-else' }]);

test('the only model is listed only from its provider', async () => {
  setOnly('only-model');
  expect((await gateway([openai, hosted]).listModels()).map((m) => `${m.provider}/${m.id}`)).toEqual(['openai/only-model']);
  setOnly('only-model', 'hosted');
  expect((await gateway([openai, hosted]).listModels()).map((m) => `${m.provider}/${m.id}`)).toEqual(['hosted/only-model']);
  setOnly('only-model', 'absent');
  expect(await gateway([openai, hosted]).listModels()).toEqual([]);
});

test('with SIRIUS_ONLY_OWNED_BY a model with another owner is not listed', async () => {
  setOnly('only-model', 'hosted', 'example-owner');
  expect(await gateway([openai, hosted]).listModels()).toEqual([]);
  setOnly('only-model', 'openai', 'example-owner');
  expect((await gateway([openai, hosted]).listModels()).map((m) => m.id)).toEqual(['only-model']);
});

test('without an only model every provider is listed', async () => {
  setOnly();
  expect((await gateway([openai, hosted]).listModels())).toHaveLength(3);
});

test('the only model refuses other routes and skips fallbacks', () => {
  setOnly('only-model', 'hosted');
  const g = gateway([openai, hosted]);
  expect(() => chain(g, { selectedProvider: 'openai', selectedModel: 'only-model' })).toThrow('Model is not the only model this gateway serves');
  expect(() => chain(g, { selectedProvider: 'hosted', selectedModel: 'other' })).toThrow('Model is not the only model this gateway serves');
  const routed = chain(g, { selectedProvider: 'hosted', selectedModel: 'only-model', fallbackChain: ['openai/only-model'] });
  expect(routed.map((c) => c.provider.name)).toEqual(['hosted']);
  setOnly();
  const open = chain(g, { selectedProvider: 'hosted', selectedModel: 'only-model', fallbackChain: ['openai/only-model'] });
  expect(open.map((c) => c.provider.name)).toEqual(['hosted', 'openai']);
});
