import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { HttpException } from '@nestjs/common';
import type { AiProvider, UnifiedAiRequest, UnifiedStreamEvent } from '@sirius/core';
import { UnsupportedRequestError } from '@sirius/core';
import { PolicyService } from '@sirius/policy';
import { GatewayService } from '../gateway.service';
import {
  makeStreamEvent,
  makeUnifiedRequest,
  makeUnifiedResponse,
} from '../../../../libs/sirius-core/src/__tests__/fixtures';

/**
 * Pins the GatewayService fallback chain: how the chain is built from a
 * routing decision, what the caller sees when every provider fails, and
 * how a circuit-open refusal from a real PolicyService is surfaced. No
 * retries are configured, the clock is fixed, and no timer ever fires.
 */

const T0 = new Date('2026-01-01T00:00:00.000Z');
const RESET_MS = 60_000;
const P1_THEN_P2 = { selectedProvider: 'p1', selectedModel: 'm1', fallbackChain: ['p2/m2'] };
const ONLY_P1 = { selectedProvider: 'p1', selectedModel: 'm1' };

type Behaviour = 'ok' | Error | string;

function provider(name: string, behaviour: () => Behaviour) {
  const seen: { models: string[] } = { models: [] };
  const p = {
    name,
    createResponse: async (req: UnifiedAiRequest) => {
      seen.models.push(req.model);
      const b = behaviour();
      if (b !== 'ok') throw b;
      return makeUnifiedResponse({ provider: name, model: req.model, latencyMs: 11 } as never);
    },
    async *streamResponse(req: UnifiedAiRequest): AsyncIterable<UnifiedStreamEvent> {
      seen.models.push(req.model);
      const b = behaviour();
      if (b !== 'ok') throw b;
      yield makeStreamEvent({ type: 'content_delta', delta: `from ${name}` });
    },
  };
  return { provider: p as unknown as AiProvider, seen };
}

function policyWithThreshold(threshold: number): PolicyService {
  return new PolicyService({
    get: (key: string) =>
      ({
        SIRIUS_RETRY_MAX_ATTEMPTS: 0,
        SIRIUS_CIRCUIT_BREAKER_THRESHOLD: threshold,
        SIRIUS_CIRCUIT_BREAKER_RESET_MS: RESET_MS,
      })[key],
  } as never);
}

/** Runs the operation once with no wrapping, so raw throws reach the gateway. */
const passthroughPolicy = {
  executeWithPolicy: (_name: string, op: (ctx: unknown) => Promise<unknown>) => op({}),
} as unknown as PolicyService;

function gateway(
  providers: AiProvider[],
  decision: Record<string, unknown>,
  policy: PolicyService = policyWithThreshold(1),
) {
  const recorded: [string, number][] = [];
  const service = new GatewayService(
    { get: (n: string) => providers.find((p) => p.name === n) } as never,
    {
      route: () => ({ strategy: 's', fallbackChain: [], ...decision }),
    } as never,
    policy,
    { get: (_k: string, d: unknown) => d } as never,
    { observe: (s: unknown) => s } as never,
    { record: (n: string, ms: number) => recorded.push([n, ms]) } as never,
  );
  return { service, policy, recorded };
}

async function collect(stream: AsyncIterable<UnifiedStreamEvent>) {
  const events: UnifiedStreamEvent[] = [];
  for await (const e of stream) events.push(e);
  return events;
}

beforeEach(() => setSystemTime(T0));
afterEach(() => setSystemTime());

