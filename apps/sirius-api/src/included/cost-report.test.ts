import { expect, test } from 'bun:test';
import { collectCosts } from './cost-report';
const start = Date.UTC(2026, 11, 12);
const end = start + 3600000;
const openai = (value: string) =>
  new Response(
    `{"object":"page","has_more":false,"next_page":null,"data":[{"object":"bucket","start_time":${start / 1000},"end_time":${end / 1000},"results":[{"object":"organization.costs.result","amount":{"value":${value},"currency":"usd"}}]}]}`,
  );
test('organization USD as decimal tokens without binary currency arithmetic', async () => {
  const report = await collectCosts(
    'openai',
    start,
    end,
    'fixture',
    async (url, init) => {
      expect(url.origin).toBe('https://api.openai.com');
      expect(url.pathname).toBe('/v1/organization/costs');
      expect(init.redirect).toBe('error');
      expect(new Headers(init.headers).get('x-api-key')).toBeNull();
      return openai('0.000000001');
    },
  );
  expect(report.costNanos).toBe('1');
  expect(report.paidNanos).toBeNull();
});
test('analytics cents are before credits', async () => {
  const report = await collectCosts(
    'anthropic',
    start,
    end,
    'fixture',
    async (url, init) => {
      expect(url.pathname).toBe('/v1/organizations/analytics/cost');
      expect(new Headers(init.headers).get('authorization')).toBeNull();
      return Response.json({
        data: [{ cost: { currency: 'USD', amount: '2.843375' } }],
        has_more: false,
        next_page: null,
        data_refreshed_at: new Date(end).toISOString(),
      });
    },
  );
  expect(report.costNanos).toBe('28433750');
  expect(report.paidNanos).toBeNull();
});
test('reject partial, invalid, negative, stale or non-dollar reporting', async () => {
  for (const f of [
    () => openai('-4'),
    () => openai('0.0000000001'),
    () => Response.json({ has_more: true, data: [] }),
    () => new Response('untrusted', { status: 403 }),
    () => Response.json({ data: [], has_more: false }),
  ]) {
    await expect(
      collectCosts('openai', start, end, 'fixture', async () => f()),
    ).rejects.toThrow();
  }
  await expect(
    collectCosts('anthropic', start, end, 'fixture', async () =>
      Response.json({ data: [], has_more: false, data_refreshed_at: null }),
    ),
  ).rejects.toThrow();
});
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pollCosts } from './cost-poll';
test('cost poll cannot grant authority, export keys or update balances', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cost-audit-'));
  const db = new Database(join(root, 'included.sqlite'));
  try {
    const since = Math.floor(Date.now() / 86400000) * 86400000 - 86400000;
    db.exec(
      'CREATE TABLE pools(pool,statement);CREATE TABLE attempts(pool,lot,sent,paid)',
    );
    for (const kind of ['openai', 'anthropic'])
      db.run('INSERT INTO pools VALUES(?,?)', [
        kind,
        JSON.stringify({ kind, issuedAt: since, lot: 'test' }),
      ]);
    db.run("INSERT INTO attempts VALUES('anthropic','test',?,'1000')", [
      since + 60000,
    ]);
    const r = await pollCosts(
      root,
      (kind) => {
        if (kind === 'openai') throw Error('private-key');
        return 'private-key';
      },
      async () =>
        Response.json({
          data: [{ cost: { currency: 'USD', amount: '0.000101' } }],
          has_more: false,
          data_refreshed_at: new Date().toISOString(),
        }),
    );
    expect(r.reports).toContainEqual(
      expect.objectContaining({
        kind: 'anthropic',
        deltaNanos: '10',
        paidNanos: null,
        grantBalanceNanos: null,
        state: 'difference',
      }),
    );
    expect(r.reports).toContainEqual({
      kind: 'openai',
      poolId: 'openai',
      state: 'credential_unavailable',
    });
    expect(readFileSync(join(root, 'costs.json'), 'utf8')).not.toContain(
      'private-key',
    );
    expect(db.query('SELECT paid FROM attempts').get()).toEqual({
      paid: '1000',
    });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
