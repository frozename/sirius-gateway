import { Database } from 'bun:sqlite';
import { z } from 'zod';

export const identifier = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/);
export const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const nanos = z.string().regex(/^(0|[1-9][0-9]{0,15})$/);
const time = z.int().positive();
// The reason the supervision timer records when it stops a pool over a hold
// still unconfirmed after the 120 s threshold.
export const SUPERVISION_STOP = 'unconfirmed after transport deadline';
/**
 * SQL predicate over a history row aliased `h`: a supervision timer stop that
 * a later owner `reinstate` event lists in its `covers`. Only such stops (and
 * operator suspensions) stop blocking conservative authorization.
 */
export const reinstatedStop = (h: string) =>
  `(${h}.action='stop' AND ${h}.detail='${JSON.stringify(SUPERVISION_STOP)}' AND EXISTS (SELECT 1 FROM history r WHERE r.pool=${h}.pool AND r.action='reinstate' AND r.seq>${h}.seq AND EXISTS (SELECT 1 FROM json_each(r.detail,'$.covers') c WHERE c.value=${h}.seq)))`;
export const reinstateInput = z.strictObject({
  reason: z.string().trim().min(1).max(1000),
  proof: hash,
});
export type ReinstateResult =
  | { reinstated: true; covers: number[]; revision: number }
  | { reinstated: false; refused: string };
export const grantSchema = z.strictObject({
  credentialHash: hash,
  poolId: identifier,
  kind: z.enum(['openai', 'anthropic']),
  org: identifier,
  lot: identifier,
  generation: time,
  revision: time,
  issuedAt: time,
  observedAt: time,
  expiresAt: time,
  evidenceUntil: time,
  grantNanos: nanos,
  remainingNanos: nanos,
  limitNanos: nanos,
  marginNanos: nanos,
  externalNanos: nanos,
  proof: hash,
  manifestHash: hash,
  isolated: z.literal(true),
  noPaidLiability: z.literal(true),
  autoRecharge: z.literal(false),
  noPurchasedFunds: z.boolean(),
  excludedPrepaidNanos: nanos.optional(),
  exclusive: z.literal(true),
  pricesConfirmed: z.literal(true),
});
type Grant = z.infer<typeof grantSchema>;
const backgroundWindow = z.strictObject({
  poolId: identifier,
  generation: time,
  statementRevision: time,
  createdAt: time,
  validUntil: time,
  openingNanos: nanos,
  floorNanos: nanos,
});
const reviewPermit = z.strictObject({
  revision: time,
  manifestHash: hash,
  consumer: identifier,
  model: identifier,
  key: hash,
  proof: hash,
  ceiling: nanos,
  until: time,
});
export interface PoolConcurrency {
  maxActive: number;
  conservativeConcurrency: boolean;
}
// The single source for how many holds a pool may carry at once. A
// conservative pool stays single-flight unless its own configuration opts in;
// a reservation can never opt in per call.
export function effectiveSlots(pool?: Partial<PoolConcurrency>, conservative?: boolean) {
  return conservative && !pool?.conservativeConcurrency ? 1 : (pool?.maxActive ?? 1);
}
const singleFlight: PoolConcurrency = { maxActive: 1, conservativeConcurrency: false };
interface Reservation {
  conservative?: boolean;
  project?: string;
  background?: boolean;
  kind: string;
  credentialHash: string;
  poolId: string;
  generation: number;
  consumer: string;
  key: string;
  digest: string;
  cap: bigint;
  limit: bigint;
  manifestHash: string;
  model: string;
}
interface Attempt {
  id: string;
  pool: string;
  lot: string;
  consumer: string;
  cap: string;
  paid: string | null;
  proof: string | null;
}
const min = (...xs: bigint[]) => xs.reduce((a, b) => (a < b ? a : b));
// The native transport has a 90s hard timeout. Keep a separate posting guard.
const guard = 3600000;
const fresh = (g: Grant, now: number) =>
  now >= g.observedAt && now + 120000 < g.evidenceUntil && now + guard < g.expiresAt;
const lotPermission = z.strictObject({
  org: identifier,
  lot: identifier,
  generation: time,
  revision: time,
  manifestHash: hash,
  statementProof: hash,
  expiresAt: time,
  remainingNanos: nanos,
  excludedPrepaidNanos: nanos,
  extraSpendNanos: z.literal('0'),
  monthlyNanos: nanos,
});
function matchesLot(g: Grant, p: z.infer<typeof lotPermission>) {
  return (
    p.org === g.org &&
    p.lot === g.lot &&
    p.generation === g.generation &&
    p.revision === g.revision &&
    p.manifestHash === g.manifestHash &&
    p.statementProof === g.proof &&
    p.expiresAt === g.expiresAt &&
    p.remainingNanos === g.remainingNanos &&
    p.excludedPrepaidNanos === (g.excludedPrepaidNanos ?? '0') &&
    BigInt(g.grantNanos) <= BigInt(p.monthlyNanos)
  );
}
const migration = `
 CREATE TABLE IF NOT EXISTS history (
  seq INTEGER PRIMARY KEY, pool TEXT NOT NULL, action TEXT NOT NULL,
  at INTEGER NOT NULL, detail TEXT NOT NULL
 );
 CREATE TABLE IF NOT EXISTS pools (
  pool TEXT PRIMARY KEY, statement TEXT NOT NULL, stopped INTEGER NOT NULL
 );
 CREATE TABLE IF NOT EXISTS lots (
  kind TEXT NOT NULL, org TEXT NOT NULL, lot TEXT NOT NULL, pool TEXT NOT NULL,
  PRIMARY KEY(kind,org,lot), UNIQUE(pool,lot)
 );
 CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY, pool TEXT NOT NULL, lot TEXT NOT NULL, consumer TEXT NOT NULL,
  request TEXT NOT NULL, model TEXT NOT NULL, digest TEXT NOT NULL,
  cap TEXT NOT NULL, paid TEXT, proof TEXT, sent INTEGER NOT NULL,
  UNIQUE(consumer,request), FOREIGN KEY(pool,lot) REFERENCES lots(pool,lot)
 );
 CREATE INDEX IF NOT EXISTS by_lot ON attempts(pool,lot);
 PRAGMA user_version=1;`;

