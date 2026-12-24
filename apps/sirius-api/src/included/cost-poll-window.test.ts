import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pollCosts } from './cost-poll';

const hour = 3600000;
const day = 86400000;
// The poll window ends on the last whole hour. Freezing the clock half an
// hour past a UTC midnight makes that end the midnight itself, so every
// boundary below is exact.
const midnight = Math.floor(Date.now() / day) * day;

// No observations folder is created: the poll must cope with its absence.
function fixture(statement: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), 'cost-window-'));
  const db = new Database(join(root, 'included.sqlite'));
  db.exec('CREATE TABLE pools(pool,statement,stopped);CREATE TABLE attempts(pool,lot,sent,paid)');
  db.run('INSERT INTO pools VALUES(?,?,0)', [
    'pool-a',
    JSON.stringify({ kind: 'openai', org: 'org', lot: 'lot', revision: 1, ...statement }),
  ]);
  db.close();
  return root;
}

async function poll(statement: Record<string, unknown>) {
  const root = fixture(statement);
  const real = Date.now;
  const previous = process.exitCode;
  const reads: { start: number; end: number }[] = [];
  let keys = 0;
  Date.now = () => midnight + hour / 2;
  try {
    const snapshot = await pollCosts(
      root,
      () => {
        keys++;
        return 'fixture-key';
      },
      async (url: URL) => {
        const start = Number(url.searchParams.get('start_time')) * 1000;
        const end = Number(url.searchParams.get('end_time')) * 1000;
        reads.push({ start, end });
        const data: unknown[] = [];
        for (let cursor = start; cursor < end; cursor += day)
          data.push({
            object: 'bucket',
            start_time: cursor / 1000,
            end_time: Math.min(cursor + day, end) / 1000,
            results: [
              { object: 'organization.costs.result', amount: { currency: 'usd', value: '0' } },
            ],
          });
        return new Response(
          JSON.stringify({ object: 'page', has_more: false, next_page: null, data }),
        );
      },
    );
    return { report: snapshot.reports[0]!, reads, keys };
  } finally {
    Date.now = real;
    process.exitCode = previous ?? 0;
    rmSync(root, { recursive: true, force: true });
  }
}

test('a statement window that is not whole UTC days is unavailable without a credential read', async () => {
  for (const [label, issuedAt] of [
    ['just past midnight', midnight - 2 * day + 1],
    ['issued in the current window end', midnight],
    ['older than 31 days', midnight - 32 * day],
    ['missing', undefined],
  ] as const) {
    const { report, reads, keys } = await poll(issuedAt === undefined ? {} : { issuedAt });
    expect({ label, report }).toEqual({
      label,
      report: { poolId: 'pool-a', kind: 'openai', state: 'window_unavailable' },
    });
    expect(keys).toBe(0);
    expect(reads).toHaveLength(0);
  }
});

test('a statement window on whole UTC days is polled from its first full hour', async () => {
  for (const [issuedAt, start] of [
    // Issued within the hour before midnight: the window starts at midnight.
    [midnight - 2 * day - 1, midnight - 2 * day],
    [midnight - 2 * day, midnight - 2 * day],
    // Exactly 31 days is the longest window the poll accepts.
    [midnight - 31 * day, midnight - 31 * day],
  ] as const) {
    const { report, reads, keys } = await poll({ issuedAt });
    expect(report.state).not.toBe('window_unavailable');
    expect(report.state).not.toBe('report_unavailable');
    expect(keys).toBe(1);
    expect(reads[0]).toEqual({ start, end: midnight });
  }
});

test('a missing observations folder leaves the prepaid verdict unknown, not the report', async () => {
  const { report } = await poll({
    issuedAt: midnight - 2 * day,
    excludedPrepaidNanos: '250000000000',
  });
  expect(report).toMatchObject({
    poolId: 'pool-a',
    state: 'aligned',
    costNanos: '0',
    localNanos: '0',
    grant_vs_prepaid: 'unknown',
  });
});
