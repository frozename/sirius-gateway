import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '@sirius/policy/credits/ledger';
import { backup } from './recovery';
import { parseArgs } from './tier-raise-rehearsal';

// End-to-end through the committed driver, in a child process with a clean
// environment, on temporary ledgers only.
const root = join(import.meta.dir, '../../../..');
const driver = join(root, 'docs/contracts/managed-inference/v1/offline/tier-raise/rehearse.ts');
let dir: string;
let n = 0;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'sirius-tier-raise-test-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
function scratch() {
  const d = join(dir, String(n++));
  mkdirSync(d, { mode: 0o700 });
  chmodSync(d, 0o700);
  return d;
}
// The child gets no HOME or XDG_CACHE_HOME. On Linux, Bun then puts its
// runtime transpiler cache at $TMPDIR/bun/@t@ (macOS resolves a home cache
// instead), which would show up as a leftover in the directory under check.
// Point that cache at its own directory, outside the checked TMPDIR, so the
// leftover check still sees everything the driver itself writes there.
function run(args: string[], env: Record<string, string> = {}) {
  const tmp = scratch();
  const r = Bun.spawnSync([process.execPath, driver, ...args], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      TMPDIR: tmp,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: scratch(),
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: r.exitCode,
    out: r.stdout.toString(),
    err: r.stderr.toString(),
    leftovers: readdirSync(tmp),
  };
}
// A ledger with an unrelated synthetic pool, as an operator's copy would have.
function ledger() {
  const d = scratch();
  const file = join(d, 'ledger');
  const db = new Ledger(file, true);
  const now = Date.now();
  db.importGrant({
    credentialHash: 'e'.repeat(64),
    poolId: 'synthetic-existing',
    kind: 'anthropic',
    org: 'synthetic-org',
    lot: 'synthetic-lot',
    generation: 1,
    revision: 1,
    issuedAt: now - 1000,
    observedAt: now,
    expiresAt: now + 86400000,
    evidenceUntil: now + 3600000,
    grantNanos: '110',
    remainingNanos: '110',
    limitNanos: '100',
    marginNanos: '10',
    externalNanos: '0',
    proof: 'b'.repeat(64),
    manifestHash: 'a'.repeat(64),
    isolated: true,
    noPaidLiability: true,
    autoRecharge: false,
    noPurchasedFunds: true,
    exclusive: true,
    pricesConfirmed: true,
  });
  db.close();
  return file;
}
function archive() {
  const source = ledger();
  const target = join(scratch(), 'archive');
  const receipt = backup(source, target);
  return { source, target, receipt };
}
const phases = ['baseline', 'promote', 'rollback-config', 'rollback-forward'];

test('arguments are strict', () => {
  expect(parseArgs([])).toEqual({});
  expect(parseArgs(['--ledger', 'a', '--receipt', 'b', '--keep'])).toEqual({
    ledger: 'a',
    receipt: 'b',
    keep: true,
  });
  expect(parseArgs(['--receipt', 'b'])).toBeUndefined();
  expect(parseArgs(['--ledger'])).toBeUndefined();
  expect(parseArgs(['--ledger', 'a', '--ledger', 'b'])).toBeUndefined();
  expect(parseArgs(['extra'])).toBeUndefined();
});

test('a fresh rehearsal runs promote and both rollbacks and ends with zero open attempts', () => {
  const r = run([]);
  expect(r.err).toBe('');
  expect(r.code).toBe(0);
  for (const phase of phases) expect(r.out).toMatch(new RegExp(`\\d\\. ${phase} .*PASS`));
  expect(r.out).toContain('gen 2  tier *-review  maxOutput 4096');
  expect(r.out).toContain('gen 3  tier *-fast');
  expect(r.out).toContain('result PASS  open attempts 0');
  expect(r.leftovers).toEqual([]);
});

test('a rehearsal on a backup archive works on its own restored copy', () => {
  const a = archive();
  const before = sha(a.target);
  const live = sha(a.source);
  const r = run(['--ledger', a.target], { SIRIUS_INCLUDED_DB: a.source });
  expect(r.code).toBe(0);
  expect(r.out).toContain('copy restored from the supplied backup');
  expect(r.out).toContain('result PASS  open attempts 0');
  expect(sha(a.target)).toBe(before);
  expect(sha(a.source)).toBe(live);
  expect(r.leftovers).toEqual([]);
});

test('a supplied receipt must match the archive', () => {
  const a = archive();
  const good = join(scratch(), 'receipt');
  writeFileSync(good, JSON.stringify(a.receipt));
  expect(run(['--ledger', a.target, '--receipt', good]).code).toBe(0);
  const bad = join(scratch(), 'receipt');
  writeFileSync(bad, JSON.stringify({ sha256: '0'.repeat(64) }));
  const r = run(['--ledger', a.target, '--receipt', bad]);
  expect(r.code).toBe(1);
  expect(r.out).toContain('refused');
  expect(r.leftovers).toEqual([]);
});

test('the configured live ledger is refused before anything is written', () => {
  const live = ledger();
  const before = sha(live);
  const r = run(['--ledger', live], { SIRIUS_INCLUDED_DB: live });
  expect(r.code).toBe(1);
  expect(r.out).toContain('refused: refusing the configured live ledger');
  expect(sha(live)).toBe(before);
  expect(r.leftovers).toEqual([]);
  const alias = join(scratch(), 'alias');
  linkSync(live, alias);
  const linked = run(['--ledger', alias], { SIRIUS_INCLUDED_DB: live });
  expect(linked.out).toContain('refused: refusing the configured live ledger');
  expect(sha(live)).toBe(before);
});

test('a ledger that is not an admin backup archive is refused and left untouched', () => {
  const plain = ledger();
  const before = sha(plain);
  const r = run(['--ledger', plain]);
  expect(r.code).toBe(1);
  expect(r.out).toContain('refused');
  expect(sha(plain)).toBe(before);
  expect(r.leftovers).toEqual([]);
  expect(run(['--ledger', join(dir, 'absent')]).out).toContain('refused');
});

test('provider credentials in the environment are refused', () => {
  for (const name of ['SIRIUS_INCLUDED_O', 'SIRIUS_INCLUDED_A', 'SIRIUS_INCLUDED_STATUS_TOKEN']) {
    const r = run([], { [name]: 'present' });
    expect(r.code).toBe(1);
    expect(r.out).toContain(`refused: ${name} is set`);
    expect(r.leftovers).toEqual([]);
  }
});

test('bad arguments exit 2', () => {
  expect(run(['--receipt', 'x']).code).toBe(2);
  expect(run(['--unknown']).code).toBe(2);
});
