import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, lstatSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { z } from 'zod';
import { identifier } from '@sirius/policy/credits/ledger';

const nanosText = z.string().regex(/^(0|[1-9][0-9]{0,15})$/);
const action = z.string().regex(/^[a-z][a-z0-9-]{1,40}$/);

export function simplePath() {
  const file = process.env.SIRIUS_SIMPLE_DB;
  if (!file || !isAbsolute(file)) throw Error('missing simple pool database path');
  return file;
}

// Plain integers are exact nanos. Decimal values are USD, with up to
// nanodollar precision after the decimal point; an explicit usd suffix also
// forces dollar interpretation for integral input.
export function parseSimpleAmount(raw: string) {
  const text = z.string().trim().parse(raw);
  const nanosSuffix = /^(0|[1-9][0-9]{0,15})\s*(?:n|nano|nanos)$/i.exec(text);
  if (nanosSuffix) return nanosText.parse(nanosSuffix[1]);
  if (/^(0|[1-9][0-9]{0,15})$/.test(text)) return nanosText.parse(text);
  const usdSuffix = /^([0-9]+)(?:\.([0-9]{1,9}))?\s*usd$/i.exec(text);
  const plain = /^([0-9]+)\.([0-9]{1,9})$/.exec(text);
  const usd = usdSuffix ?? plain;
  if (!usd) throw Error('invalid amount');
  const value = BigInt(usd[1]!) * 1000000000n + BigInt((usd[2] ?? '').padEnd(9, '0') || '0');
  return nanosText.parse(String(value));
}

interface Row {
  pool_id: string;
  cap_nanos: string;
  spent_nanos: string;
  paused: number;
  updated_at: number;
}

export interface SimplePoolStatus {
  poolId: string;
  capNanos: string;
  spentNanos: string;
  remainingNanos: string;
  paused: boolean;
  updatedAt: number;
  events: { seq: number; at: number; action: string; detail: unknown }[];
}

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
 PRAGMA user_version=1;`;

export class SimpleStore {
  private db: Database;
  private path: string;

  constructor(path: string) {
    this.path = path;
    const parent = lstatSync(dirname(path));
    if (!parent.isDirectory() || (parent.mode & 0o077) !== 0)
      throw Error('private directory required');
    if (existsSync(path) && !lstatSync(path).isFile()) throw Error('invalid simple database');
    this.db = new Database(path, { create: true, readwrite: true, strict: true });
    try {
      this.db.exec('PRAGMA busy_timeout=50; PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL;');
      const { user_version } = this.db
        .query<{ user_version: number }, []>('PRAGMA user_version')
        .get()!;
      if (user_version === 0) this.db.transaction(() => this.db.exec(migration)).immediate();
      else if (user_version !== 1) throw Error('unrecognized simple database');
      this.secure(path);
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close() {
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

  private insertEvent(pool: string, name: string, detail: unknown, at: number) {
    const encoded = JSON.stringify(detail ?? {});
    if (Buffer.byteLength(encoded, 'utf8') > 4096) throw Error('event detail too large');
    this.db.run('INSERT INTO event(at,pool_id,action,detail) VALUES (?,?,?,?)', [
      at,
      pool,
      action.parse(name),
      encoded,
    ]);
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

  setCap(pool: string, capNanos: string) {
    const cap = nanosText.parse(capNanos);
    this.mutate(pool, 'set-cap', () => ({ capNanos: cap, detail: { capNanos: cap } }));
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

  charge(pool: string, amountNanos: bigint, name: string, detail: unknown) {
    if (amountNanos < 0n) throw Error('negative charge');
    const amount = nanosText.parse(String(amountNanos));
    this.mutate(pool, name, (row) => ({
      spentNanos: String(BigInt(row.spent_nanos) + BigInt(amount)),
      detail,
    }));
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
    const row = this.read(pool);
    const remaining = BigInt(row.cap_nanos) - BigInt(row.spent_nanos);
    return {
      poolId: row.pool_id,
      capNanos: row.cap_nanos,
      spentNanos: row.spent_nanos,
      remainingNanos: String(remaining > 0n ? remaining : 0n),
      paused: row.paused !== 0,
      updatedAt: row.updated_at,
      events: this.events(row.pool_id, 5),
    };
  }
}
