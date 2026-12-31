import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import type { ProviderExecutionContext } from '@nova/contracts';
import { PolicyService } from '../policy.service';

/**
 * Pins the retry, backoff and circuit-breaker contract of PolicyService.
 * Timers are replaced by a recorder: a backoff wait resolves on the next
 * microtask and a timeout timer never fires. The clock is fixed with
 * setSystemTime, so nothing here depends on real time.
 */

const TIMEOUT_MS = 424_242;
const T0 = new Date('2026-01-01T00:00:00.000Z');

type Timer = { id: number; ms: number };
let backoffs: number[];
let timeouts: Timer[];
let cleared: unknown[];
let nextId: number;
let restore: (() => void)[];

beforeEach(() => {
  backoffs = [];
  timeouts = [];
  cleared = [];
  nextId = 1;
  const set = spyOn(globalThis, 'setTimeout').mockImplementation(((
    fn: () => void,
    ms?: number,
  ) => {
    const id = nextId++;
    if (ms === TIMEOUT_MS || ms === 60_000) timeouts.push({ id, ms });
    else {
      backoffs.push(ms ?? 0);
      queueMicrotask(fn);
    }
    return id;
  }) as never);
  const clear = spyOn(globalThis, 'clearTimeout').mockImplementation(((id: unknown) => {
    cleared.push(id);
  }) as never);
  restore = [() => set.mockRestore(), () => clear.mockRestore()];
  setSystemTime(T0);
});

afterEach(() => {
  for (const r of restore) r();
  setSystemTime();
});

function policy(overrides: Record<string, unknown> = {}): PolicyService {
  const values: Record<string, unknown> = {
    SIRIUS_RETRY_MAX_ATTEMPTS: 2,
    SIRIUS_RETRY_BASE_DELAY_MS: 7,
    SIRIUS_TIMEOUT_MS: TIMEOUT_MS,
    SIRIUS_CIRCUIT_BREAKER_THRESHOLD: 3,
    SIRIUS_CIRCUIT_BREAKER_RESET_MS: 1000,
    ...overrides,
  };
  return new PolicyService({ get: (key: string) => values[key] } as never);
}

const fail = (message = 'upstream 500') => async () => {
  throw new Error(message);
};

async function drain<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

function failingStream(log: number[], message = 'stream down') {
  return (_signal: AbortSignal): AsyncIterable<string> => ({
    async *[Symbol.asyncIterator]() {
      log.push(log.length + 1);
      throw new Error(message + ' ' + log.length);
    },
  });
}

describe('PolicyService configuration', () => {
  it('reads each setting from its SIRIUS_ key with the documented default', () => {
    const calls: [string, unknown][] = [];
    new PolicyService({
      get: (key: string, fallback?: unknown) => {
        calls.push([key, fallback]);
        return fallback;
      },
    } as never);
    expect(calls).toEqual([
      ['SIRIUS_RETRY_MAX_ATTEMPTS', 2],
      ['SIRIUS_RETRY_BASE_DELAY_MS', 500],
      ['SIRIUS_TIMEOUT_MS', 60_000],
      ['SIRIUS_CIRCUIT_BREAKER_THRESHOLD', 5],
      ['SIRIUS_CIRCUIT_BREAKER_RESET_MS', 30_000],
    ]);
  });

  it('by default tries three times, waits 500 then 1000 ms and arms a 60 s timeout', async () => {
    const service = new PolicyService({
      get: (_key: string, fallback?: unknown) => fallback,
    } as never);
    let attempts = 0;
    await expect(
      service.executeWithPolicy('p', async () => {
        attempts++;
        throw new Error('down');
      }),
    ).rejects.toThrow('down');
    expect(attempts).toBe(3);
    expect(backoffs).toEqual([500, 1000]);
    expect(timeouts.map((t) => t.ms)).toEqual([60_000, 60_000, 60_000]);
  });
});

