import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { hash } from '@sirius/policy/credits/ledger';

const checksum = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
function protectedPath(path: string) {
  const parent = lstatSync(dirname(path));
  if (
    !isAbsolute(path) ||
    !parent.isDirectory() ||
    (parent.mode & 0o077) !== 0 ||
    parent.uid !== process.getuid!()
  )
    throw Error('invalid parent');
}
function vacant(file: string) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false }))
      throw Error('destination already in use');
  }
}
function publish<T>(file: string, write: (tmp: string) => T) {
  protectedPath(file);
  vacant(file);
  const dir = mkdtempSync(join(dirname(file), '.ledger-'));
  try {
    const path = join(dir, 'copy');
    const receipt = write(path);
    chmodSync(path, 0o600);
    vacant(file);
    linkSync(path, file);
    return receipt;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function verify(db: Database, version: number) {
  if (
    db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version !== version ||
    db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get()?.integrity_check !==
      'ok' ||
    db.query('PRAGMA foreign_key_check').get()
  )
    throw Error('invalid ledger snapshot');
}
export function backup(source: string, target: string) {
  return publish(target, (path) => {
    const db = new Database(source, { readonly: true });
    try {
      verify(db, 1);
      db.query('VACUUM INTO ?').run(path);
    } finally {
      db.close();
    }
    const snapshot = new Database(path, { readwrite: true, create: false });
    try {
      verify(snapshot, 1);
      snapshot.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');
      snapshot
        .transaction(() => {
          snapshot.exec('UPDATE pools SET stopped=1; PRAGMA user_version=901;');
        })
        .immediate();
      verify(snapshot, 901);
    } finally {
      snapshot.close();
    }
    return { sha256: checksum(path) };
  });
}

export function restore(source: string, target: string, raw: unknown) {
  protectedPath(source);
  const stat = lstatSync(source);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw Error('unprotected archive');
  const receipt = z.strictObject({ sha256: hash }).parse(raw);
  return publish(target, (path) => {
    copyFileSync(source, path);
    if (checksum(path) !== receipt.sha256) throw Error('snapshot digest mismatch');
    const db = new Database(path, { readwrite: true, create: false });
    try {
      verify(db, 901);
      if (db.query('SELECT 1 FROM pools WHERE stopped<>1').get()) throw Error('unsafe snapshot');
      db.exec('PRAGMA synchronous=FULL;');
      db.transaction(() => {
        db.run("INSERT INTO history(pool,action,at,detail) SELECT pool,'stop',?,? FROM pools", [
          Date.now(),
          JSON.stringify({ restore: receipt.sha256 }),
        ]);
        db.exec('PRAGMA user_version=1;');
      }).immediate();
      db.exec('PRAGMA journal_mode=WAL;');
      verify(db, 1);
    } finally {
      db.close();
    }
    return true;
  });
}