describe('GatewayService fallback chain', () => {
  it('sends each fallback its own model id and reports it in the meta', async () => {
    const p1 = provider('p1', () => new Error('p1 down'));
    const p2 = provider('p2', () => 'ok');
    const { service, recorded } = gateway([p1.provider, p2.provider], P1_THEN_P2);
    const res = await service.createResponse(makeUnifiedRequest({ model: 'alias' }));
    expect(p1.seen.models).toEqual(['m1']);
    expect(p2.seen.models).toEqual(['m2']);
    expect(res._gatewayMeta).toEqual({
      provider: 'p2',
      model: 'm2',
      strategy: 's',
      tokensUsed: 15,
      providerLatencyMs: 11,
      fallbackUsed: true,
    });
    expect(recorded).toEqual([['p2', 11]]);
  });

  it('reports fallbackUsed when the routed primary is not registered', async () => {
    const p2 = provider('p2', () => 'ok');
    const { service, recorded } = gateway([p2.provider], {
      selectedProvider: 'ghost',
      selectedModel: 'm1',
      fallbackChain: ['p2/m2'],
    });
    const res = await service.createResponse(makeUnifiedRequest({ model: 'alias' }));
    expect(p2.seen.models).toEqual(['m2']);
    expect(res._gatewayMeta).toEqual({
      provider: 'p2',
      model: 'm2',
      strategy: 's',
      tokensUsed: 15,
      providerLatencyMs: 11,
      fallbackUsed: true,
    });
    expect(recorded).toEqual([['p2', 11]]);
  });

  it('reports fallbackUsed false when the registered primary serves', async () => {
    const p1 = provider('p1', () => 'ok');
    const p2 = provider('p2', () => 'ok');
    const { service } = gateway([p1.provider, p2.provider], P1_THEN_P2);
    const res = await service.createResponse(makeUnifiedRequest());
    expect(res._gatewayMeta.provider).toBe('p1');
    expect(res._gatewayMeta.fallbackUsed).toBe(false);
    expect(p2.seen.models).toEqual([]);
  });

  it('streams from the first fallback when the routed primary is not registered', async () => {
    const p2 = provider('p2', () => 'ok');
    const { service } = gateway([p2.provider], {
      selectedProvider: 'ghost',
      selectedModel: 'm1',
      fallbackChain: ['p2/m2'],
    });
    expect(await collect(service.streamResponse(makeUnifiedRequest()))).toEqual([
      { type: 'content_delta', delta: 'from p2' },
    ]);
    expect(p2.seen.models).toEqual(['m2']);
  });

  it('skips fallback entries for the primary, unknown providers and malformed ids', async () => {
    const p1 = provider('p1', () => new Error('p1 down'));
    const p2 = provider('p2', () => new Error('p2 down'));
    const { service } = gateway(
      [p1.provider, p2.provider],
      {
        selectedProvider: 'p1',
        selectedModel: 'm1',
        fallbackChain: ['p1/m9', 'ghost/m1', 'p2', '/m3', 'p2/', 'p2/m4'],
      },
      policyWithThreshold(100),
    );
    await expect(service.createResponse(makeUnifiedRequest())).rejects.toThrow(
      'All providers failed. Last error: p2 down',
    );
    expect(p1.seen.models).toEqual(['m1']);
    expect(p2.seen.models).toEqual(['m4']);
  });

  it('keeps every segment of a fallback model id that itself contains a slash', async () => {
    const p1 = provider('p1', () => new Error('p1 down'));
    const p2 = provider('p2', () => 'ok');
    const { service } = gateway([p1.provider, p2.provider], {
      selectedProvider: 'p1',
      selectedModel: 'm1',
      fallbackChain: ['p2/org/model-7b'],
    });
    const res = await service.createResponse(makeUnifiedRequest());
    expect(p2.seen.models).toEqual(['org/model-7b']);
    expect(res._gatewayMeta?.model).toBe('org/model-7b');
  });

  it('surfaces the routing reason when no provider was selected', async () => {
    const p1 = provider('p1', () => 'ok');
    const { service } = gateway([p1.provider], {
      selectedProvider: '',
      reason: 'no route for x',
    });
    await expect(service.createResponse(makeUnifiedRequest())).rejects.toThrow('no route for x');
    // Streaming callers get the same single error event an empty chain
    // yields, not a throw, so the SSE layer frames both the same way.
    expect(await collect(service.streamResponse(makeUnifiedRequest()))).toEqual([
      { type: 'error', error: 'no route for x' },
    ]);
    expect(p1.seen.models).toEqual([]);
  });

  it('names the requested model when the chain is empty', async () => {
    const { service } = gateway([], {
      selectedProvider: 'gone',
      selectedModel: 'm1',
    });
    await expect(service.createResponse(makeUnifiedRequest({ model: 'alias' }))).rejects.toThrow(
      'All providers failed for model "alias"',
    );
    expect(await collect(service.streamResponse(makeUnifiedRequest({ model: 'alias' })))).toEqual([
      { type: 'error', error: 'All providers failed for model "alias"' },
    ]);
  });

  it('wraps a thrown non-Error in the final message', async () => {
    const p1 = provider('p1', () => 'raw failure');
    const { service } = gateway([p1.provider], ONLY_P1, passthroughPolicy);
    await expect(service.createResponse(makeUnifiedRequest())).rejects.toThrow(
      'All providers failed. Last error: raw failure',
    );
  });

  it('surfaces an unsupported-request refusal only when the last provider gave it', async () => {
    const refusal = new UnsupportedRequestError('no images', 'image_unsupported', 422);
    const p1 = provider('p1', () => refusal);
    const p2 = provider('p2', () => new Error('p2 down'));
    const last = gateway([p1.provider, p2.provider], P1_THEN_P2);
    const err = await last.service.createResponse(makeUnifiedRequest()).catch((e) => e);
    expect(err).not.toBeInstanceOf(HttpException);
    expect(err.message).toBe('All providers failed. Last error: p2 down');

    const first = gateway([p2.provider, p1.provider], {
      selectedProvider: 'p2',
      selectedModel: 'm1',
      fallbackChain: ['p1/m1'],
    });
    const http = await first.service.createResponse(makeUnifiedRequest()).catch((e) => e);
    expect(http).toBeInstanceOf(HttpException);
    expect(http.getStatus()).toBe(422);
    expect(http.getResponse()).toEqual({
      error: {
        message: 'no images',
        type: 'invalid_request_error',
        param: null,
        code: 'image_unsupported',
      },
    });
  });
});

