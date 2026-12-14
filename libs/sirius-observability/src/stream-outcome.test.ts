import { observeOutcome } from './stream-outcome';
import { expect, spyOn, test } from 'bun:test';
import { StreamingObserver } from './streaming-observer';

const metadata = { requestId: 'request', provider: 'test', model: 'demo' };
const event = { type: 'content_delta', delta: 'abc' } as const;

function fixture() {
  const observer = new StreamingObserver();
  const log = spyOn(observer['logger'], 'log').mockImplementation(() => {});
  return { observer, log };
}

test('early exit closes upstream once without pulling ahead or claiming completion', async () => {
  const { observer, log } = fixture();
  let closed = 0;
  let resumed = false;
  async function* source() {
    try {
      yield event;
      resumed = true;
      yield event;
    } finally {
      closed++;
    }
  }
  for await (const seen of observer.observe(source(), metadata)) {
    expect(seen).toBe(event);
    break;
  }
  expect(resumed).toBe(false);
  expect(closed).toBe(1);
  expect(log).toHaveBeenCalledTimes(1);
  expect(log.mock.calls[0]?.[0]).toMatchObject({
    message: 'Stream cancelled',
    chunkCount: 1,
    totalBytes: 3,
  });
});

test('failure reports once and preserves error identity even with a throwing logger', async () => {
  const error = new Error('upstream');
  async function* source() {
    yield event;
    throw error;
  }
  for (const failingLog of [false, true]) {
    const { observer, log } = fixture();
    if (failingLog)
      log.mockImplementation(() => {
        throw new Error('log');
      });
    const it = observer.observe(source(), metadata)[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe(event);
    await expect(it.next()).rejects.toBe(error);
    await it.return?.();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toMatchObject({ message: 'Stream failed', chunkCount: 1 });
  }
});

test('an upstream close error still rejects return with the original error', async () => {
  const { observer, log } = fixture();
  const error = new Error('close');
  async function* source() {
    try {
      yield event;
    } finally {
      throw error;
    }
  }
  const it = observer.observe(source(), metadata)[Symbol.asyncIterator]();
  await it.next();
  await expect(it.return!()).rejects.toBe(error);
  expect(log).toHaveBeenCalledTimes(1);
  expect(log.mock.calls[0]?.[0]).toMatchObject({ message: 'Stream failed' });
});

test('terminal error events pass through and do not count as successful exhaustion', async () => {
  const { observer, log } = fixture();
  const errorEvent = { type: 'error', error: 'test' } as const;
  async function* source() {
    yield errorEvent;
  }
  const it = observer.observe(source(), metadata)[Symbol.asyncIterator]();
  expect((await it.next()).value).toBe(errorEvent);
  expect((await it.next()).done).toBe(true);
  expect(log).toHaveBeenCalledTimes(1);
  expect(log.mock.calls[0]?.[0]).toMatchObject({ message: 'Stream failed' });
});

test('consumer exception wins over a competing cleanup failure', async () => {
  const { observer, log } = fixture();
  const primary = new Error('consumer');
  async function* source() {
    try {
      yield event;
    } finally {
      throw new Error('close');
    }
  }
  const it = observer.observe(source(), metadata)[Symbol.asyncIterator]();
  await it.next();
  await expect(it.throw!(primary)).rejects.toBe(primary);
  expect((await it.return!()).done).toBe(true);
  expect(log).toHaveBeenCalledTimes(1);
});

test('the wrapper itself reports a rejected close once and preserves its error', async () => {
  const failure = new Error('close');
  let closed = 0;
  async function* upstream() {
    try {
      yield 1;
      yield 2;
    } finally {
      closed++;
      throw failure;
    }
  }
  const outcomes: string[] = [];
  const iterator = observeOutcome(upstream(), (s) => {
    outcomes.push(s);
    throw new Error('observer');
  });
  expect((await iterator.next()).value).toBe(1);
  await expect(iterator.return(undefined)).rejects.toBe(failure);
  expect((await iterator.return(undefined)).done).toBe(true);
  expect(outcomes).toEqual(['error']);
  expect(closed).toBe(1);
});