export class Ledger {
  private db: Database;
  constructor(path: string, initialize = false) {
    this.db = new Database(path, { create: initialize, readwrite: true, strict: true });
    try {
      this.db.exec('PRAGMA busy_timeout=50; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;');
      const { user_version } = this.db
        .query<{ user_version: number }, []>('PRAGMA user_version')
        .get()!;
      if (user_version === 0 && initialize) {
        this.db.exec('PRAGMA journal_mode=WAL;');
        this.db.transaction(() => this.db.exec(migration)).immediate();
      } else if (user_version !== 1) throw Error('unrecognized credit ledger');
    } catch (err) {
      this.db.close();
      throw err;
    }
  }
  close() {
    this.db.close();
  }
  private event(pool: string, action: string, detail: unknown) {
    this.db.run('INSERT INTO history(pool,action,at,detail) VALUES (?,?,?,?)', [
      pool,
      action,
      Date.now(),
      JSON.stringify(detail),
    ]);
  }
  private current(pool: string) {
    const row = this.db
      .query<{ statement: string; stopped: number }, [string]>('SELECT * FROM pools WHERE pool=?')
      .get(pool);
    if (row)
      return { grant: grantSchema.parse(JSON.parse(row.statement)), stopped: row.stopped !== 0 };
  }
  private stop(pool: string, reason: string) {
    this.db.run('UPDATE pools SET stopped=1 WHERE pool=?', [pool]);
    this.event(pool, 'stop', reason);
  }
  reconcile(pool: string, raw: unknown) {
    const parsed = z
      .strictObject({
        org: identifier,
        lot: identifier,
        revision: time,
        observedAt: time,
        remainingNanos: nanos,
        paidDeltaNanos: nanos,
        excludedPrepaidNanos: nanos.optional(),
        externalNanos: nanos,
        proof: hash,
      })
      .safeParse(raw);
    if (!parsed.success) return false;
    const r = parsed.data;
    return this.db
      .transaction(() => {
        const g = this.current(pool)?.grant;
        if (!g || g.org !== r.org || g.lot !== r.lot) return false;
        const reject = (reason: string) => {
          this.event(pool, 'variance', r);
          this.stop(pool, reason);
          return false;
        };
        if (r.paidDeltaNanos !== '0') return reject('paid liability reported');
        if (r.revision !== g.revision || r.observedAt < g.observedAt || r.observedAt > Date.now())
          return false;
        if (r.excludedPrepaidNanos !== g.excludedPrepaidNanos)
          return reject('excluded prepaid balance changed');
        const totals = this.totals(g);
        if (totals.active !== 0) return false;
        const last = this.db
          .query<
            { at: number },
            [string]
          >("SELECT at FROM history WHERE pool=? AND action='settled' ORDER BY seq DESC LIMIT 1")
          .get(pool);
        if (last && last.at > r.observedAt) return false;
        // First evidence may already reflect consumption before enrollment.
        const opening = this.opening(g);
        if (!opening) return reject('missing opening statement');
        if (r.externalNanos !== opening.externalNanos || g.externalNanos !== opening.externalNanos)
          return reject('exclusive access changed');
        if (
          BigInt(r.remainingNanos) > BigInt(g.remainingNanos) ||
          BigInt(r.remainingNanos) + totals.spent !== BigInt(opening.remainingNanos)
        )
          return reject('statement variance');
        const previous = this.db
          .query<
            { detail: string },
            [string, string]
          >("SELECT detail FROM history WHERE pool=? AND action='reconciled' AND json_extract(detail,'$.lot')=? ORDER BY seq DESC LIMIT 1")
          .get(pool, g.lot);
        if (previous) {
          if (previous.detail === JSON.stringify(r)) return true;
          if (JSON.parse(previous.detail).observedAt >= r.observedAt) return false;
        }
        if (
          this.db
            .query(
              "SELECT 1 FROM history WHERE pool=? AND action='reconciled' AND json_extract(detail,'$.proof')=?",
            )
            .get(pool, r.proof)
        )
          return false;
        this.event(pool, 'reconciled', r);
        return true;
      })
      .immediate();
  }
  suspend(pool: string) {
    return this.db
      .transaction(() => {
        if (!this.current(pool)) return false;
        this.stop(pool, 'operator');
        return true;
      })
      .immediate();
  }
  importGrant(raw: unknown) {
    const parsed = grantSchema.safeParse(raw);
    if (!parsed.success) return false;
    const g = parsed.data;
    // The provider can hold older funds. No part of this balance can fund a reservation.
    if (
      g.noPurchasedFunds
        ? g.excludedPrepaidNanos !== undefined
        : g.kind !== 'anthropic' || BigInt(g.excludedPrepaidNanos ?? '0') === 0n
    )
      return false;
    return this.db
      .transaction(() => {
        const now = Date.now();
        const prev = this.current(g.poolId);
        const old = prev?.grant;
        if (
          !fresh(g, now) ||
          g.issuedAt > g.observedAt ||
          g.evidenceUntil - g.observedAt > 86400000 ||
          BigInt(g.grantNanos) < BigInt(g.remainingNanos) + BigInt(g.externalNanos) ||
          BigInt(g.marginNanos) <= 0n ||
          BigInt(g.limitNanos) <= 0n ||
          BigInt(g.limitNanos) > BigInt(g.grantNanos)
        )
          return false;
        if (old) {
          if (
            old.kind !== g.kind ||
            old.org !== g.org ||
            old.revision >= g.revision ||
            old.generation > g.generation ||
            old.observedAt >= g.observedAt ||
            (old.generation === g.generation && old.manifestHash !== g.manifestHash)
          )
            return false;
          if (g.lot === old.lot) {
            if (
              g.excludedPrepaidNanos !== old.excludedPrepaidNanos ||
              g.issuedAt !== old.issuedAt ||
              g.expiresAt !== old.expiresAt ||
              g.grantNanos !== old.grantNanos ||
              BigInt(g.externalNanos) < BigInt(old.externalNanos) ||
              BigInt(g.remainingNanos) > BigInt(old.remainingNanos)
            )
              return false;
          } else {
            const prior = this.totals(old);
            if (g.issuedAt < old.expiresAt || prior.active > 0) return false;
            // Reconciliation only accepts the current lot. Keep it addressable until closed.
            if (prior.spent > 0n && !this.audit(old.poolId).reconciled) return false;
          }
        }
        if (!old || old.lot !== g.lot) {
          if (
            this.db.run('INSERT OR IGNORE INTO lots(kind,org,lot,pool) VALUES (?,?,?,?)', [
              g.kind,
              g.org,
              g.lot,
              g.poolId,
            ]).changes !== 1
          )
            return false;
        }
        this.db.run('INSERT OR REPLACE INTO pools(pool,statement,stopped) VALUES (?,?,?)', [
          g.poolId,
          JSON.stringify(g),
          prev?.stopped ? 1 : 0,
        ]);
        this.event(g.poolId, 'statement', g);
        return true;
      })
      .immediate();
  }
  private opening(g: Grant) {
    const pool = g.poolId;
    const baseline = this.db
      .query<
        { detail: string },
        [string, string]
      >("SELECT detail FROM history WHERE pool=? AND action='statement' AND json_extract(detail,'$.lot')=? ORDER BY seq LIMIT 1")
      .get(pool, g.lot);
    return baseline ? grantSchema.parse(JSON.parse(baseline.detail)) : null;
  }
  private totals(g: Grant, consumer?: string) {
    let held = 0n,
      spent = 0n,
      used = 0n,
      active = 0;
    for (const a of this.db
      .query<Attempt, [string, string]>('SELECT * FROM attempts WHERE pool=? AND lot=?')
      .iterate(g.poolId, g.lot)) {
      if (a.paid === null) {
        held += BigInt(a.cap);
        active++;
      } else spent += BigInt(a.paid);
      if (a.consumer === consumer) used += BigInt(a.paid ?? a.cap);
    }
    // A dashboard cut cannot prove which requests it includes. Apply it as a
    // second ceiling and conservatively count every local debit against both.
    const usable =
      min(
        BigInt(g.limitNanos),
        min(BigInt(g.remainingNanos), BigInt(g.grantNanos) - BigInt(g.externalNanos)) -
          BigInt(g.marginNanos),
      ) -
      held -
      spent;
    return { held, spent, used, active, usable };
  }
  private window(pool: string) {
    const row = this.db
      .query<
        { detail: string },
        [string]
      >("SELECT detail FROM history WHERE pool=? AND action='window' ORDER BY seq DESC LIMIT 1")
      .get(pool);
    return row ? backgroundWindow.parse(JSON.parse(row.detail)) : undefined;
  }
  private backgroundFree(g: Grant, usable: bigint) {
    const w = this.window(g.poolId);
    const now = Date.now();
    if (
      !w ||
      w.statementRevision !== g.revision ||
      w.generation !== g.generation ||
      w.validUntil <= now ||
      w.createdAt > now
    )
      return 0n;
    return min(usable, BigInt(w.openingNanos)) - BigInt(w.floorNanos);
  }
  schedule(raw: unknown) {
    const parsed = backgroundWindow.safeParse(raw);
    if (!parsed.success) return false;
    const w = parsed.data;
    return this.db
      .transaction(() => {
        const now = Date.now();
        const current = this.current(w.poolId);
        if (!current || current.stopped) return false;
        const g = current.grant;
        const previous = this.window(w.poolId);
        const { usable, active } = this.totals(g);
        if (
          !fresh(g, now) ||
          g.generation !== w.generation ||
          g.revision !== w.statementRevision ||
          active ||
          BigInt(w.openingNanos) !== usable ||
          BigInt(w.floorNanos) >= usable ||
          w.createdAt < g.observedAt ||
          w.createdAt > now ||
          w.validUntil <= now ||
          w.validUntil >
            Math.min(w.createdAt + 300000, g.evidenceUntil - 120000, g.expiresAt - guard) ||
          (previous && previous.createdAt >= w.createdAt)
        )
          return false;
        const matched = this.db
          .query(
            "SELECT 1 FROM history WHERE pool=? AND action='reconciled' AND json_extract(detail,'$.revision')=? AND json_extract(detail,'$.observedAt')<=?",
          )
          .get(g.poolId, g.revision, w.createdAt);
        if (!matched) return false;
        this.event(g.poolId, 'window', w);
        return true;
      })
      .immediate();
  }
  status(
    pool: string,
    generation?: number,
    manifestHash?: string,
    kind?: string,
    credentialHash?: string,
    quota?: {
      conservative?: boolean;
      consumer: string;
      limit: bigint;
      background?: boolean;
    } & Partial<PoolConcurrency>,
  ) {
    return this.db.transaction(() => {
      const current = this.current(pool);
      if (!current)
        return {
          available: false,
          usableNanos: '0',
          spentNanos: '0',
          heldNanos: '0',
          externalNanos: '0',
          marginNanos: '0',
          grantNanos: '0',
          expiresAt: 0,
          evidenceUntil: 0,
        };
      const g = !quota || quota.conservative ? this.admission(current.grant) : current.grant;
      const { held, spent, usable: free, used, active } = this.totals(g, quota?.consumer);
      const eligible = quota?.background ? this.backgroundFree(g, free) : free;
      const usable = quota ? min(eligible, quota.limit - used) : free;
      const report = this.audit(pool);
      const slots = effectiveSlots(quota, quota?.conservative);
      const available =
        (!quota ||
          (quota.conservative
            ? this.permitted(g)
            : !this.permitted(g) && (spent === 0n || report.reconciled))) &&
        active < slots &&
        !current.stopped &&
        fresh(g, Date.now()) &&
        usable > 0n &&
        (generation === undefined ||
          (generation === g.generation &&
            manifestHash === g.manifestHash &&
            g.kind === kind &&
            g.credentialHash === credentialHash));
      return {
        ...(!quota && 'expectedRemainingNanos' in report
          ? {
              reconciliation: {
                expectedRemainingNanos: report.expectedRemainingNanos,
                reportedPaidNanos: report.reportedPaidNanos,
                reconciled: report.reconciled,
              },
            }
          : {}),
        available,
        statementRevision: g.revision,
        expiresAt: g.expiresAt,
        evidenceUntil: g.evidenceUntil,
        grantNanos: g.grantNanos,
        externalNanos: g.externalNanos,
        marginNanos: g.marginNanos,
        usableNanos: available ? String(usable) : '0',
        heldNanos: String(held),
        spentNanos: String(spent),
      };
    })();
  }
  // Keep the observed statement immutable. An operator can accept a finite
  // spend window for this revision without asserting a new provider reading.
  authorizeLot(pool: string, raw: unknown) {
    const parsed = lotPermission.safeParse(raw);
    if (!parsed.success) return false;
    const p = parsed.data;
    return this.db
      .transaction(() => {
        const current = this.current(pool);
        if (!current || current.stopped) return false;
        const g = current.grant;
        const now = Date.now();
        if (
          !matchesLot(g, p) ||
          !this.permitted(g) ||
          !fresh(g, now) ||
          g.expiresAt <= g.evidenceUntil ||
          g.expiresAt - now > 32 * 86400000 ||
          this.db
            .query(
              "SELECT 1 FROM history WHERE pool=? AND action='lot-authorized' AND json_extract(detail,'$.revision')=?",
            )
            .get(pool, g.revision)
        )
          return false;
        const t = this.totals(g);
        if (
          t.active ||
          t.usable <= 0n ||
          BigInt(g.marginNanos) < 5010000000n ||
          (BigInt(g.marginNanos) - 10000000n) * 10n < BigInt(g.grantNanos)
        )
          return false;
        this.event(pool, 'lot-authorized', p);
        return true;
      })
      .immediate();
  }
  revokeLot(pool: string, revision: number) {
    return this.db
      .transaction(() => {
        const g = this.current(pool)?.grant;
        if (!g || g.revision !== revision || !this.lotApproval(g)) return false;
        this.event(pool, 'lot-revoked', { revision });
        return true;
      })
      .immediate();
  }
  private lotApproval(g: Grant) {
    const last = this.db
      .query<
        { action: string; at: number; detail: string },
        [string]
      >("SELECT action,at,detail FROM history WHERE pool=? AND action IN ('lot-authorized','lot-revoked','statement','conservative','variance','resume','stop') ORDER BY seq DESC LIMIT 1")
      .get(g.poolId);
    if (last?.action !== 'lot-authorized' || last.at > Date.now() || !fresh(g, last.at)) return;
    const p = lotPermission.parse(JSON.parse(last.detail));
    return matchesLot(g, p) && this.permitted(g) ? p : undefined;
  }
  private admission(g: Grant): Grant {
    return this.lotApproval(g) ? { ...g, evidenceUntil: g.expiresAt } : g;
  }
  lotStatus(pool: string) {
    return this.db.transaction(() => {
      const g = this.current(pool)?.grant;
      if (!g) return null;
      const p = this.lotApproval(g);
      return {
        revision: g.revision,
        observedAt: g.observedAt,
        observationUntil: g.evidenceUntil,
        basis: p ? 'current-grant' : 'observation',
        monthlyNanos: p?.monthlyNanos ?? null,
        cutoff: Math.min(g.expiresAt - guard, (p ? g.expiresAt : g.evidenceUntil) - 120000),
      };
    })();
  }
  private permitted(g: Grant) {
    const event = this.db
      .query<
        { action: string; detail: string },
        [string]
      >("SELECT action,detail FROM history WHERE pool=? AND action IN ('statement','conservative','resume','variance','stop') ORDER BY seq DESC LIMIT 1")
      .get(g.poolId);
    if (event?.action !== 'conservative') return false;
    const permit = JSON.parse(event.detail);
    return permit.revision === g.revision && permit.manifestHash === g.manifestHash;
  }
  // A rounded dashboard can renew freshness for the same grant only. It
  // cannot prove a paid delta, roll the lot or remove an unresolved hold.
  refreshConservative(pool: string, raw: unknown) {
    const parsed = z
      .strictObject({
        revision: time,
        lot: identifier,
        org: identifier,
        observedAt: time,
        remainingNanos: nanos,
        manifestHash: hash,
        proof: hash,
        excludedPrepaidNanos: nanos.optional(),
        autoRecharge: z.literal(false),
        exclusive: z.literal(true),
        pricesConfirmed: z.literal(true),
      })
      .safeParse(raw);
    if (!parsed.success) return false;
    const r = parsed.data;
    return this.db
      .transaction(() => {
        const cur = this.current(pool);
        if (!cur || cur.stopped || !this.permitted(cur.grant)) return false;
        const g = cur.grant;
        if (
          g.revision !== r.revision ||
          g.org !== r.org ||
          g.lot !== r.lot ||
          g.manifestHash !== r.manifestHash ||
          r.observedAt <= g.observedAt ||
          r.observedAt > Date.now() ||
          r.observedAt < Date.now() - 900000 ||
          r.proof === g.proof ||
          this.db
            .query(
              "SELECT 1 FROM history WHERE pool=? AND action='statement' AND json_extract(detail,'$.proof')=?",
            )
            .get(pool, r.proof)
        )
          return false;
        const t = this.totals(g);
        if (
          t.active ||
          this.db
            .query("SELECT 1 FROM history WHERE pool=? AND action='settled' AND at>?")
            .get(pool, r.observedAt)
        )
          return false;
        const opening = this.opening(g);
        const remaining = BigInt(r.remainingNanos);
        if (
          !opening ||
          r.excludedPrepaidNanos !== g.excludedPrepaidNanos ||
          remaining > BigInt(g.remainingNanos) ||
          remaining + t.spent + 10000000n < BigInt(opening.remainingNanos)
        ) {
          this.event(pool, 'variance', r);
          this.stop(pool, 'rounded observation variance');
          return false;
        }
        const next = {
          ...g,
          ...r,
          revision: g.revision + 1,
          evidenceUntil: r.observedAt + 86400000,
        };
        if (!this.importGrant(next)) return false;
        if (
          !this.authorizeConservative(pool, {
            revision: next.revision,
            manifestHash: g.manifestHash,
            proof: r.proof,
          })
        )
          throw Error('observation rejected');
        return true;
      })
      .immediate();
  }
  authorizeConservative(pool: string, raw: unknown) {
    const parsed = z
      .strictObject({ revision: time, manifestHash: hash, proof: hash })
      .safeParse(raw);
    if (!parsed.success) return false;
    const permit = parsed.data;
    return this.db
      .transaction(() => {
        const g = this.current(pool)?.grant;
        if (
          !g ||
          g.revision !== permit.revision ||
          g.manifestHash !== permit.manifestHash ||
          !fresh(g, Date.now()) ||
          BigInt(g.marginNanos) < 5010000000n ||
          (BigInt(g.marginNanos) - 10000000n) * 10n < BigInt(g.grantNanos)
        )
          return false;
        const last = this.db
          .query<
            { action: string; detail: string },
            [string]
          >('SELECT action,detail FROM history WHERE pool=? ORDER BY seq DESC LIMIT 1')
          .get(pool);
        // An owner reinstate for this very statement may sit between the
        // statement and the authorization; it never authorizes by itself.
        const reinstatedFor =
          last?.action === 'reinstate' && JSON.parse(last.detail).revision === g.revision;
        if (
          (last?.action !== 'statement' && !reinstatedFor) ||
          this.db
            .query(
              `SELECT 1 FROM history h WHERE h.pool=? AND (h.action='variance' OR (h.action='stop' AND (h.at>? OR NOT (h.detail=? OR ${reinstatedStop('h')}))) OR (h.action='conservative' AND json_extract(h.detail,'$.proof')=?))`,
            )
            .get(pool, g.observedAt, JSON.stringify('operator'), permit.proof)
        )
          return false;
        const opening = this.opening(g);
        const t = this.totals(g);
        if (
          !opening ||
          t.active ||
          t.usable <= 0n ||
          g.externalNanos !== opening.externalNanos ||
          BigInt(g.remainingNanos) + t.spent + 10000000n < BigInt(opening.remainingNanos)
        )
          return false;
        this.db.run('UPDATE pools SET stopped=0 WHERE pool=?', [pool]);
        this.event(pool, 'conservative', permit);
        return true;
      })
      .immediate();
  }
  // A separate public review does not authorize general dispatch or mark the prior bill reconciled.
  authorizeReview(pool: string, raw: unknown) {
    const parsed = reviewPermit.safeParse(raw);
    if (!parsed.success) return false;
    const p = parsed.data;
    return this.db
      .transaction(() => {
        const cur = this.current(pool);
        const now = Date.now();
        if (
          !cur?.stopped ||
          p.revision !== cur.grant.revision ||
          p.manifestHash !== cur.grant.manifestHash ||
          !fresh(cur.grant, now) ||
          p.until <= now ||
          p.until > Math.min(now + 900000, cur.grant.evidenceUntil) ||
          BigInt(p.ceiling) <= 0n ||
          BigInt(p.ceiling) > 1000000000n
        )
          return false;
        const totals = this.totals(cur.grant);
        if (totals.active || BigInt(p.ceiling) > totals.usable) return false;
        const last = this.db
          .query<
            { action: string },
            [string]
          >("SELECT action FROM history WHERE pool=? AND action!='statement' ORDER BY seq DESC LIMIT 1")
          .get(pool);
        if (
          last?.action !== 'stop' ||
          this.db
            .query(
              `SELECT 1 FROM history WHERE pool=? AND (
          (action='stop' AND detail!=?) OR action='variance' OR
          (action='review' AND (json_extract(detail,'$.proof')=? OR json_extract(detail,'$.key')=?)))`,
            )
            .get(pool, JSON.stringify('operator'), p.proof, p.key)
        )
          return false;
        this.event(pool, 'review', p);
        return true;
      })
      .immediate();
  }
  private matchesReview(r: Reservation, g: Grant) {
    if (r.background) return false;
    const last = this.db
      .query<
        { action: string; detail: string },
        [string]
      >('SELECT action,detail FROM history WHERE pool=? ORDER BY seq DESC LIMIT 1')
      .get(r.poolId);
    if (last?.action !== 'review') return false;
    const p = reviewPermit.parse(JSON.parse(last.detail));
    return (
      p.until > Date.now() &&
      p.revision === g.revision &&
      p.consumer === r.consumer &&
      p.model === r.model &&
      p.key === r.key &&
      p.manifestHash === r.manifestHash &&
      r.cap <= BigInt(p.ceiling)
    );
  }
  // A committed attempt is the send intent. There is no automatic lease
  // release: process death even one instruction later leaves a durable hold.
  reserve(r: Reservation, pool: PoolConcurrency = singleFlight): string | null {
    return this.db
      .transaction(() => {
        const cur = this.current(r.poolId);
        if (
          !cur ||
          cur.grant.kind !== r.kind ||
          cur.grant.credentialHash !== r.credentialHash ||
          (cur.stopped && !this.matchesReview(r, cur.grant)) ||
          r.cap <= 0n ||
          r.generation !== cur.grant.generation ||
          cur.grant.manifestHash !== r.manifestHash
        )
          return null;
        const g = r.conservative ? this.admission(cur.grant) : cur.grant;
        const { usable, used, active } = this.totals(g, r.consumer);
        if (
          !fresh(g, Date.now()) ||
          !!r.conservative !== this.permitted(g) ||
          (r.conservative && r.background) ||
          active >= effectiveSlots(pool, r.conservative) ||
          r.cap > usable ||
          (r.background && r.cap > this.backgroundFree(g, usable)) ||
          used + r.cap > r.limit
        )
          return null;
        const id = crypto.randomUUID();
        const insert = this.db.run(
          `INSERT INTO attempts(id,pool,lot,consumer,request,model,digest,cap,sent)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(consumer,request) DO NOTHING`,
          [id, r.poolId, g.lot, r.consumer, r.key, r.model, r.digest, String(r.cap), Date.now()],
        );
        if (insert.changes !== 1) return null;
        this.event(r.poolId, 'intent', {
          id,
          ...r,
          cap: String(r.cap),
          limit: String(r.limit),
        });
        return id;
      })
      .immediate();
  }
  resolveHeld(pool: string, id: string, actual: bigint, proof: string) {
    return this.db
      .transaction(() => {
        if (
          !this.current(pool)?.stopped ||
          !this.db
            .query('SELECT 1 FROM attempts WHERE pool=? AND id=? AND paid IS NULL')
            .get(pool, id)
        )
          return false;
        this.event(pool, 'operator-resolution', { id, proof });
        return this.settle(id, actual, proof);
      })
      .immediate();
  }
  settle(id: string, actual: bigint, proof: string) {
    if (actual < 0n || !hash.safeParse(proof).success) return false;
    return this.db
      .transaction(() => {
        const a = this.db.query<Attempt, [string]>('SELECT * FROM attempts WHERE id=?').get(id);
        if (!a) return false;
        if (a.paid !== null) {
          if (a.paid === String(actual) && a.proof === proof) return actual <= BigInt(a.cap);
          this.stop(a.pool, 'conflicting settlement');
          return false;
        }
        this.db.run('UPDATE attempts SET paid=?,proof=? WHERE id=?', [String(actual), proof, id]);
        this.event(a.pool, 'settled', { id, actual: String(actual), proof });
        if (actual > BigInt(a.cap)) {
          this.stop(a.pool, 'bound exceeded');
          return false;
        }
        return true;
      })
      .immediate();
  }
  resume(pool: string, revision: number, proof: string) {
    if (!hash.safeParse(proof).success) return false;
    return this.db
      .transaction(() => {
        const current = this.current(pool);
        if (
          !current?.stopped ||
          current.grant.revision !== revision ||
          !fresh(current.grant, Date.now())
        )
          return false;
        const lastStop = this.db
          .query<
            { seq: number; at: number },
            [string]
          >("SELECT seq,at FROM history WHERE pool=? AND action='stop' ORDER BY seq DESC LIMIT 1")
          .get(pool);
        if (
          !lastStop ||
          current.grant.observedAt < lastStop.at ||
          !this.db
            .query(
              "SELECT 1 FROM history WHERE pool=? AND action='reconciled' AND seq>? AND json_extract(detail,'$.revision')=?",
            )
            .get(pool, lastStop.seq, revision) ||
          !this.db
            .query("SELECT 1 FROM history WHERE pool=? AND action='statement' AND seq>?")
            .get(pool, lastStop.seq) ||
          this.totals(current.grant).active > 0
        )
          return false;
        this.db.run('UPDATE pools SET stopped=0 WHERE pool=?', [pool]);
        this.event(pool, 'resume', { revision, proof });
        return true;
      })
      .immediate();
  }
  /**
   * Owner reinstatement of a pool stopped by the supervision timer. It records
   * an auditable event that lets a later authorize-conservative treat the
   * covered timer stops as cleared; it never authorizes by itself. Every
   * other stop kind, and any variance, stays permanently blocking.
   */
  reinstate(pool: string, raw: unknown): ReinstateResult {
    const refuse = (refused: string): ReinstateResult => ({ reinstated: false, refused });
    const parsed = reinstateInput.safeParse(raw);
    if (!parsed.success)
      return refuse('stdin must be {"reason": non-empty string, "proof": sha256 hex}');
    const { reason, proof } = parsed.data;
    return this.db
      .transaction((): ReinstateResult => {
        const cur = this.current(pool);
        if (!cur) return refuse('unknown pool');
        if (!cur.stopped) return refuse('pool is not stopped');
        type Row = { seq: number; at: number; action: string; detail: string };
        const variance = this.db
          .query<Row, [string]>(
            "SELECT seq,at,action,detail FROM history WHERE pool=? AND action='variance' ORDER BY seq LIMIT 1",
          )
          .get(pool);
        if (variance) return refuse(`variance #${variance.seq} is permanently non-reinstatable`);
        const operator = JSON.stringify('operator');
        const timer = JSON.stringify(SUPERVISION_STOP);
        // Any stop not already cleared, anywhere in the pool's history.
        const blocking = this.db
          .query<Row, [string, string, string]>(
            `SELECT h.seq,h.at,h.action,h.detail FROM history h WHERE h.pool=? AND h.action='stop'
             AND h.detail!=? AND h.detail!=? AND NOT ${reinstatedStop('h')} ORDER BY h.seq LIMIT 1`,
          )
          .get(pool, operator, timer);
        if (blocking) {
          const d = JSON.parse(blocking.detail);
          const label = typeof d === 'string' ? d : d && d.restore ? 'restore' : blocking.detail;
          return refuse(`stop #${blocking.seq} (${label}) is permanently non-reinstatable`);
        }
        const lastAuth =
          this.db
            .query<{ seq: number }, [string]>(
              "SELECT seq FROM history WHERE pool=? AND action='conservative' ORDER BY seq DESC LIMIT 1",
            )
            .get(pool)?.seq ?? 0;
        const stops = this.db
          .query<Row, [string, number]>(
            "SELECT seq,at,action,detail FROM history WHERE pool=? AND action='stop' AND seq>? ORDER BY seq",
          )
          .all(pool, lastAuth);
        // Fail closed on anything other than the two stop kinds this covers.
        const odd = stops.find((s) => s.detail !== operator && s.detail !== timer);
        if (odd) return refuse(`stop #${odd.seq} is permanently non-reinstatable`);
        const timed = stops.filter((s) => s.detail === timer);
        // Timer stops before the last authorization are already covered.
        const uncovered = this.db
          .query<{ seq: number }, [string, string, number]>(
            `SELECT h.seq FROM history h WHERE h.pool=? AND h.action='stop' AND h.detail=? AND h.seq<=? AND NOT ${reinstatedStop('h')} LIMIT 1`,
          )
          .get(pool, timer, lastAuth);
        if (uncovered)
          return refuse(`stop #${uncovered.seq} predates the last authorization and is uncovered`);
        if (!timed.length)
          return refuse(
            'no supervision stop since the last authorization; authorize-conservative applies directly',
          );
        // A second reinstate before authorization would only add audit noise.
        const pending = this.db
          .query<{ n: number }, [string, string, number]>(
            `SELECT count(*) AS n FROM history h WHERE h.pool=? AND h.action='stop' AND h.detail=? AND h.seq>? AND NOT ${reinstatedStop('h')}`,
          )
          .get(pool, timer, lastAuth)!.n;
        if (!pending)
          return refuse(
            'every supervision stop since the last authorization is already reinstated; run authorize-conservative',
          );
        const open = this.db
          .query<{ n: number }, [string]>(
            'SELECT count(*) AS n FROM attempts WHERE pool=? AND paid IS NULL',
          )
          .get(pool)!.n;
        if (open) return refuse(`${open} open attempt(s); resolve every hold first`);
        // Every hold open when the timer stopped must have been resolved by the
        // owner through resolve with proof, not by a late settlement.
        for (const s of timed) {
          const held = this.db
            .query<{ id: string }, [string, number, number]>(
              `SELECT json_extract(i.detail,'$.id') AS id FROM history i WHERE i.pool=? AND i.action='intent' AND i.seq<?
               AND NOT EXISTS (SELECT 1 FROM history t WHERE t.pool=i.pool AND t.action='settled' AND t.seq<? AND json_extract(t.detail,'$.id')=json_extract(i.detail,'$.id'))`,
            )
            .all(pool, s.seq, s.seq);
          for (const { id } of held) {
            if (
              !this.db
                .query(
                  "SELECT 1 FROM history WHERE pool=? AND action='operator-resolution' AND seq>? AND json_extract(detail,'$.id')=?",
                )
                .get(pool, s.seq, id)
            )
              return refuse(`hold ${id} open at stop #${s.seq} was not resolved through resolve`);
          }
        }
        const latestStop = stops[stops.length - 1]!;
        const statement = this.db
          .query<{ seq: number; detail: string }, [string]>(
            "SELECT seq,detail FROM history WHERE pool=? AND action='statement' ORDER BY seq DESC LIMIT 1",
          )
          .get(pool);
        const before = this.db
          .query<{ detail: string }, [string, number]>(
            "SELECT detail FROM history WHERE pool=? AND action='statement' AND seq<? ORDER BY seq DESC LIMIT 1",
          )
          .get(pool, latestStop.seq);
        if (!statement || !before || statement.seq < latestStop.seq)
          return refuse(`no statement imported after stop #${latestStop.seq}`);
        // As authorize-conservative requires, the fresh statement must be the
        // newest event: observed after every resolution and settlement, so its
        // remaining+spent check sees the final liability of the resolved holds.
        const newest = this.db
          .query<{ seq: number }, [string]>(
            'SELECT seq FROM history WHERE pool=? ORDER BY seq DESC LIMIT 1',
          )
          .get(pool)!.seq;
        if (statement.seq !== newest)
          return refuse(
            `history changed after statement #${statement.seq}; resolve every hold, then import a fresh statement`,
          );
        const g = cur.grant;
        const prior = grantSchema.parse(JSON.parse(before.detail));
        if (
          g.revision <= prior.revision ||
          g.generation !== prior.generation ||
          g.manifestHash !== prior.manifestHash
        )
          return refuse(
            'the fresh statement needs a higher revision and the same generation and manifestHash',
          );
        if (g.observedAt < latestStop.at)
          return refuse(`the fresh statement was observed before stop #${latestStop.seq}`);
        if (
          this.db
            .query(
              "SELECT 1 FROM history WHERE pool=? AND action='reinstate' AND json_extract(detail,'$.proof')=?",
            )
            .get(pool, proof)
        )
          return refuse('proof already used by an earlier reinstate');
        const covers = stops.map((s) => s.seq);
        this.event(pool, 'reinstate', {
          reason,
          proof,
          covers,
          stops: stops.map((s) => ({ seq: s.seq, at: s.at, reason: JSON.parse(s.detail) })),
          revision: g.revision,
          at: Date.now(),
        });
        return { reinstated: true, covers, revision: g.revision };
      })
      .immediate();
  }
  unused(consumer: string, key: string) {
    return !this.db
      .query('SELECT 1 FROM attempts WHERE consumer=? AND request=?')
      .get(consumer, key);
  }
  audit(pool: string) {
    return this.db.transaction(() => {
      const cur = this.current(pool);
      if (!cur)
        return {
          poolId: pool,
          state: 'unregistered',
          reconciled: false,
          reportedPaidNanos: null,
        };
      const g = this.admission(cur.grant);
      const { held, spent, usable, active } = this.totals(g);
      const now = Date.now();
      const latest = this.db
        .query<
          { seq: number; detail: string; action: string },
          [string, string]
        >("SELECT seq,detail,action FROM history WHERE pool=? AND action IN ('reconciled','variance') AND json_extract(detail,'$.lot')=? ORDER BY seq DESC LIMIT 1")
        .get(pool, g.lot);
      const report = latest ? JSON.parse(latest.detail) : null;
      const changed =
        latest &&
        this.db
          .query(
            "SELECT 1 FROM history WHERE pool=? AND seq>? AND action IN ('statement','intent','settled','stop')",
          )
          .get(pool, latest.seq);
      const reconciled =
        latest?.action === 'reconciled' &&
        report.revision === g.revision &&
        !changed &&
        active === 0;
      const opening = this.opening(g);
      const expected = opening && active === 0 ? BigInt(opening.remainingNanos) - spent : -1n;
      const state = cur.stopped
        ? 'suspended'
        : active
          ? 'held'
          : g.expiresAt <= now
            ? 'expired'
            : !fresh(g, now)
              ? 'guarded'
              : usable <= 0n
                ? 'exhausted'
                : 'ready';
      const reinstate = this.db
        .query<
          { seq: number; at: number; detail: string },
          [string]
        >("SELECT seq,at,detail FROM history WHERE pool=? AND action='reinstate' ORDER BY seq DESC LIMIT 1")
        .get(pool);
      const r = reinstate && JSON.parse(reinstate.detail);
      return {
        poolId: pool,
        revision: g.revision,
        generation: g.generation,
        state,
        openAttempts: active,
        heldNanos: String(held),
        spentNanos: String(spent),
        usableNanos: state === 'ready' ? String(usable) : '0',
        evidenceUntil: g.evidenceUntil,
        expiresAt: g.expiresAt,
        expectedRemainingNanos: expected >= 0n ? String(expected) : null,
        reportedPaidNanos: report?.paidDeltaNanos ?? null,
        reportedAt: report?.observedAt ?? null,
        reconciled,
        // The owner's latest reinstate; history carries its reason and proof.
        lastReinstate: reinstate
          ? { seq: reinstate.seq, at: reinstate.at, revision: r.revision, covers: r.covers }
          : null,
      };
    })();
  }
  supervise(pool: string) {
    return this.db
      .transaction(() => {
        const cur = this.current(pool);
        const alerts: string[] = [];
        if (!cur) return { ...this.audit(pool), alerts: ['unregistered'] };
        const now = Date.now();
        // The provider transport is limited to 90s. An overdue intent may still be billable.
        const overdue = this.db
          .query('SELECT 1 FROM attempts WHERE pool=? AND paid IS NULL AND sent<=? LIMIT 1')
          .get(pool, now - 120000);
        if (overdue) {
          alerts.push('overdue');
          if (!cur.stopped) this.stop(pool, 'unconfirmed after transport deadline');
        }
        const report = this.audit(pool);
        if (!report.reconciled) alerts.push('unreconciled');
        if (report.reportedPaidNanos != null && report.reportedPaidNanos !== '0')
          alerts.push('paid');
        if (!cur.stopped && !fresh(this.admission(cur.grant), now)) alerts.push('guarded');
        if (cur.grant.expiresAt <= now + 86400000) alerts.push('expiry');
        return { ...report, alerts };
      })
      .immediate();
  }
  history(pool: string) {
    return this.db.query('SELECT * FROM history WHERE pool=? ORDER BY seq').all(pool);
  }
}
