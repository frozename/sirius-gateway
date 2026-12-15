import { costVariance } from '@sirius/policy/cost-variance';
import { Database } from 'bun:sqlite';
import { lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectCosts } from './cost-report';

const usd = /^(0|[1-9]\d{0,6})\.\d{2}$/;
const toNanos = (value: string) => String(BigInt(value.replace('.', '')) * 10000000n);
// Latest observed prepaid balance in nanos for a pool, from the grant
// observations kept beside the ledger. Read-only; missing, unreadable or
// unparsable observations contribute nothing and leave the verdict unknown.
function observedPrepaid(state: string, pool: string): string | null {
  let best: { at: number; nanos: string } | null = null;
  let names: string[];
  try {
    names = readdirSync(join(state, 'observations'));
  } catch {
    return null;
  }
  for (const name of names) {
    if (name !== pool + '.json' && !name.startsWith(pool + '-')) continue;
    try {
      const o = JSON.parse(readFileSync(join(state, 'observations', name), 'utf8'));
      if (typeof o?.prepaidUSD !== 'string' || !usd.test(o.prepaidUSD)) continue;
      if (typeof o.observedAt !== 'number' || !Number.isSafeInteger(o.observedAt)) continue;
      if (!best || o.observedAt > best.at)
        best = { at: o.observedAt, nanos: toNanos(o.prepaidUSD) };
    } catch {}
  }
  return best?.nanos ?? null;
}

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
        { pool: string; kind: string; issued: number; lot: string; excluded: string | null },
        []
      >("SELECT pool,json_extract(statement,'$.kind') kind,json_extract(statement,'$.issuedAt') issued,json_extract(statement,'$.lot') lot,json_extract(statement,'$.excludedPrepaidNanos') excluded FROM pools ORDER BY pool")
      .all();
    const reports = [];
    const alerts: { pool: string; kind: string; signal: string; at: number }[] = [];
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
        // Advisory grant-versus-prepaid verdict from the observation
        // comparison only. Never infers grant or paid attribution from the
        // cost report and never blocks admission. A pool without a prepaid
        // reference or without an observation stays unknown.
        let grantVsPrepaid: 'ok' | 'drift' | 'unknown';
        const excluded = p.excluded != null && /^[0-9]+$/.test(String(p.excluded)) ? String(p.excluded) : null;
        const observed = excluded === null ? null : observedPrepaid(state, p.pool);
        grantVsPrepaid =
          excluded === null || observed === null
            ? 'unknown'
            : BigInt(observed) === BigInt(excluded)
              ? 'ok'
              : 'drift';
        if (grantVsPrepaid === 'drift') alerts.push({ pool: p.pool, kind, signal: 'grant_vs_prepaid', at });
        reports.push({
          ...report,
          ...base,
          state: status,
          localNanos: local.toString(),
          deltaNanos: delta.toString(),
          grant_vs_prepaid: grantVsPrepaid,
        });
      } catch {
        reports.push({ ...base, state: 'report_unavailable' });
      }
    }
    const snapshot = {
      at,
      advisoryOnly: true,
      reports,
      ...(alerts.length ? { alerts } : {}),
    };
    const tmp = join(state, 'costs-' + crypto.randomUUID() + '.tmp');
    writeFileSync(tmp, JSON.stringify(snapshot) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
    renameSync(tmp, join(state, 'costs.json'));
    if (alerts.length) process.exitCode = 2;
    return snapshot;
  } finally {
    db.close();
  }
}
