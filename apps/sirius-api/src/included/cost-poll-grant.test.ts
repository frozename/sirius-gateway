import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pollCosts } from './cost-poll';

const day = 86400000;
// Fixture billing page: continuous daily buckets covering the requested window.
const billing = async (url: URL) => {
  const start = Number(url.searchParams.get('start_time')) * 1000;
  const end = Number(url.searchParams.get('end_time')) * 1000;
  const buckets: unknown[] = [];
  for (let cursor = start; cursor < end; cursor = Math.min(cursor + day, end)) {
    const stop = Math.min(cursor + day, end);
    buckets.push({
      object: 'bucket',
      start_time: cursor / 1000,
      end_time: stop / 1000,
      results: [
        {
          object: 'organization.costs.result',
          amount: { currency: 'usd', value: '0.000000001' },
        },
      ],
    });
  }
  return new Response(
    JSON.stringify({ object: 'page', has_more: false, next_page: null, data: buckets }),
  );
};
function fixture(excludedPrepaidNanos?: string) {
  const root = mkdtempSync(join(tmpdir(), 'cost-grant-'));
  const db = new Database(join(root, 'included.sqlite'));
  db.exec('CREATE TABLE pools(pool,statement,stopped);CREATE TABLE attempts(pool,lot,sent,paid)');
  const issuedAt = Math.floor(Date.now() / day) * day - day;
  db.run('INSERT INTO pools VALUES(?,?,0)', [
    'pool-a',
    JSON.stringify({
      kind: 'openai',
      issuedAt,
      lot: 'fixture-lot',
      ...(excludedPrepaidNanos === undefined ? {} : { excludedPrepaidNanos }),
    }),
  ]);
  mkdirSync(join(root, 'observations'));
  return {
    root,
    observe(prepaidUSD: string, observedAt: number, name = 'pool-a-' + observedAt + '.accepted') {
      writeFileSync(
        join(root, 'observations', name),
        JSON.stringify({ pool: 'pool-a', prepaidUSD, observedAt }),
      );
    },
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
const key = () => 'fixture-key';

test('matching observed prepaid balance is ok without an alert', async () => {
  const f = fixture('250000000000');
  const previous = process.exitCode;
  try {
    f.observe('250.00', Date.now());
    const report = await pollCosts(f.root, key, billing);
    expect(report.reports).toContainEqual(
      expect.objectContaining({ poolId: 'pool-a', grant_vs_prepaid: 'ok' }),
    );
    expect(report.alerts).toBeUndefined();
    expect(process.exitCode).toBe(previous);
  } finally {
    process.exitCode = previous;
    f.close();
  }
});

test('a prepaid drawdown drifts, alerts and exits 2', async () => {
  const f = fixture('250000000000');
  const previous = process.exitCode;
  try {
    f.observe('240.00', Date.now() - 1000, 'pool-a-old.rejected');
    f.observe('230.00', Date.now());
    const report = await pollCosts(f.root, key, billing);
    expect(report.reports).toContainEqual(
      expect.objectContaining({ poolId: 'pool-a', grant_vs_prepaid: 'drift' }),
    );
    expect(report.alerts).toEqual([
      { pool: 'pool-a', kind: 'openai', signal: 'grant_vs_prepaid', at: report.at },
    ]);
    expect(process.exitCode).toBe(2);
    expect(readFileSync(join(f.root, 'costs.json'), 'utf8')).toContain('"drift"');
  } finally {
    process.exitCode = previous;
    f.close();
  }
});

test('a missing billing credential leaves the verdict unknown, never ok', async () => {
  const f = fixture('250000000000');
  const previous = process.exitCode;
  try {
    f.observe('250.00', Date.now());
    const report = await pollCosts(
      f.root,
      () => {
        throw Error('billing item unavailable');
      },
      billing,
    );
    expect(report.reports).toContainEqual({
      kind: 'openai',
      poolId: 'pool-a',
      state: 'credential_unavailable',
    });
    expect(report.reports[0]).not.toHaveProperty('grant_vs_prepaid');
    expect(report.alerts).toBeUndefined();
    expect(process.exitCode).toBe(previous);
  } finally {
    process.exitCode = previous;
    f.close();
  }
});

test('a billing API error leaves the verdict unknown, never ok', async () => {
  const f = fixture('250000000000');
  const previous = process.exitCode;
  try {
    f.observe('250.00', Date.now());
    const report = await pollCosts(f.root, key, async () => {
      throw Error('cost report unavailable');
    });
    expect(report.reports).toContainEqual({
      kind: 'openai',
      poolId: 'pool-a',
      state: 'report_unavailable',
    });
    expect(report.reports[0]).not.toHaveProperty('grant_vs_prepaid');
    expect(report.alerts).toBeUndefined();
    expect(process.exitCode).toBe(previous);
  } finally {
    process.exitCode = previous;
    f.close();
  }
});

test('a pool without a prepaid reference or observation stays unknown', async () => {
  const previous = process.exitCode;
  try {
    const withoutPrepaid = fixture();
    try {
      withoutPrepaid.observe('250.00', Date.now());
      const report = await pollCosts(withoutPrepaid.root, key, billing);
      expect(report.reports[0]).toMatchObject({ grant_vs_prepaid: 'unknown' });
      expect(report.alerts).toBeUndefined();
    } finally {
      withoutPrepaid.close();
    }
    const withoutObservation = fixture('250000000000');
    try {
      const report = await pollCosts(withoutObservation.root, key, billing);
      expect(report.reports[0]).toMatchObject({ grant_vs_prepaid: 'unknown' });
      expect(report.alerts).toBeUndefined();
    } finally {
      withoutObservation.close();
    }
    expect(process.exitCode).toBe(previous);
  } finally {
    process.exitCode = previous;
  }
});