describe('PolicyService retry backoff', () => {
  it('doubles the base delay for each retry and does not wait after the last attempt', async () => {
    const service = policy({ SIRIUS_RETRY_MAX_ATTEMPTS: 3 });
    let attempts = 0;
    await expect(
      service.executeWithPolicy('p', async () => {
        attempts++;
        throw new Error('down');
      }),
    ).rejects.toThrow('down');
    expect(attempts).toBe(4);
    expect(backoffs).toEqual([7, 14, 28]);
  });

  it('makes a single attempt and never waits when retries are set to 0', async () => {
    const service = policy({ SIRIUS_RETRY_MAX_ATTEMPTS: 0 });
    let attempts = 0;
    await expect(
      service.executeWithPolicy('p', async () => {
        attempts++;
        throw new Error('down');
      }),
    ).rejects.toThrow('down');
    expect(attempts).toBe(1);
    expect(backoffs).toEqual([]);
  });

  it('rejects with the error of the last attempt', async () => {
    let attempts = 0;
    await expect(
      policy().executeWithPolicy('p', async () => {
        attempts++;
        throw new Error('attempt ' + attempts);
      }),
    ).rejects.toThrow('attempt 3');
  });

  it('wraps a thrown value that is not an Error in an Error carrying its string form', async () => {
    const err = await policy({ SIRIUS_RETRY_MAX_ATTEMPTS: 0 })
      .executeWithPolicy('p', async () => {
        throw 'plain string';
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('plain string');
  });

  it('backs off a stream that fails before any event and rejects with the last error', async () => {
    const log: number[] = [];
    await expect(drain(policy().executeStreamWithPolicy('p', failingStream(log)))).rejects.toThrow(
      'stream down 3',
    );
    expect(log).toEqual([1, 2, 3]);
    expect(backoffs).toEqual([7, 14]);
  });

  it('does not arm a timeout for a stream', async () => {
    await drain(
      policy().executeStreamWithPolicy('p', () => ({
        async *[Symbol.asyncIterator]() {
          yield 'only';
        },
      })),
    );
    expect(timeouts).toEqual([]);
  });
});

describe('PolicyService attempt context', () => {
  it('gives each attempt its own id and signal, aborted once that attempt settles', async () => {
    const seen: ProviderExecutionContext[] = [];
    const abortedWhenNextStarted: boolean[] = [];
    const result = await policy().executeWithPolicy('p', async (ctx) => {
      if (seen.length > 0) abortedWhenNextStarted.push(seen[seen.length - 1]!.signal!.aborted);
      seen.push(ctx);
      if (seen.length < 3) throw new Error('retry me');
      expect(ctx.signal!.aborted).toBe(false);
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(new Set(seen.map((c) => c.attemptId)).size).toBe(3);
    expect(new Set(seen.map((c) => c.signal)).size).toBe(3);
    expect(abortedWhenNextStarted).toEqual([true, true]);
    expect(seen.every((c) => c.signal!.aborted)).toBe(true);
  });

  it('clears the timeout timer of every attempt', async () => {
    let attempts = 0;
    await policy().executeWithPolicy('p', async () => {
      attempts++;
      if (attempts < 2) throw new Error('retry me');
      return 'ok';
    });
    expect(timeouts.map((t) => t.ms)).toEqual([TIMEOUT_MS, TIMEOUT_MS]);
    expect(cleared).toEqual(timeouts.map((t) => t.id));
  });
});

describe('PolicyService circuit breaker', () => {
  const once = { SIRIUS_RETRY_MAX_ATTEMPTS: 0 };

  it('opens on exactly the threshold failure and records when it failed', async () => {
    const service = policy(once);
    await service.executeWithPolicy('p', fail()).catch(() => {});
    await service.executeWithPolicy('p', fail()).catch(() => {});
    expect(service.getCircuitBreakerState('p')).toEqual({
      isOpen: false,
      failures: 2,
      lastFailure: T0.getTime(),
    });
    setSystemTime(new Date(T0.getTime() + 5));
    await service.executeWithPolicy('p', fail()).catch(() => {});
    expect(service.getCircuitBreakerState('p')).toEqual({
      isOpen: true,
      failures: 3,
      lastFailure: T0.getTime() + 5,
    });
  });

  it('refuses without calling the operation and names the provider and wait', async () => {
    const service = policy(once);
    for (let i = 0; i < 3; i++) await service.executeWithPolicy('p', fail()).catch(() => {});
    let calls = 0;
    const op = async () => {
      calls++;
      return 'ok';
    };
    await expect(service.executeWithPolicy('p', op)).rejects.toThrow(
      'Circuit breaker is open for provider "p". Retry after 1000ms.',
    );
    setSystemTime(new Date(T0.getTime() + 400));
    await expect(service.executeWithPolicy('p', op)).rejects.toThrow('Retry after 600ms.');
    setSystemTime(new Date(T0.getTime() + 999));
    await expect(service.executeWithPolicy('p', op)).rejects.toThrow('Retry after 1ms.');
    expect(calls).toBe(0);
  });

  it('closes once the reset period has fully elapsed and counts from zero again', async () => {
    const service = policy(once);
    for (let i = 0; i < 3; i++) await service.executeWithPolicy('p', fail()).catch(() => {});
    setSystemTime(new Date(T0.getTime() + 1000));
    await service.executeWithPolicy('p', fail()).catch(() => {});
    expect(service.getCircuitBreakerState('p')).toMatchObject({ isOpen: false, failures: 1 });
  });

  it('resets the failure count on a success, so only consecutive failures open it', async () => {
    const service = policy(once);
    await service.executeWithPolicy('p', fail()).catch(() => {});
    await service.executeWithPolicy('p', fail()).catch(() => {});
    await expect(service.executeWithPolicy('p', async () => 'ok')).resolves.toBe('ok');
    expect(service.getCircuitBreakerState('p').failures).toBe(0);
    await service.executeWithPolicy('p', fail()).catch(() => {});
    await service.executeWithPolicy('p', fail()).catch(() => {});
    expect(service.getCircuitBreakerState('p')).toMatchObject({ isOpen: false, failures: 2 });
  });

  it('keeps a separate breaker for each provider', async () => {
    const service = policy(once);
    for (let i = 0; i < 3; i++) await service.executeWithPolicy('a', fail()).catch(() => {});
    expect(service.getCircuitBreakerState('a').isOpen).toBe(true);
    expect(service.getCircuitBreakerState('b')).toEqual({
      isOpen: false,
      failures: 0,
      lastFailure: 0,
    });
    await expect(service.executeWithPolicy('b', async () => 'ok')).resolves.toBe('ok');
  });

  it('returns a copy of the state', async () => {
    const service = policy(once);
    await service.executeWithPolicy('p', fail()).catch(() => {});
    const state = service.getCircuitBreakerState('p');
    state.failures = 99;
    state.isOpen = true;
    expect(service.getCircuitBreakerState('p')).toMatchObject({ isOpen: false, failures: 1 });
  });

  it('refuses a stream without starting it while open', async () => {
    const service = policy(once);
    for (let i = 0; i < 3; i++) await service.executeWithPolicy('p', fail()).catch(() => {});
    let started = 0;
    const stream = service.executeStreamWithPolicy('p', () => {
      started++;
      return {
        async *[Symbol.asyncIterator]() {
          yield 'x';
        },
      };
    });
    await expect(drain(stream)).rejects.toThrow('Circuit breaker is open for provider "p"');
    expect(started).toBe(0);
  });

  it('resets the failure count when a stream completes', async () => {
    const service = policy(once);
    await service.executeWithPolicy('p', fail()).catch(() => {});
    await service.executeWithPolicy('p', fail()).catch(() => {});
    const events = await drain(
      service.executeStreamWithPolicy('p', () => ({
        async *[Symbol.asyncIterator]() {
          yield 'a';
          yield 'b';
        },
      })),
    );
    expect(events).toEqual(['a', 'b']);
    expect(service.getCircuitBreakerState('p').failures).toBe(0);
  });

  it('counts each failed stream attempt toward the threshold', async () => {
    const service = policy();
    await drain(service.executeStreamWithPolicy('p', failingStream([]))).catch(() => {});
    expect(service.getCircuitBreakerState('p')).toMatchObject({ isOpen: true, failures: 3 });
  });
});

describe('PolicyService with a caller signal that is already aborted', () => {
  it('rejects with the abort reason, skips the operation and counts no failure', async () => {
    const caller = new AbortController();
    const reason = new Error('client left');
    caller.abort(reason);
    let calls = 0;
    const service = policy();
    const err = await service
      .executeWithPolicy(
        'p',
        async () => {
          calls++;
          return 'ok';
        },
        caller.signal,
      )
      .catch((e: unknown) => e);
    expect(err).toBe(reason);
    expect(calls).toBe(0);
    expect(service.getCircuitBreakerState('p').failures).toBe(0);
  });

  it('uses a generic Error when the abort reason is not an Error', async () => {
    const caller = new AbortController();
    caller.abort('gone');
    await expect(
      policy().executeWithPolicy('p', async () => 'ok', caller.signal),
    ).rejects.toThrow('Operation aborted');
  });

  it('rejects a stream the same way without starting it', async () => {
    const reason = new Error('client left');
    const caller = new AbortController();
    caller.abort(reason);
    let started = 0;
    const stream = policy().executeStreamWithPolicy(
      'p',
      () => {
        started++;
        return {
          async *[Symbol.asyncIterator]() {
            yield 'x';
          },
        };
      },
      caller.signal,
    );
    const err = await drain(stream).catch((e: unknown) => e);
    expect(err).toBe(reason);
    expect(started).toBe(0);

    const other = new AbortController();
    other.abort('gone');
    await expect(
      drain(
        policy().executeStreamWithPolicy(
          'p',
          () => ({ async *[Symbol.asyncIterator]() {} }),
          other.signal,
        ),
      ),
    ).rejects.toThrow('Operation aborted');
  });
});
