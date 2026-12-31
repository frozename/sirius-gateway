import { expect, test } from 'bun:test';
import { LatencyTracker } from '../latency-tracker.service';

/**
 * Pins the split between the raw window (averages) and the valid window
 * (percentiles) for a provider whose readings are all invalid.
 */
test('a provider with only invalid readings keeps a raw average but no percentiles', () => {
  const tracker = new LatencyTracker();
  tracker.record('bad', -1);
  tracker.record('bad', -3);
  tracker.record('good', 40);
  expect(tracker.getAverageLatency('bad')).toBe(-2);
  expect(tracker.getLatencyStats('bad')).toBeUndefined();
  expect(tracker.getAllAverages()).toEqual({ bad: -2, good: 40 });
});
