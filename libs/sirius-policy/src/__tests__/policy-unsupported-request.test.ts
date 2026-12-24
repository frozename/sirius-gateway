import { describe, expect, it, mock } from 'bun:test';
import { UnsupportedRequestError } from '@sirius/core';
import { PolicyService } from '../policy.service';

/**
 * #87: an UnsupportedRequestError is the caller's fault, raised before any
 * upstream call. Retrying cannot change the answer, and counting it against
 * the provider would let bad requests open the circuit for everyone else.
 */

const config = {
  get: (key: string, fallback?: unknown) => {
    if (key === 'SIRIUS_RETRY_MAX_ATTEMPTS') return 2;
    if (key === 'SIRIUS_RETRY_BASE_DELAY_MS') return 1;
    if (key === 'SIRIUS_TIMEOUT_MS') return 100;
    if (key === 'SIRIUS_CIRCUIT_BREAKER_THRESHOLD') return 2;
    if (key === 'SIRIUS_CIRCUIT_BREAKER_RESET_MS') return 60_000;
    return fallback;
  },
};

const refusal = () => new UnsupportedRequestError('refused', 'unsupported_image_url');

describe('PolicyService and UnsupportedRequestError (#87)', () => {
  it('executeWithPolicy rethrows it on the first attempt without retrying', async () => {
    const policy = new PolicyService(config as never);
    const operation = mock(async () => {
      throw refusal();
    });

    await expect(policy.executeWithPolicy('ollama', operation)).rejects.toBeInstanceOf(
      UnsupportedRequestError,
    );
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('executeWithPolicy does not count it toward the circuit breaker', async () => {
    const policy = new PolicyService(config as never);
    for (let i = 0; i < 5; i++) {
      await policy.executeWithPolicy('ollama', async () => {
        throw refusal();
      }).catch(() => {});
    }

    expect(policy.getCircuitBreakerState('ollama')).toMatchObject({ isOpen: false, failures: 0 });
    await expect(policy.executeWithPolicy('ollama', async () => 'ok')).resolves.toBe('ok');
  });

  it('executeStreamWithPolicy rethrows it on the first attempt without retrying', async () => {
    const policy = new PolicyService(config as never);
    let attempts = 0;
    const operation = (_signal: AbortSignal): AsyncIterable<string> => ({
      async *[Symbol.asyncIterator]() {
        attempts++;
        throw refusal();
      },
    });

    const drain = async () => {
      for await (const _ of policy.executeStreamWithPolicy('ollama', operation)) {
        // no events expected
      }
    };

    await expect(drain()).rejects.toBeInstanceOf(UnsupportedRequestError);
    expect(attempts).toBe(1);
    expect(policy.getCircuitBreakerState('ollama')).toMatchObject({ isOpen: false, failures: 0 });
  });

  it('still retries and counts an ordinary error', async () => {
    const policy = new PolicyService(config as never);
    const operation = mock(async () => {
      throw new Error('upstream 500');
    });

    await expect(policy.executeWithPolicy('ollama', operation)).rejects.toThrow('upstream 500');
    expect(operation).toHaveBeenCalledTimes(3);
    expect(policy.getCircuitBreakerState('ollama').failures).toBe(3);
  });
});
