import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pollCosts } from './cost-poll';
import { captureObservation, consumeObservation } from './grant-observation';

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
        ...(p.excludedPrepaidNanos === undefined
          ? {}
          : { excludedPrepaidNanos: p.excludedPrepaidNanos }),
      }),
    ]);
  // The real capture/consume functions require a private observations folder.
  mkdirSync(join(root, 'observations'), { mode: 0o700 });
  return {
    root,
    dir: join(root, 'observations'),
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
// Statement binding for the real capture/consume functions. Extra statement
// fields are allowed; the schema reads the ones it needs.
const context = (pool: string, over: Record<string, unknown> = {}) => ({
  poolId: pool,
  kind: 'openai',
  org: pool + '-org',
  lot: 'fixture-lot',
  revision: 1,
  observedAt: Date.now() - 10000,
  grantNanos: '200000000000',
  excludedPrepaidNanos: '250000000000',
  manifestHash: 'a'.repeat(64),
  expiresAt: Date.now() + 3 * 86400000,
  evidenceUntil: Date.now() + 3600000,
  ...over,
});
// Operator answers for captureObservation, in prompt order.
const ask = (...answers: string[]) => {
  const queue = [...answers];
  return () => queue.shift() ?? null;
};
// Both writers stamp observedAt from Date.now(). Freeze the clock so a
// fixture produces ordered or deliberately old readings deterministically.
function clock(ageMs = 0) {
  const real = Date.now;
  const at = { value: real() - ageMs };
  Date.now = () => at.value;
  return {
    advance(ms: number) {
      at.value += ms;
    },
    restore() {
      Date.now = real;
    },
  };
}
const key = () => 'fixture-key';
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

test('a fresh accepted observation matching the excluded prepaid balance is ok without an alert', async () => {
  const f = fixture();
  const previous = process.exitCode;
  try {
    expect(
      captureObservation(f.dir, context('pool-a'), ask('read', '200.00', '200.00', '250.00', 'confirm')),
    ).toBe(true);
    expect(consumeObservation(f.dir, context('pool-a'), () => true)).toBe('refreshed');
    expect(readdirSync(f.dir).filter((n) => n.endsWith('.accepted'))).toHaveLength(1);
    const report = await pollCosts(f.root, key, billing);
    expect(report.reports).toContainEqual(
      expect.objectContaining({ poolId: 'pool-a', grant_vs_prepaid: 'ok' }),
    );
    expect(report.alerts).toBeUndefined();
    expect(process.exitCode).toBe(previous);
  } finally {
    process.exitCode = previous ?? 0;
    f.close();
  }
});

test('a fresh mismatched reading over an older matching one drifts, alerts and exits 2', async () => {
  const f = fixture();
  const previous = process.exitCode;
  // Start a second ago: the records must stay fresh when the poll runs on
  // the real clock, yet keep a deterministic order between them.
  const c = clock(1000);
  try {
    // Older reading: matches the excluded balance and is accepted. A verdict
    // that preferred the older record would wrongly call this ok.
    expect(
      captureObservation(f.dir, context('pool-a'), ask('read', '200.00', '200.00', '250.00', 'confirm')),
    ).toBe(true);
    expect(consumeObservation(f.dir, context('pool-a'), () => true)).toBe('refreshed');
    // Newer reading: captured against a 240.00 excluded reference, then the
    // statement moves to 250.00 and consume rejects the stale binding.
    c.advance(10);
    expect(
      captureObservation(
        f.dir,
        context('pool-a', { excludedPrepaidNanos: '240000000000' }),
        ask('read', '200.00', '200.00', '240.00', 'confirm'),
      ),
    ).toBe(true);
    expect(
      consumeObservation(f.dir, context('pool-a', { excludedPrepaidNanos: '250000000000' }), () => true),
    ).toBe('rejected');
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
    c.restore();
    process.exitCode = previous ?? 0;
    f.close();
  }
});

test('a stale matching observation is unknown, never ok', async () => {
  const f = fixture();
  const previous = process.exitCode;
  try {
    const c = clock(900001);
    try {
      expect(
        captureObservation(f.dir, context('pool-a'), ask('read', '200.00', '200.00', '250.00', 'confirm')),
      ).toBe(true);
    } finally {
      c.restore();
    }
    const report = await pollCosts(f.root, key, billing);
    expect(report.reports[0]).toMatchObject({ poolId: 'pool-a', grant_vs_prepaid: 'unknown' });
    expect(report.alerts).toBeUndefined();
    expect(process.exitCode).toBe(previous);
  } finally {
    process.exitCode = previous ?? 0;
    f.close();
  }
});

test('the freshness window widens through the environment', async () => {
  const f = fixture();
  const previous = process.exitCode;
  const window = process.env.SIRIUS_COST_POLL_MAX_AGE_MS;
  try {
    process.env.SIRIUS_COST_POLL_MAX_AGE_MS = '3600000';
    const c = clock(900001);
    try {
      expect(
        captureObservation(f.dir, context('pool-a'), ask('read', '200.00', '200.00', '250.00', 'confirm')),
      ).toBe(true);
    } finally {
      c.restore();
    }
    const report = await pollCosts(f.root, key, billing);
    expect(report.reports[0]).toMatchObject({ poolId: 'pool-a', grant_vs_prepaid: 'ok' });
    expect(report.alerts).toBeUndefined();
    expect(process.exitCode).toBe(previous);
  } finally {
    if (window === undefined) delete process.env.SIRIUS_COST_POLL_MAX_AGE_MS;
    else process.env.SIRIUS_COST_POLL_MAX_AGE_MS = window;
    process.exitCode = previous ?? 0;
    f.close();
  }
});

test('an observation bound to another org, lot or revision is unknown', async () => {
  for (const over of [{ org: 'other-org' }, { lot: 'older-lot' }, { revision: 2 }]) {
    const f = fixture();
    try {
      expect(
        captureObservation(f.dir, context('pool-a', over), ask('read', '200.00', '200.00', '250.00', 'confirm')),
      ).toBe(true);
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

test('a record missing org, lot or revision is unknown', async () => {
  for (const field of ['org', 'lot', 'revision']) {
    const f = fixture();
    try {
      expect(
        captureObservation(f.dir, context('pool-a'), ask('read', '200.00', '200.00', '250.00', 'confirm')),
      ).toBe(true);
      // A reading without the binding field cannot prove its own lot.
      const path = join(f.dir, 'pool-a.json');
      const record = JSON.parse(readFileSync(path, 'utf8'));
      delete record[field];
      writeFileSync(path, JSON.stringify(record));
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

test('a capture-time prepaid mismatch is kept as a refused reading and drifts', async () => {
  const f = fixture();
  const previous = process.exitCode;
  try {
    // The operator read 240.00 of purchased balance against a 250.00
    // excluded reference; capture refuses and keeps the real reading.
    expect(captureObservation(f.dir, context('pool-a'), ask('read', '200.00', '200.00', '240.00'))).toBe(false);
    expect(
      readdirSync(f.dir).filter((n) => new RegExp('^pool-a-' + uuid + '\\.refused$').test(n)),
    ).toHaveLength(1);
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
    process.exitCode = previous ?? 0;
    f.close();
  }
});

test('a real consume-time rejection with a fresh same-lot mismatch drifts and alerts', async () => {
  const f = fixture();
  const previous = process.exitCode;
  try {
    // Capture against the then-current 240.00 excluded reference, then the
    // statement moves to 250.00: consume rejects the stale binding and
    // leaves the real <pool>-<uuid>.checking.rejected record beside it.
    expect(
      captureObservation(
        f.dir,
        context('pool-a', { excludedPrepaidNanos: '240000000000' }),
        ask('read', '200.00', '200.00', '240.00', 'confirm'),
      ),
    ).toBe(true);
    expect(
      consumeObservation(f.dir, context('pool-a', { excludedPrepaidNanos: '250000000000' }), () => true),
    ).toBe('rejected');
    const names = readdirSync(f.dir).filter((n) => n.endsWith('.checking.rejected'));
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(new RegExp('^pool-a-' + uuid + '\\.checking\\.rejected$'));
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
    process.exitCode = previous ?? 0;
    f.close();
  }
});

test('a stale mismatched reading cannot drift', async () => {
  const f = fixture();
  const previous = process.exitCode;
  try {
    const c = clock(900001);
    try {
      expect(captureObservation(f.dir, context('pool-a'), ask('read', '200.00', '200.00', '240.00'))).toBe(false);
    } finally {
      c.restore();
    }
    const report = await pollCosts(f.root, key, billing);
    expect(report.reports[0]).toMatchObject({
      poolId: 'pool-a',
      grant_vs_prepaid: 'unknown',
    });
    expect(report.alerts).toBeUndefined();
    expect(process.exitCode).toBe(previous);
  } finally {
    process.exitCode = previous ?? 0;
    f.close();
  }
});

test('an in-flight checking claim never feeds the verdict', async () => {
  const f = fixture();
  const previous = process.exitCode;
  try {
    // The claim only survives a crash between the two renames inside
    // consumeObservation, so no call leaves one behind; plant it directly.
    writeFileSync(
      join(f.dir, 'pool-a-' + crypto.randomUUID() + '.checking'),
      JSON.stringify({
        pool: 'pool-a',
        org: 'pool-a-org',
        lot: 'fixture-lot',
        revision: 1,
        prepaidUSD: '240.00',
        observedAt: Date.now(),
      }),
    );
    const report = await pollCosts(f.root, key, billing);
    expect(report.reports[0]).toMatchObject({
      poolId: 'pool-a',
      grant_vs_prepaid: 'unknown',
    });
    expect(report.alerts).toBeUndefined();
    expect(process.exitCode).toBe(previous);
  } finally {
    process.exitCode = previous ?? 0;
    f.close();
  }
});

test('pool ids sharing a dash prefix keep their own observations', async () => {
  const previous = process.exitCode;
  try {
    // The neighbour's mismatched files must not drift pool-a, and its
    // readings must not be mistaken for pool-a's own.
    const mixed = fixture(both);
    try {
      expect(
        captureObservation(mixed.dir, context('pool-a'), ask('read', '200.00', '200.00', '250.00', 'confirm')),
      ).toBe(true);
      expect(consumeObservation(mixed.dir, context('pool-a'), () => true)).toBe('refreshed');
      // pool-a-b keeps its pending 250.00 reading and a newer mismatched
      // 240.00 capture refusal; the neighbour alone drifts. The clock starts
      // a second back so both records stay fresh on the real poll clock.
      const c = clock(1000);
      try {
        expect(
          captureObservation(
            mixed.dir,
            context('pool-a-b', { kind: 'anthropic' }),
            ask('read', '200.00', '200.00', '250.00', 'confirm'),
          ),
        ).toBe(true);
        c.advance(10);
        expect(
          captureObservation(
            mixed.dir,
            context('pool-a-b', { kind: 'anthropic' }),
            ask('read', '200.00', '200.00', '240.00'),
          ),
        ).toBe(false);
      } finally {
        c.restore();
      }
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
      mixed.close();
    }
    process.exitCode = previous ?? 0;
    // A lone pool must not adopt the neighbour's matching observation as ok.
    const bare = fixture(both);
    try {
      expect(
        captureObservation(
          bare.dir,
          context('pool-a-b', { kind: 'anthropic' }),
          ask('read', '200.00', '200.00', '250.00', 'confirm'),
        ),
      ).toBe(true);
      expect(consumeObservation(bare.dir, context('pool-a-b', { kind: 'anthropic' }), () => true)).toBe('refreshed');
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
    expect(process.exitCode).toBe(previous ?? 0);
  } finally {
    process.exitCode = previous ?? 0;
  }
});

test('a missing billing credential leaves the verdict unknown, never ok', async () => {
  const f = fixture();
  const previous = process.exitCode;
  try {
    expect(
      captureObservation(f.dir, context('pool-a'), ask('read', '200.00', '200.00', '250.00', 'confirm')),
    ).toBe(true);
    expect(consumeObservation(f.dir, context('pool-a'), () => true)).toBe('refreshed');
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
    process.exitCode = previous ?? 0;
    f.close();
  }
});

test('a billing API error leaves the verdict unknown, never ok', async () => {
  const f = fixture();
  const previous = process.exitCode;
  try {
    expect(
      captureObservation(f.dir, context('pool-a'), ask('read', '200.00', '200.00', '250.00', 'confirm')),
    ).toBe(true);
    expect(consumeObservation(f.dir, context('pool-a'), () => true)).toBe('refreshed');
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
    process.exitCode = previous ?? 0;
    f.close();
  }
});

test('a pool without a prepaid reference or observation stays unknown', async () => {
  const previous = process.exitCode;
  try {
    const withoutPrepaid = fixture([{ pool: 'pool-a' }]);
    try {
      expect(
        captureObservation(
          withoutPrepaid.dir,
          context('pool-a'),
          ask('read', '200.00', '200.00', '250.00', 'confirm'),
        ),
      ).toBe(true);
      expect(consumeObservation(withoutPrepaid.dir, context('pool-a'), () => true)).toBe('refreshed');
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
    process.exitCode = previous ?? 0;
  }
});