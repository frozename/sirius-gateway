export function costVariance(
  cost: bigint,
  settled: bigint,
  pending: boolean,
  refreshedAt: number | null,
  windowEnd: number,
): 'in_flight' | 'lagging' | 'aligned' | 'difference' {
  if (cost < 0n) {
    throw new RangeError('cost must be non-negative');
  }
  if (settled < 0n) {
    throw new RangeError('settled must be non-negative');
  }

  if (pending) {
    return 'in_flight';
  }

  if (refreshedAt !== null && refreshedAt < windowEnd) {
    return 'lagging';
  }

  return cost === settled ? 'aligned' : 'difference';
}
