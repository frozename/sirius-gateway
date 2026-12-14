export function latencyStats(values: readonly number[]): { samples: number; p50: number; p95: number } | undefined {
  const valid: number[] = [];
  for (const value of values) {
    if (Number.isFinite(value) && value >= 0) {
      valid.push(value);
    }
  }

  const samples = valid.slice(-10);
  if (samples.length === 0) return undefined;

  samples.sort((a, b) => a - b);
  const p50Index = Math.ceil(0.5 * samples.length) - 1;
  const p95Index = Math.ceil(0.95 * samples.length) - 1;
  const p50 = samples[p50Index];
  const p95 = samples[p95Index];
  if (p50 === undefined || p95 === undefined) return undefined;

  return { samples: samples.length, p50, p95 };
}
