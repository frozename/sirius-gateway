export async function* observeOutcome<T>(
  source: AsyncIterable<T>,
  record: (outcome: 'complete' | 'cancelled' | 'error') => void,
): AsyncGenerator<T> {
  let outcome: 'complete' | 'cancelled' | 'error' = 'cancelled';
  try {
    for await (const item of source) {
      yield item;
    }
    outcome = 'complete';
  } catch (err: unknown) {
    outcome = 'error';
    throw err;
  } finally {
    try {
      record(outcome);
    } catch {
      // Synchronous record failures must not break the stream.
    }
  }
}
