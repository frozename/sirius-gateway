import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { identifier } from '@sirius/policy/credits/ledger';

const nanosText = z.string().regex(/^(0|[1-9][0-9]{0,15})$/);
const action = z.string().regex(/^[a-z][a-z0-9-]{1,40}$/);
const reservationId = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/);
const reservationState = z.enum(['open', 'settled', 'released']);

export const SIMPLE_APPLICATION_ID = 0x53494d50;

/**
 * Concurrent open reservations one simple pool admits; each holds its estimate against the cap.
 *
 * Simple pools deliberately ignore the provider's inventory `maxActive`. A
 * non-default `maxActive` enters the manifest-hash pre-image that every
 * ledger-backed grant and permit is bound to, so tuning a simple seat there
 * would invalidate grants for unrelated pools. A simple pool never consults
 * that manifest, so its concurrency comes from this process-wide knob, which
 * leaves the hash untouched.
 */
export function simpleMaxActive(): number {
  const raw = process.env.SIRIUS_SIMPLE_MAX_ACTIVE;
  if (raw === undefined || !/^\d+$/.test(raw)) return 1;
  const value = Number(raw);
  return value >= 1 && value <= 32 ? value : 1;
}

function canonicalTarget(file: string) {
  let current = resolve(file);
  for (let depth = 0; depth < 40; depth++) {
    let candidate = current;
    try {
      candidate = join(realpathSync(dirname(current)), basename(current));
    } catch {
      // A missing parent is canonical enough for a file that cannot exist yet.
    }
    const entry = lstatSync(candidate, { throwIfNoEntry: false });
    if (!entry) return candidate;
    if (!entry.isSymbolicLink()) {
      try {
        return realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
    const next = readlinkSync(candidate);
    current = isAbsolute(next) ? next : resolve(dirname(candidate), next);
  }
  throw Error('too many symlinks');
}

function sameFileTarget(a: string, b: string) {
  const left = statSync(a, { throwIfNoEntry: false });
  const right = statSync(b, { throwIfNoEntry: false });
  if (left && right && left.dev === right.dev && left.ino === right.ino) return true;
  return canonicalTarget(a) === canonicalTarget(b);
}

export function assertSimpleDatabaseLocation(file = process.env.SIRIUS_SIMPLE_DB?.trim()) {
  const ledger = process.env.SIRIUS_INCLUDED_DB?.trim();
  if (!file || !ledger || !isAbsolute(file) || !isAbsolute(ledger)) return;
  if (sameFileTarget(file, ledger)) throw Error('simple database aliases included ledger');
}

export function simplePath() {
  const file = process.env.SIRIUS_SIMPLE_DB;
  if (!file || !isAbsolute(file)) throw Error('missing simple pool database path');
  assertSimpleDatabaseLocation(file);
  return file;
}

export function parseSimpleAmount(raw: string) {
  const text = z.string().trim().parse(raw);
  const nanosSuffix = /^(0|[1-9][0-9]{0,15})\s*nanos$/i.exec(text);
  if (nanosSuffix) return nanosText.parse(nanosSuffix[1]);
  const usdSuffix = /^([0-9]+)(?:\.([0-9]{1,9}))?\s*usd$/i.exec(text);
  const dollar = /^\$([0-9]+)(?:\.([0-9]{1,9}))?$/.exec(text);
  const usd = usdSuffix ?? dollar;
  if (!usd) throw Error('invalid amount');
  const value = BigInt(usd[1]!) * 1000000000n + BigInt((usd[2] ?? '').padEnd(9, '0') || '0');
  return nanosText.parse(String(value));
}

export function formatSimpleUsd(amountNanos: string) {
  const value = BigInt(nanosText.parse(amountNanos));
  const whole = value / 1000000000n;
  const fraction = String(value % 1000000000n)
    .padStart(9, '0')
    .replace(/0+$/, '');
  return fraction ? String(whole) + '.' + fraction : String(whole);
}

interface Row {
  pool_id: string;
  cap_nanos: string;
  spent_nanos: string;
  paused: number;
  updated_at: number;
}

interface ReservationRow {
  id: string;
  pool_id: string;
  estimate_nanos: string;
  started_at: number;
  state: string;
}

export interface StoredReservation {
  id: string;
  poolId: string;
  estimateNanos: string;
  startedAt: number;
  state: z.infer<typeof reservationState>;
}

export type SimpleAdmission =
  | { accepted: true; reservation: StoredReservation }
  | { accepted: false; reason: 'paused' | 'busy' | 'cap' };

export interface SimplePoolStatus {
  poolId: string;
  capNanos: string;
  spentNanos: string;
  heldNanos: string;
  remainingNanos: string;
  openReservations: number;
  paused: boolean;
  updatedAt: number;
  events: { seq: number; at: number; action: string; detail: unknown }[];
}

export interface SimpleStoreOptions {
  recover?: boolean;
}

const RECOVERY_AGE_MS = 150000;

const migration = `
 CREATE TABLE IF NOT EXISTS pool (
  pool_id TEXT PRIMARY KEY,
  cap_nanos TEXT NOT NULL,
  spent_nanos TEXT NOT NULL,
  paused INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
 );
 CREATE TABLE IF NOT EXISTS event (
  seq INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  pool_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL
 );
 CREATE TABLE IF NOT EXISTS reservation (
  id TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL,
  estimate_nanos TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','settled','released'))
 );
 CREATE INDEX IF NOT EXISTS reservation_pool_state ON reservation(pool_id,state);
 CREATE TABLE IF NOT EXISTS reservation_owner (
  id TEXT PRIMARY KEY,
  pid INTEGER NOT NULL,
  token TEXT NOT NULL
 );
 PRAGMA user_version=2;`;

function detailObject(detail: unknown) {
  return detail && typeof detail === 'object' && !Array.isArray(detail)
    ? (detail as Record<string, unknown>)
    : { detail };
}

export class SimpleStore {
  private db: Database;
  private path: string;
  private closed = false;

  constructor(path: string, options: SimpleStoreOptions = {}) {
    process.umask(0o077);
    this.path = path;
    if (!isAbsolute(path)) throw Error('absolute simple database path required');
    assertSimpleDatabaseLocation(path);
    const parent = lstatSync(dirname(path));
    if (!parent.isDirectory() || (parent.mode & 0o077) !== 0)
      throw Error('private directory required');
    const existing = lstatSync(path, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw Error('invalid simple database');
    this.db = new Database(path, {
      create: true,
      readwrite: true,
      strict: true,
    });
    try {
      this.db.exec('PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL;');
      const { application_id } = this.db
        .query<{ application_id: number }, []>('PRAGMA application_id')
        .get()!;
      if (application_id !== 0 && application_id !== SIMPLE_APPLICATION_ID)
        throw Error('unrecognized simple database');
      const { user_version } = this.db
        .query<{ user_version: number }, []>('PRAGMA user_version')
        .get()!;
      if (user_version === 0 || user_version === 1)
        this.db.transaction(() => this.db.exec(migration)).immediate();
      else if (user_version !== 2) throw Error('unrecognized simple database');
      this.db.exec(`PRAGMA application_id=${SIMPLE_APPLICATION_ID};`);
      if (options.recover !== false) this.recoverExpired();
      this.secure(path);
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private secure(path: string) {
    chmodSync(path, 0o600);
    for (const suffix of ['-wal', '-shm'])
      if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600);
  }

  private read(pool: string, create = true): Row {
    const id = identifier.parse(pool);
    if (create)
      this.db.run(
        'INSERT OR IGNORE INTO pool(pool_id,cap_nanos,spent_nanos,paused,updated_at) VALUES (?,?,?,?,?)',
        [id, '0', '0', 0, Date.now()],
      );
    const row = this.db.query<Row, [string]>('SELECT * FROM pool WHERE pool_id=?').get(id);
    if (!row) throw Error('unknown simple pool');
    nanosText.parse(row.cap_nanos);
    nanosText.parse(row.spent_nanos);
    return row;
  }

  private reservationFrom(row: ReservationRow): StoredReservation {
    return {
      id: reservationId.parse(row.id),
      poolId: identifier.parse(row.pool_id),
      estimateNanos: nanosText.parse(row.estimate_nanos),
      startedAt: z.int().positive().parse(row.started_at),
      state: reservationState.parse(row.state),
    };
  }

  private reservationRow(id: string) {
    const parsed = reservationId.parse(id);
    return this.db
      .query<ReservationRow, [string]>('SELECT * FROM reservation WHERE id=?')
      .get(parsed);
  }

  reservation(id: string) {
    const row = this.reservationRow(id);
    return row ? this.reservationFrom(row) : undefined;
  }

  private openReservationRows(pool: string) {
    return this.db
      .query<ReservationRow, [string]>(
        "SELECT * FROM reservation WHERE pool_id=? AND state='open' ORDER BY started_at",
      )
      .all(pool)
      .map((row) => this.reservationFrom(row));
  }

  openReservations(pool: string) {
    const id = identifier.parse(pool);
    this.recoverExpired();
    return this.openReservationRows(id);
  }

  private insertEvent(pool: string, name: string, detail: unknown, at: number) {
    const event = action.parse(name);
    let body = detail ?? {};
    let supersede: number | undefined;
    if (event.endsWith('-refused')) {
      const base = detailObject(body);
      const previous = this.db
        .query<{ seq: number; detail: string }, [string, string]>(
          'SELECT seq,detail FROM event WHERE pool_id=? AND action=? ORDER BY seq DESC LIMIT 1',
        )
        .get(pool, event);
      if (previous) {
        let count = 1;
        try {
          const parsed: unknown = JSON.parse(previous.detail);
          if (
            parsed &&
            typeof parsed === 'object' &&
            'count' in parsed &&
            typeof (parsed as { count?: unknown }).count === 'number' &&
            Number.isSafeInteger((parsed as { count: number }).count)
          )
            count = (parsed as { count: number }).count;
        } catch {
          // Corrupt historical detail is replaced by the next bounded refusal count.
        }
        body = { ...base, count: count + 1 };
        supersede = previous.seq;
      } else body = { ...base, count: 1 };
    }
    const encoded = JSON.stringify(body);
    if (Buffer.byteLength(encoded, 'utf8') > 4096) throw Error('event detail too large');
    const seq = this.db
      .query<{ seq: number }, []>('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM event')
      .get()!.seq;
    if (supersede !== undefined) this.db.run('DELETE FROM event WHERE seq=?', [supersede]);
    this.db.run('INSERT INTO event(seq,at,pool_id,action,detail) VALUES (?,?,?,?,?)', [
      seq,
      at,
      pool,
      event,
      encoded,
    ]);
    const cutoff = this.db
      .query<{ seq: number }, [string]>(
        'SELECT seq FROM event WHERE pool_id=? ORDER BY seq DESC LIMIT 1 OFFSET 999',
      )
      .get(pool);
    if (cutoff) this.db.run('DELETE FROM event WHERE pool_id=? AND seq<?', [pool, cutoff.seq]);
  }

  private mutate(
    pool: string,
    name: string,
    update: (row: Row) => {
      capNanos?: string;
      spentNanos?: string;
      paused?: boolean;
      detail?: unknown;
    },
  ) {
    const id = identifier.parse(pool);
    const at = Date.now();
    this.db
      .transaction(() => {
        const row = this.read(id);
        const next = update(row);
        const cap = next.capNanos ?? row.cap_nanos;
        const spent = next.spentNanos ?? row.spent_nanos;
        nanosText.parse(cap);
        nanosText.parse(spent);
        this.db.run(
          'UPDATE pool SET cap_nanos=?, spent_nanos=?, paused=?, updated_at=? WHERE pool_id=?',
          [cap, spent, next.paused === undefined ? row.paused : next.paused ? 1 : 0, at, id],
        );
        this.insertEvent(id, name, next.detail ?? {}, at);
      })
      .immediate();
    this.secure(this.path);
  }

  record(pool: string, name: string, detail: unknown = {}) {
    const id = identifier.parse(pool);
    const at = Date.now();
    this.db
      .transaction(() => {
        this.read(id);
        this.insertEvent(id, name, detail, at);
        this.db.run('UPDATE pool SET updated_at=? WHERE pool_id=?', [at, id]);
      })
      .immediate();
    this.secure(this.path);
  }

  admit(pool: string, estimateNanos: bigint): SimpleAdmission {
    if (estimateNanos < 0n) throw Error('negative reservation');
    const estimate = nanosText.parse(String(estimateNanos));
    const id = identifier.parse(pool);
    return this.db
      .transaction((): SimpleAdmission => {
        const at = Date.now();
        this.chargeExpired(at);
        const row = this.read(id);
        const refuse = (
          reason: 'paused' | 'busy' | 'cap',
          event: 'pause-refused' | 'busy-refused' | 'cap-refused',
          detail: Record<string, unknown>,
        ): SimpleAdmission => {
          this.insertEvent(id, event, { reservedNanos: estimate, ...detail }, at);
          this.db.run('UPDATE pool SET updated_at=? WHERE pool_id=?', [at, id]);
          return { accepted: false, reason };
        };
        if (row.paused) return refuse('paused', 'pause-refused', {});
        const open = this.openReservationRows(id);
        const held = open.reduce((total, item) => total + BigInt(item.estimateNanos), 0n);
        if (open.length >= simpleMaxActive())
          return refuse('busy', 'busy-refused', {
            heldNanos: String(held),
            openReservations: open.length,
          });
        if (BigInt(row.spent_nanos) + held + estimateNanos > BigInt(row.cap_nanos))
          return refuse('cap', 'cap-refused', {
            spentNanos: row.spent_nanos,
            heldNanos: String(held),
            capNanos: row.cap_nanos,
          });
        const reservation: StoredReservation = {
          id: randomUUID(),
          poolId: id,
          estimateNanos: estimate,
          startedAt: at,
          state: 'open',
        };
        this.db.run(
          "INSERT INTO reservation(id,pool_id,estimate_nanos,started_at,state) VALUES (?,?,?,?,'open')",
          [reservation.id, id, estimate, at],
        );
        this.db.run('UPDATE pool SET updated_at=? WHERE pool_id=?', [at, id]);
        return { accepted: true, reservation };
      })
      .immediate();
  }

  settleReservation(id: string, actualNanos: bigint, name: string, detail: unknown = {}) {
    if (actualNanos < 0n) throw Error('negative charge');
    const amount = nanosText.parse(String(actualNanos));
    const event = action.parse(name);
    const parsed = reservationId.parse(id);
    const at = Date.now();
    this.db
      .transaction(() => {
        const row = this.reservationRow(parsed);
        if (!row) throw Error('unknown reservation');
        if (row.state === 'settled') return;
        if (row.state !== 'open' && row.state !== 'released')
          throw Error('reservation is not open');
        const late = row.state === 'released';
        const pool = this.read(row.pool_id);
        this.db.run('UPDATE pool SET spent_nanos=?, updated_at=? WHERE pool_id=?', [
          String(BigInt(pool.spent_nanos) + BigInt(amount)),
          at,
          row.pool_id,
        ]);
        const changed = this.db.run(
          "UPDATE reservation SET state='settled' WHERE id=? AND state=?",
          [parsed, row.state],
        );
        if (changed.changes !== 1) throw Error('reservation state changed');
        this.insertEvent(
          row.pool_id,
          late ? 'late-settle' : event,
          { ...detailObject(detail), reservationId: parsed },
          at,
        );
      })
      .immediate();
    this.secure(this.path);
  }

  releaseReservation(id: string, detail: unknown = {}) {
    const parsed = reservationId.parse(id);
    const at = Date.now();
    this.db
      .transaction(() => {
        const row = this.reservationRow(parsed);
        if (!row) throw Error('unknown reservation');
        if (row.state === 'released') return;
        if (row.state !== 'open') throw Error('reservation is not open');
        const changed = this.db.run(
          "UPDATE reservation SET state='released' WHERE id=? AND state='open'",
          [parsed],
        );
        if (changed.changes !== 1) throw Error('reservation state changed');
        this.insertEvent(
          row.pool_id,
          'release',
          { ...detailObject(detail), reservationId: parsed },
          at,
        );
        this.db.run('UPDATE pool SET updated_at=? WHERE pool_id=?', [at, row.pool_id]);
      })
      .immediate();
    this.secure(this.path);
  }

  private chargeExpired(at: number) {
    const rows = this.db
      .query<ReservationRow, [number]>(
        "SELECT * FROM reservation WHERE state='open' AND started_at<=? ORDER BY started_at",
      )
      .all(at - RECOVERY_AGE_MS);
    for (const row of rows) {
      const estimate = nanosText.parse(row.estimate_nanos);
      const pool = this.read(row.pool_id);
      this.db.run('UPDATE pool SET spent_nanos=?, updated_at=? WHERE pool_id=?', [
        String(BigInt(pool.spent_nanos) + BigInt(estimate)),
        at,
        row.pool_id,
      ]);
      const changed = this.db.run(
        "UPDATE reservation SET state='settled' WHERE id=? AND state='open'",
        [row.id],
      );
      if (changed.changes !== 1) throw Error('reservation state changed');
      this.insertEvent(
        row.pool_id,
        'crash-recovered',
        {
          reservationId: row.id,
          estimateNanos: estimate,
          startedAt: row.started_at,
        },
        at,
      );
    }
  }

  private recoverExpired() {
    const at = Date.now();
    this.db.transaction(() => this.chargeExpired(at)).immediate();
  }

  setCap(pool: string, capNanos: string) {
    const cap = nanosText.parse(capNanos);
    this.mutate(pool, 'set-cap', () => ({
      capNanos: cap,
      detail: { capNanos: cap },
    }));
  }

  addCap(pool: string, amountNanos: string) {
    const amount = nanosText.parse(amountNanos);
    this.mutate(pool, 'add-cap', (row) => {
      const cap = String(BigInt(row.cap_nanos) + BigInt(amount));
      return { capNanos: cap, detail: { addedNanos: amount, capNanos: cap } };
    });
  }

  setPaused(pool: string, paused: boolean) {
    this.mutate(pool, paused ? 'pause' : 'resume', () => ({ paused }));
  }

  events(pool: string, limit = 5) {
    const id = identifier.parse(pool);
    return this.db
      .query<{ seq: number; at: number; action: string; detail: string }, [string, number]>(
        'SELECT seq,at,action,detail FROM event WHERE pool_id=? ORDER BY seq DESC LIMIT ?',
      )
      .all(id, limit)
      .map((row) => ({ ...row, detail: JSON.parse(row.detail) as unknown }));
  }

  status(pool: string): SimplePoolStatus {
    this.recoverExpired();
    const row = this.read(pool);
    const open = this.openReservationRows(row.pool_id);
    const held = open.reduce((total, item) => total + BigInt(item.estimateNanos), 0n);
    const remaining = BigInt(row.cap_nanos) - BigInt(row.spent_nanos) - held;
    return {
      poolId: row.pool_id,
      capNanos: row.cap_nanos,
      spentNanos: row.spent_nanos,
      heldNanos: String(held),
      remainingNanos: String(remaining > 0n ? remaining : 0n),
      openReservations: open.length,
      paused: row.paused !== 0,
      updatedAt: row.updated_at,
      events: this.events(row.pool_id, 5),
    };
  }
}
