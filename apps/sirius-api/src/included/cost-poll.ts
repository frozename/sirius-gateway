import { costVariance } from '@sirius/policy/cost-variance';
import { Database } from 'bun:sqlite';
import { lstatSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectCosts } from './cost-report';

export async function pollCosts(
  state: string,
  getKey: (kind: 'openai' | 'anthropic') => string,
  read?: Parameters<typeof collectCosts>[4],
) {
  const dir = lstatSync(state);
  const file = join(state, 'included.sqlite');
  if (!dir.isDirectory() || dir.mode & 0o077 || !lstatSync(file).isFile())
    throw Error('invalid ledger path');
  const db = new Database(file, { readonly: true });
  const hour = 3600000;
  const at = Date.now();
  const end = Math.floor(at / hour) * hour;
  try {
    const pools = db
      .query<
        { pool: string; kind: string; issued: number; lot: string },
        []
      >("SELECT pool,json_extract(statement,'$.kind') kind,json_extract(statement,'$.issuedAt') issued,json_extract(statement,'$.lot') lot FROM pools ORDER BY pool")
      .all();
    const reports = [];
    for (const p of pools) {
      const kind = p.kind;
      if (
        (kind !== 'openai' && kind !== 'anthropic') ||
        pools.filter((x) => x.kind === kind).length !== 1
      )
        throw Error('provider mapping required');
      const base = { poolId: p.pool, kind };
      const start = Math.ceil(p.issued / hour) * hour;
      if (
        !Number.isSafeInteger(start) ||
        start >= end ||
        start % 86400000 !== 0 ||
        end - start > 31 * 86400000
      ) {
        reports.push({ ...base, state: 'window_unavailable' });
        continue;
      }
      let key: string;
      try {
        key = getKey(kind);
        if (!key) throw Error();
      } catch {
        reports.push({ ...base, state: 'credential_unavailable' });
        continue;
      }
      try {
        const report = await collectCosts(kind, start, end, key, read);
        const rows = db
          .query<
            { paid: string | null },
            [string, string, number, number]
          >('SELECT paid FROM attempts WHERE pool=? AND lot=? AND sent>=? AND sent<?')
          .all(p.pool, p.lot, start, end);
        const local = rows.reduce((n, r) => n + BigInt(r.paid ?? 0), 0n);
        const delta = BigInt(report.costNanos) - local;
        const status = costVariance(
          BigInt(report.costNanos),
          local,
          rows.some((r) => r.paid === null),
          report.refreshedAt,
          end,
        );
        reports.push({
          ...report,
          ...base,
          state: status,
          localNanos: local.toString(),
          deltaNanos: delta.toString(),
        });
      } catch {
        reports.push({ ...base, state: 'report_unavailable' });
      }
    }
    const snapshot = { at, advisoryOnly: true, reports };
    const tmp = join(state, 'costs-' + crypto.randomUUID() + '.tmp');
    writeFileSync(tmp, JSON.stringify(snapshot) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(tmp, join(state, 'costs.json'));
    return snapshot;
  } finally {
    db.close();
  }
}
