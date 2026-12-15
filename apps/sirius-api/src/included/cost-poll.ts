import { costVariance } from '@sirius/policy/cost-variance';
import { Database } from 'bun:sqlite';
import { lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectCosts } from './cost-report';

const usd = /^(0|[1-9]\d{0,6})\.\d{2}$/;
const toNanos = (value: string) => String(BigInt(value.replace('.', '')) * 10000000n);
// One cost report interval. An observation older than this is stale and can
// justify no verdict. Slower report cycles may widen it through the
// environment like the other sirius knobs.
const REPORT_INTERVAL_MS = 900000;
function observationMaxAgeMs() {
  const value = Number(process.env.SIRIUS_COST_POLL_MAX_AGE_MS);
  return Number.isSafeInteger(value) && value > 0 ? value : REPORT_INTERVAL_MS;
}
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// Exact names grant-observation.ts writes beside the ledger: the outcomes
// <pool>-<uuid>.rejected and <pool>-<uuid>.refused and the accepted
// <pool>-<sha256>-<uuid>.accepted. The in-flight <pool>-<uuid>.checking is
// deliberately not eligible. Pool ids may contain '-', so the whole name has
// to match; a prefix never proves ownership.
const outcomeNames = (pool: string) =>
  new RegExp(
    '^' +
      pool.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
      '-(?:(?:' +
      uuid +
      ')\\.(?:rejected|refused)|(?:[a-f0-9]{64}-(?:' +
      uuid +
      ')\\.accepted))$',
  );
// Latest prepaid reading for the pool that is fresh and bound to the current
// statement. Read-only; missing, unreadable, unparsable, stale or wrongly
// bound files contribute nothing and leave the verdict unknown. 'accepted'
// covers the pending <pool>.json and the validated .accepted file; 'refused'
// marks .rejected/.refused records, which only ever signal drift.
function observedPrepaid(
  state: string,
  pool: string,
  bound: { org: string | null; lot: string | null; revision: number | null },
  now: number,
  maxAge: number,
): { at: number; nanos: string; accepted: boolean } | null {
  let best: { at: number; nanos: string; accepted: boolean } | null = null;
  let names: string[];
  try {
    names = readdirSync(join(state, 'observations'));
  } catch {
    return null;
  }
  const outcomes = outcomeNames(pool);
  for (const name of names) {
    const pending = name === pool + '.json';
    if (!pending && !outcomes.test(name)) continue;
    const accepted = pending || name.endsWith('.accepted');
    try {
      const o = JSON.parse(readFileSync(join(state, 'observations', name), 'utf8'));
      if (typeof o?.prepaidUSD !== 'string' || !usd.test(o.prepaidUSD)) continue;
      if (typeof o.observedAt !== 'number' || !Number.isSafeInteger(o.observedAt)) continue;
      if (o.observedAt > now || now - o.observedAt > maxAge) continue;
      if (o.pool !== pool) continue;
      if (o.org !== undefined && bound.org !== null && o.org !== bound.org) continue;
      if (o.lot !== undefined && bound.lot !== null && o.lot !== bound.lot) continue;
      if (o.revision !== undefined && bound.revision !== null && o.revision !== bound.revision)
        continue;
      if (
        !best ||
        o.observedAt > best.at ||
        (o.observedAt === best.at && accepted && !best.accepted)
      )
        best = { at: o.observedAt, nanos: toNanos(o.prepaidUSD), accepted };
    } catch {}
  }
  return best;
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
  const maxAge = observationMaxAgeMs();
  const end = Math.floor(at / hour) * hour;
  try {
    const pools = db
      .query<
        {
          pool: string;
          kind: string;
          issued: number;
          lot: string;
          org: string | null;
          revision: number | null;
          excluded: string | null;
        },
        []
      >("SELECT pool,json_extract(statement,'$.kind') kind,json_extract(statement,'$.issuedAt') issued,json_extract(statement,'$.lot') lot,json_extract(statement,'$.org') org,json_extract(statement,'$.revision') revision,json_extract(statement,'$.excludedPrepaidNanos') excluded FROM pools ORDER BY pool")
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
        // reference, without a fresh same-lot observation of its own, or with
        // an observation bound to a different org, lot or revision stays
        // unknown. A mismatched fresh reading drifts, including the
        // .rejected/.refused records capture and consume leave behind.
        let grantVsPrepaid: 'ok' | 'drift' | 'unknown';
        const excluded = p.excluded != null && /^[0-9]+$/.test(String(p.excluded)) ? String(p.excluded) : null;
        const observed = excluded === null ? null : observedPrepaid(state, p.pool, p, at, maxAge);
        grantVsPrepaid =
          excluded === null || observed === null
            ? 'unknown'
            : BigInt(observed.nanos) !== BigInt(excluded)
              ? 'drift'
              : observed.accepted
                ? 'ok'
                : 'unknown';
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