describe('GatewayService with an open circuit breaker', () => {
  it('falls back without calling a provider whose breaker is open', async () => {
    const p1 = provider('p1', () => new Error('p1 down'));
    const p2 = provider('p2', () => 'ok');
    const { service, policy } = gateway([p1.provider, p2.provider], P1_THEN_P2);
    await service.createResponse(makeUnifiedRequest());
    expect(policy.getCircuitBreakerState('p1').isOpen).toBe(true);

    const res = await service.createResponse(makeUnifiedRequest());
    expect(p1.seen.models).toEqual(['m1']);
    expect(res._gatewayMeta.provider).toBe('p2');
    expect(res._gatewayMeta.fallbackUsed).toBe(true);
  });

  it('reports the refusal as a plain provider failure when every breaker is open', async () => {
    const p1 = provider('p1', () => new Error('p1 down'));
    const p2 = provider('p2', () => new Error('p2 down'));
    const { service } = gateway([p1.provider, p2.provider], P1_THEN_P2);
    await service.createResponse(makeUnifiedRequest()).catch(() => {});
    setSystemTime(new Date(T0.getTime() + 250));

    const err = await service.createResponse(makeUnifiedRequest()).catch((e) => e);
    expect(err).not.toBeInstanceOf(HttpException);
    expect(err.message).toBe(
      `All providers failed. Last error: Circuit breaker is open for provider "p2". Retry after ${RESET_MS - 250}ms.`,
    );
    expect(p1.seen.models).toEqual(['m1']);
    expect(p2.seen.models).toEqual(['m2']);
  });

  it('streams from the fallback when the primary breaker is open', async () => {
    const p1 = provider('p1', () => new Error('p1 down'));
    const p2 = provider('p2', () => 'ok');
    const { service } = gateway([p1.provider, p2.provider], P1_THEN_P2);
    await collect(service.streamResponse(makeUnifiedRequest()));
    const events = await collect(service.streamResponse(makeUnifiedRequest()));
    expect(events).toEqual([{ type: 'content_delta', delta: 'from p2' }]);
    expect(p1.seen.models).toEqual(['m1']);
  });

  it('yields one error event naming the refusal when every stream breaker is open', async () => {
    const p1 = provider('p1', () => new Error('p1 down'));
    const { service } = gateway([p1.provider], ONLY_P1);
    expect(await collect(service.streamResponse(makeUnifiedRequest()))).toEqual([
      { type: 'error', error: 'All providers failed. Last error: p1 down' },
    ]);
    expect(await collect(service.streamResponse(makeUnifiedRequest()))).toEqual([
      {
        type: 'error',
        error: `All providers failed. Last error: Circuit breaker is open for provider "p1". Retry after ${RESET_MS}ms.`,
      },
    ]);
    expect(p1.seen.models).toEqual(['m1']);
  });
});
