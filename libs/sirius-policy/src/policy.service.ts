import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import type { ProviderExecutionContext } from '@nova/contracts';
import { UnsupportedRequestError } from '@sirius/core';

interface CircuitState {
  failures: number;
  lastFailure: number;
  isOpen: boolean;
}

@Injectable()
export class PolicyService {
  private readonly maxRetries: number;
  private readonly baseDelay: number;
  private readonly timeoutMs: number;
  private readonly circuitBreakerThreshold: number;
  private readonly circuitBreakerResetMs: number;
  private readonly circuitState = new Map<string, CircuitState>();

  constructor(private readonly configService: ConfigService) {
    this.maxRetries = this.configService.get<number>(
      'SIRIUS_RETRY_MAX_ATTEMPTS',
      2,
    );
    this.baseDelay = this.configService.get<number>(
      'SIRIUS_RETRY_BASE_DELAY_MS',
      500,
    );
    this.timeoutMs = this.configService.get<number>('SIRIUS_TIMEOUT_MS', 60000);
    this.circuitBreakerThreshold = this.configService.get<number>(
      'SIRIUS_CIRCUIT_BREAKER_THRESHOLD',
      5,
    );
    this.circuitBreakerResetMs = this.configService.get<number>(
      'SIRIUS_CIRCUIT_BREAKER_RESET_MS',
      30000,
    );
  }

  async executeWithPolicy<T>(
    providerName: string,
    operation: (context: ProviderExecutionContext) => Promise<T>,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    this.checkCircuitBreaker(providerName);

    if (callerSignal?.aborted) {
      throw callerSignal.reason instanceof Error
        ? callerSignal.reason
        : new Error('Operation aborted');
    }

    let lastError: Error | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      // Each attempt owns an AbortController merged with the caller's
      // signal. The timeout (or any failure) aborts the in-flight
      // upstream request before a retry can start — previously the
      // attempt was abandoned and the retry ran alongside it.
      const attemptController = new AbortController();
      const signal = callerSignal
        ? AbortSignal.any([attemptController.signal, callerSignal])
        : attemptController.signal;
      try {
        const result = await this.withTimeout(
          operation({ signal, attemptId: randomUUID() }),
          attemptController,
        );
        this.recordSuccess(providerName);
        return result;
      } catch (error) {
        attemptController.abort();
        lastError = error instanceof Error ? error : new Error(String(error));

        // A caller abort is not a provider failure — the client is
        // gone, so don't retry and don't feed the circuit breaker.
        if (callerSignal?.aborted) {
          throw lastError;
        }
        // Refused before any upstream call: the same request would be
        // refused again, and the provider did nothing wrong.
        if (lastError instanceof UnsupportedRequestError) {
          throw lastError;
        }
        this.recordFailure(providerName);

        if (attempt < this.maxRetries) {
          const delay = this.baseDelay * Math.pow(2, attempt);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      } finally {
        attemptController.abort();
      }
    }
    throw lastError;
  }

  async *executeStreamWithPolicy<T>(
    providerName: string,
    operation: (signal: AbortSignal) => AsyncIterable<T>,
    callerSignal?: AbortSignal,
  ): AsyncIterable<T> {
    this.checkCircuitBreaker(providerName);

    if (callerSignal?.aborted) {
      throw callerSignal.reason instanceof Error
        ? callerSignal.reason
        : new Error('Operation aborted');
    }

    let lastError: Error | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      // Same per-attempt contract as executeWithPolicy: the caller's
      // signal is merged into each attempt's controller so an abort
      // rejects a pending next() instead of queueing behind it.
      const attemptController = new AbortController();
      const signal = callerSignal
        ? AbortSignal.any([attemptController.signal, callerSignal])
        : attemptController.signal;
      let yielded = false;
      try {
        const stream = operation(signal);
        for await (const event of stream) {
          yielded = true;
          yield event;
        }
        this.recordSuccess(providerName);
        return;
      } catch (error) {
        attemptController.abort();
        lastError = error instanceof Error ? error : new Error(String(error));

        // A caller abort is not a provider failure — the client is
        // gone, so don't retry and don't feed the circuit breaker.
        if (callerSignal?.aborted) {
          throw lastError;
        }
        // Refused before any upstream call: the same request would be
        // refused again, and the provider did nothing wrong.
        if (lastError instanceof UnsupportedRequestError) {
          throw lastError;
        }
        this.recordFailure(providerName);

        // The consumer already has this attempt's events; a replay
        // would hand them over a second time.
        if (yielded) {
          throw lastError;
        }

        if (attempt < this.maxRetries) {
          const delay = this.baseDelay * Math.pow(2, attempt);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      } finally {
        attemptController.abort();
      }
    }
    throw lastError;
  }

  getCircuitBreakerState(provider: string): {
    isOpen: boolean;
    failures: number;
    lastFailure: number;
  } {
    const state = this.circuitState.get(provider);
    return state
      ? { ...state }
      : { isOpen: false, failures: 0, lastFailure: 0 };
  }

  private checkCircuitBreaker(provider: string): void {
    const state = this.circuitState.get(provider);
    if (!state || !state.isOpen) {
      return;
    }

    const elapsed = Date.now() - state.lastFailure;
    if (elapsed >= this.circuitBreakerResetMs) {
      state.isOpen = false;
      state.failures = 0;
      return;
    }

    throw new Error(
      `Circuit breaker is open for provider "${provider}". Retry after ${this.circuitBreakerResetMs - elapsed}ms.`,
    );
  }

  private recordSuccess(provider: string): void {
    const state = this.circuitState.get(provider);
    if (state) {
      state.failures = 0;
      state.isOpen = false;
    }
  }

  private recordFailure(provider: string): void {
    let state = this.circuitState.get(provider);
    if (!state) {
      state = { failures: 0, lastFailure: 0, isOpen: false };
      this.circuitState.set(provider, state);
    }

    state.failures++;
    state.lastFailure = Date.now();

    if (state.failures >= this.circuitBreakerThreshold) {
      state.isOpen = true;
    }
  }

  private withTimeout<T>(promise: Promise<T>, attempt: AbortController): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`Operation timed out after ${this.timeoutMs}ms`);
        attempt.abort(err);
        reject(err);
      }, this.timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }
}
