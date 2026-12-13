import { expect, test } from 'bun:test';
import { costVariance as f } from './cost-variance';
test('priorities', () => {
  expect(f(2n, 1n, true, 1, 5)).toBe('in_flight');
  expect(f(1n, 1n, false, 1, 5)).toBe('lagging');
  expect(f(1n, 1n, false, null, 5)).toBe('aligned');
  expect(f(1n, 1n, false, 5, 5)).toBe('aligned');
  expect(f(9007199254740993n, 9007199254740992n, false, null, 5)).toBe(
    'difference',
  );
  expect(() => f(-1n, 0n, true, null, 1)).toThrow(RangeError);
});
