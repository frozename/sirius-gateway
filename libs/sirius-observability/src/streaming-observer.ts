import { Logger } from '@nestjs/common';
import type { UnifiedStreamEvent } from '@sirius/core';
import { observeOutcome } from './stream-outcome';

export class StreamingObserver {
  private readonly logger = new Logger('StreamingObserver');

  observe<T extends UnifiedStreamEvent>(
    stream: AsyncIterable<T>,
    metadata: {
      requestId: string;
      model: string;
      provider: string;
    },
  ): AsyncIterable<T> {
    const logger = this.logger;
    const start = Date.now();
    return {
      [Symbol.asyncIterator]() {
        let chunkCount = 0;
        let totalBytes = 0;
        let tokenUsage: unknown = null;
        let sawError = false;

        // Gateway teardown does not await return(). Forward it immediately,
        // without queueing behind an additional generator.
        const measured: AsyncIterable<T> = {
          [Symbol.asyncIterator]() {
            const upstream = stream[Symbol.asyncIterator]();
            return {
              async next() {
                const result = await upstream.next();
                if (!result.done) {
                  chunkCount++;
                  const event = result.value;
                  if (event.type === 'content_delta') {
                    totalBytes += Buffer.byteLength(event.delta, 'utf8');
                  } else if (event.type === 'usage') {
                    tokenUsage = event.usage;
                  } else if (event.type === 'error') {
                    sawError = true;
                  }
                }
                return result;
              },
              async return() {
                return upstream.return
                  ? await upstream.return()
                  : { done: true, value: undefined };
              },
            };
          },
        };

        const observed = observeOutcome(measured, (outcome) => {
          const message =
            sawError || outcome === 'error'
              ? 'Stream failed'
              : outcome === 'cancelled'
                ? 'Stream cancelled'
                : 'Stream completed';
          logger.log({
            message,
            requestId: metadata.requestId,
            model: metadata.model,
            provider: metadata.provider,
            durationMs: Date.now() - start,
            chunkCount,
            totalBytes,
            tokenUsage,
          });
        });

        return observed;
      },
    };
  }
}
