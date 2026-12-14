import { expect, test } from 'bun:test';
import { latencyStats } from './latency-stats';
import { LatencyTracker } from './latency-tracker.service';

test('percentiles use nearest rank without changing sample order', () => {
  const values = Object.freeze([90, 0, 50, 20, -1, NaN, Infinity]);
  expect(latencyStats(values)).toEqual({ samples: 4, p50: 20, p95: 90 });
});

test('per-provider percentiles keep the last ten valid samples despite invalid readings', () => {
  const tracker = new LatencyTracker();
  expect(tracker.getLatencyStats('a')).toBeUndefined();
  for (const ms of [NaN, Infinity, -1]) tracker.record('b', ms);
  expect(tracker.getLatencyStats('b')).toBeUndefined();
  for (const ms of [200, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]) tracker.record('a', ms);
  for (const ms of [NaN, -5, Infinity]) tracker.record('a', ms);
  tracker.record('b', 100);
  expect(tracker.getLatencyStats('b')).toEqual({ samples: 1, p50: 100, p95: 100 });
  expect(tracker.getLatencyStats('a')).toEqual({ samples: 10, p50: 4, p95: 9 });
  tracker.record('a', 11);
  expect(tracker.getLatencyStats('a')).toEqual({ samples: 10, p50: 4, p95: 11 });
});

test('percentile reads preserve the original raw average window', () => {
  const tracker = new LatencyTracker();
  for (let i = 1; i <= 10; i++) tracker.record('a', i);
  tracker.record('a', -4);
  expect(tracker.getLatencyStats('a')).toEqual({ samples: 10, p50: 5, p95: 10 });
  expect(tracker.getAllAverages()).toEqual({ a: 5 });
});
