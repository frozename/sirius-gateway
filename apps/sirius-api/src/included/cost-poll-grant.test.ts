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
// Exact observation file names grant-observation.ts writes beside the ledger.
const acceptedName = (pool: string) =>
  pool + '-' + 'a'.repeat(64) + '-' + crypto.randomUUID() + '.accepted';
const outcomeName = (pool: string, suffix: 'checking' | 'rejected' | 'refused') =>
  pool + '-' + crypto.randomUUID() + '.' + suffix;
// Fixture analytics page for the anthropic pool of the dash-prefix pair.
const anthropic = async () =>
  new Response(
    JSON.stringify({
      data: [{ cost: { currency: 'USD', amount: '0.000000' } }],
      has_more: false,
      next_page: null,
      data_refreshed_at: new Date().toISOString(),
    }),
  );
const bothRead = async (url: URL) =>
  url.hostname === 'api.anthropic.com' ? anthropic() : billing(url);
// One pool per provider kind is required, so the dash-prefix pair uses one
// of each kind.
const both = [
  { pool: 'pool-a', kind: 'openai' as const, excludedPrepaidNanos: '250000000000' },
  { pool: 'pool-a-b', kind: 'anthropic' as const, excludedPrepaidNanos: '250000000000' },
];
function fixture(
  pools: {
    pool: string;
    kind?: 'openai' | 'anthropic';
    excludedPrepaidNanos?: string;
  }[] = [{ pool: 'pool-a', excludedPrepaidNanos: '250000000000' }],
) {
  const root = mkdtempSync(join(tmpdir(), 'cost-grant-'));
  const db = new Database(join(root, 'included.sqlite'));
  db.exec('CREATE TABLE pools(pool,statement,stopped);CREATE TABLE attempts(pool,lot,sent,paid)');
  const issuedAt = Math.floor(Date.now() / day) * day - day;
  for (const p of pools)
    db.run('INSERT INTO pools VALUES(?,?,0)', [
      p.pool,
      JSON.stringify({
        kind: p.kind ?? 'openai',
        issuedAt,
        org: p.pool + '-org',
        lot: 'fixture-lot',
        revision: 1,
        ...(p.excludedPrepaidNanos === undefined ? {} : { excludedPrepaidNanos: p.excludedPrepaidNanos }),
      }),
    ]);
  mkdirSync(join(root, 'observations'));
  return {
    root,
    observe(
      pool: string,
      prepaidUSD: string,
      observedAt: number,
      name: string,
      extra: Record<string, unknown> = {},
    ) {
      writeFileSync(
        join(root, 'observations', name),
        JSON.stringify({
          pool,
          org: pool + '-org',
          lot: 'fixture-lot',
          revision: 1,
          prepaidUSD,
          observedAt,
          ...extra,
        }),
      );
    },
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
const key = () => 'fixture-key';

test('a fresh accepted observation matching the excluded prepaid balance is ok without an alert', async () => {
  const f = fixture();
  const previous = process.exitCode;
  try {
    f.observe('pool-a', '250.00', Date.now(), acceptedName('pool-a'));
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
  const f = fixture();
  const previous = process.exitCode;
  try {
    f.observe('pool-a', '240.00', Date.now() - 1000, outcomeName('pool-a', 'rejected'));
    f.observe('pool-a', '230.00', Date.now(), acceptedName('pool-a'));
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

test('a stale matching observation is unknown, never ok', async () => {
  const f = fixture();
  const previous = process.exitCode;
  try {
    f.observe('pool-a', '250.00', Date.now() - 900001, acceptedName('pool-a'));
    const report = await pollCosts(f.root, key, billing);
    expect(report.reports[0]).toMatchObject({ poolId: 'pool-a', grant_vs_prepaid: 'unknown' });
    expect(report.alerts).toBeUndefined();
    expect(process.exitCode).toBe(previous);
  } finally {
    process.exitCode = previous;
    f.close();
  }
});

test('the freshness window widens through the environment', async () => {
  const f = fixture();
  const previous = process.exitCode;
  const window = process.env.SIRIUS_COST_POLL_MAX_AGE_MS;
  try {
    process.env.SIRIUS_COST_POLL_MAX_AGE_MS = '3600000';
    f.observe('pool-a', '250.00', Date.now() - 900001, acceptedName('pool-a'));
    const report = await pollCosts(f.root, key, billing);
    expect(report.reports[0]).toMatchObject({ poolId: 'pool-a', grant_vs_prepaid: 'ok' });
    expect(report.alerts).toBeUndefined();
    expect(process.exitCode).toBe(previous);
  } finally {
    if (window === undefined) delete process.env.SIRIUS_COST_POLL_MAX_AGE_MS;
    else process.env.SIRIUS_COST_POLL_MAX_AGE_MS = window;
    process.exitCode = previous;
    f.close();
  }
});

test('an observation bound to another pool, org, lot or revision is unknown', async () => {
  for (const extra of [
    { pool: 'pool-a-b' },
    { org: 'other-org' },
    { lot: 'other-lot' },
    { revision: 2 },
  ]) {
    const f = fixture();
    try {
      f.observe('pool-a', '250.00', Date.now(), acceptedName('pool-a'), extra);
      const report = await pollCosts(f.root, key, billing);
      expect(report.reports[0]).toMatchObject({
        poolId: 'pool-a',
        grant_vs_prepaid: 'unknown',
      });
      expect(report.alerts).toBeUndefined();
    } finally {
      f.close();
    }
  }
});

test('a fresh mismatched refused or rejected reading drifts and alerts', async () => {
  const previous = process.exitCode;
  try {
    for (const suffix of ['refused', 'rejected'] as const) {
      const f = fixture();
      try {
        f.observe('pool-a', '240.00', Date.now(), outcomeName('pool-a', suffix));
        const report = await pollCosts(f.root, key, billing);
        expect(report.reports[0]).toMatchObject({
          poolId: 'pool-a',
          grant_vs_prepaid: 'drift',
        });
        expect(report.alerts).toEqual([
          { pool: 'pool-a', kind: 'openai', signal: 'grant_vs_prepaid', at: report.at },
        ]);
        expect(process.exitCode).toBe(2);
      } finally {
        process.exitCode = previous;
        f.close();
      }
    }
  } finally {
    process.exitCode = previous;
  }
});

test('a stale mismatched reading cannot drift', async () => {
  const f = fixture();
  const previous = process.exitCode;
  try {
    f.observe('pool-a', '240.00', Date.now() - 900001, outcomeName('pool-a', 'refused'));
    const report = await pollCosts(f.root, key, billing);
    expect(report.reports[0]).toMatchObject({
      poolId: 'pool-a',
      grant_vs_prepaid: 'unknown',
    });
    expect(report.alerts).toBeUndefined();
    expect(process.exitCode).toBe(previous);
  } finally {
    process.exitCode = previous;
    f.close();
  }
});

test('a checking file never feeds the verdict', async () => {
  const f = fixture();
  const previous = process.exitCode;
  try {
    f.observe('pool-a', '240.00', Date.now(), outcomeName('pool-a', 'checking'));
    const report = await pollCosts(f.root, key, billing);
    expect(report.reports[0]).toMatchObject({
      poolId: 'pool-a',
      grant_vs_prepaid: 'unknown',
    });
    expect(report.alerts).toBeUndefined();
    expect(process.exitCode).toBe(previous);
  } finally {
    process.exitCode = previous;
    f.close();
  }
});

test('pool ids sharing a dash prefix keep their own observations', async () => {
  const previous = process.exitCode;
  try {
    // The neighbour's mismatched files must not drift pool-a, and its pending
    // file must not be mistaken for pool-a's own pending reading.
    const mixed = fixture(both);
    try {
      mixed.observe('pool-a', '250.00', Date.now(), acceptedName('pool-a'));
      mixed.observe('pool-a-b', '240.00', Date.now(), outcomeName('pool-a-b', 'refused'));
      mixed.observe('pool-a-b', '240.00', Date.now() - 1, 'pool-a-b.json');
      const report = await pollCosts(mixed.root, key, bothRead);
      expect(report.reports).toContainEqual(
        expect.objectContaining({ poolId: 'pool-a', grant_vs_prepaid: 'ok' }),
      );
      expect(report.reports).toContainEqual(
        expect.objectContaining({ poolId: 'pool-a-b', grant_vs_prepaid: 'drift' }),
      );
      expect(report.alerts).toEqual([
        { pool: 'pool-a-b', kind: 'anthropic', signal: 'grant_vs_prepaid', at: report.at },
      ]);
      expect(process.exitCode).toBe(2);
    } finally {
      process.exitCode = previous;
      mixed.close();
    }
    // A lone pool must not adopt the neighbour's matching observation as ok.
    const bare = fixture(both);
    try {
      bare.observe('pool-a-b', '250.00', Date.now(), acceptedName('pool-a-b'));
      const report = await pollCosts(bare.root, key, bothRead);
      expect(report.reports).toContainEqual(
        expect.objectContaining({ poolId: 'pool-a', grant_vs_prepaid: 'unknown' }),
      );
      expect(report.reports).toContainEqual(
        expect.objectContaining({ poolId: 'pool-a-b', grant_vs_prepaid: 'ok' }),
      );
      expect(report.alerts).toBeUndefined();
    } finally {
      bare.close();
    }
    expect(process.exitCode).toBe(previous);
  } finally {
    process.exitCode = previous;
  }
});

test('a missing billing credential leaves the verdict unknown, never ok', async () => {
  const f = fixture();
  const previous = process.exitCode;
  try {
    f.observe('pool-a', '250.00', Date.now(), acceptedName('pool-a'));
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
  const f = fixture();
  const previous = process.exitCode;
  try {
    f.observe('pool-a', '250.00', Date.now(), acceptedName('pool-a'));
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
    const withoutPrepaid = fixture([{ pool: 'pool-a' }]);
    try {
      withoutPrepaid.observe(
        'pool-a',
        '250.00',
        Date.now(),
        acceptedName('pool-a'),
      );
      const report = await pollCosts(withoutPrepaid.root, key, billing);
      expect(report.reports[0]).toMatchObject({ grant_vs_prepaid: 'unknown' });
      expect(report.alerts).toBeUndefined();
    } finally {
      withoutPrepaid.close();
    }
    const withoutObservation = fixture();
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