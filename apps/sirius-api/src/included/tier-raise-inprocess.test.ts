import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '@sirius/policy/credits/ledger';
import { backup } from './recovery';
import { main, Refusal, rehearse } from './tier-raise-rehearsal';

// Pins the tier-raise rehearsal in process: the log it prints, that it puts
// back every environment variable it scopes, that it only writes inside its
// own fresh directory under TMPDIR and removes it unless --keep, that it
// refuses a backup that already holds a rehearsal pool, and how main maps
// arguments, refusals and failures to exit codes. tier-raise-rehearsal.test.ts
// drives the same paths end to end through the committed driver. Ledgers,
// pools, balances and credentials are synthetic; nothing reaches a provider.
const scopedEnv = [
  'SIRIUS_INCLUDED_DB',
  'LLAMACTL_PROVIDERS_FILE',
  'SIRIUS_INCLUDED_POLICY',
  'SIRIUS_INCLUDED_O',
  'SIRIUS_INCLUDED_A',
];
let dir: string;
let tmp: string;
let saved: Array<readonly [string, string | undefined]>;
beforeEach(() => {
  saved = [...scopedEnv, 'TMPDIR'].map((k) => [k, process.env[k]] as const);
  dir = mkdtempSync(join(tmpdir(), 'sirius-tier-raise-inprocess-'));
  tmp = join(dir, 'tmp');
  mkdirSync(tmp, { mode: 0o700 });
  process.env.TMPDIR = tmp;
});
afterEach(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
function capture() {
  const lines: string[] = [];
  return { lines, log: (line: string) => void lines.push(line) };
}
// A private folder holding a ledger with one synthetic pool and its backup.
function archive(poolId: string) {
  const d = join(dir, 'source-' + poolId);
  mkdirSync(d, { mode: 0o700 });
  chmodSync(d, 0o700);
  const source = join(d, 'ledger');
  const db = new Ledger(source, true);
  const now = Date.now();
  try {
    expect(
      db.importGrant({
        credentialHash: 'e'.repeat(64),
        poolId,
        kind: 'openai',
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
      }),
    ).toBe(true);
  } finally {
    db.close();
  }
  const target = join(d, 'archive');
  const receipt = backup(source, target);
  return { source, target, receipt };
}

test('a fresh rehearsal logs each phase, restores the environment and leaves no directory', () => {
  process.env.SIRIUS_INCLUDED_DB = '/synthetic/outer-ledger';
  process.env.SIRIUS_INCLUDED_POLICY = '';
  delete process.env.LLAMACTL_PROVIDERS_FILE;
  delete process.env.SIRIUS_INCLUDED_O;
  delete process.env.SIRIUS_INCLUDED_A;
  const { lines, log } = capture();
  rehearse({}, {}, log);
  expect(lines[0]).toBe(
    'tier-raise rehearsal: synthetic pools, balances and credentials; no provider call',
  );
  expect(lines[1]).toBe('ledger           new ledger created by the rehearsal');
  const phases = lines.slice(2, 6);
  expect(phases.map((l) => l.split(/\s+/).slice(0, 4).join(' '))).toEqual([
    '1. baseline gen 1',
    '2. promote gen 2',
    '3. rollback-config gen 1',
    '4. rollback-forward gen 3',
  ]);
  for (const line of phases) expect(line).toEndWith('PASS');
  expect(phases[1]).toContain('tier *-review  maxOutput 4096');
  expect(phases[2]).toContain('lower-generation import refused; pools suspended; open 0');
  expect(lines[6]).toBe('result PASS  open attempts 0  settled 6 synthetic calls');
  expect(lines).toHaveLength(7);

  expect(process.env.SIRIUS_INCLUDED_DB).toBe('/synthetic/outer-ledger');
  expect(process.env.SIRIUS_INCLUDED_POLICY).toBe('');
  for (const k of ['LLAMACTL_PROVIDERS_FILE', 'SIRIUS_INCLUDED_O', 'SIRIUS_INCLUDED_A'])
    expect(k in process.env).toBe(false);
  expect(readdirSync(tmp)).toEqual([]);
});

test('--keep leaves the private rehearsal directory with its ledger, inventory and policy', () => {
  const { lines, log } = capture();
  rehearse({ keep: true }, {}, log);
  const kept = lines.at(-1)!;
  expect(kept).toStartWith('kept rehearsal directory ');
  const path = kept.slice('kept rehearsal directory '.length);
  expect(readdirSync(tmp)).toEqual([path.slice(tmp.length + 1)]);
  expect(path.slice(tmp.length + 1)).toStartWith('sirius-tier-raise-');
  expect(statSync(path).mode & 0o777).toBe(0o700);
  // SQLite may leave its -wal and -shm sidecars beside the closed ledger.
  expect(
    readdirSync(path)
      .filter((f) => !/^ledger-(wal|shm)$/.test(f))
      .sort(),
  ).toEqual(['inventory.yaml', 'ledger', 'policy.json']);
});

test('a backup archive is restored into the rehearsal directory and left untouched', () => {
  const a = archive('synthetic-existing');
  const before = sha(a.target);
  const { lines, log } = capture();
  rehearse({ ledger: a.target }, { SIRIUS_INCLUDED_DB: a.source }, log);
  expect(lines[1]).toBe(
    `ledger           copy restored from the supplied backup (sha256 ${before.slice(0, 12)})`,
  );
  expect(lines.at(-1)).toStartWith('result PASS');
  expect(sha(a.target)).toBe(before);
  expect(readdirSync(tmp)).toEqual([]);
});

test('a backup that already holds a rehearsal pool is refused and its copy removed', () => {
  const a = archive('rehearsal-openai');
  const before = sha(a.target);
  const { lines, log } = capture();
  expect(() => rehearse({ ledger: a.target }, {}, log)).toThrow(
    new Refusal('the ledger copy already holds pool rehearsal-openai'),
  );
  expect(lines.some((l) => l.startsWith('result'))).toBe(false);
  expect(sha(a.target)).toBe(before);
  expect(readdirSync(tmp)).toEqual([]);
});

test('a receipt that does not match the archive is refused and nothing is left', () => {
  const a = archive('synthetic-existing');
  const receipt = join(dir, 'receipt');
  writeFileSync(receipt, JSON.stringify({ ...a.receipt, sha256: '0'.repeat(64) }));
  expect(() => rehearse({ ledger: a.target, receipt }, {}, capture().log)).toThrow(
    new Refusal(
      '--ledger is not an admin backup archive matching its receipt; nothing was written',
    ),
  );
  expect(readdirSync(tmp)).toEqual([]);
});

test('a pre-flight refusal creates no rehearsal directory', () => {
  const { lines, log } = capture();
  expect(() => rehearse({}, { SIRIUS_INCLUDED_A: 'present' }, log)).toThrow(Refusal);
  expect(lines).toEqual([]);
  expect(readdirSync(tmp)).toEqual([]);
});

test('main exits 2 on bad arguments, 1 on a refusal and 0 on success', () => {
  const umask = process.umask();
  const out = spyOn(console, 'log').mockImplementation(() => {});
  const err = spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(main(['--receipt', 'r'], {})).toBe(2);
    expect(err.mock.calls).toEqual([
      [
        'usage: bun run rehearse:tier-raise [--ledger <admin-backup-archive> [--receipt <receipt-file>]] [--keep]',
      ],
    ]);
    expect(out).not.toHaveBeenCalled();

    expect(main([], { SIRIUS_INCLUDED_O: 'present' })).toBe(1);
    expect(out.mock.calls.at(-1)).toEqual([
      'result FAIL  refused: SIRIUS_INCLUDED_O is set; run without provider credentials, synthetic ones are used',
    ]);

    out.mockClear();
    expect(main([], {})).toBe(0);
    expect(out.mock.calls.at(-1)).toEqual([
      'result PASS  open attempts 0  settled 6 synthetic calls',
    ]);
    expect(process.umask()).toBe(0o077);
    expect(err.mock.calls).toHaveLength(1);
    expect(existsSync(tmp)).toBe(true);
    expect(readdirSync(tmp)).toEqual([]);
  } finally {
    out.mockRestore();
    err.mockRestore();
    process.umask(umask);
  }
});

test('a receipt that cannot be read or parsed is refused, not reported as a failed rehearsal', () => {
  const a = archive('synthetic-existing');
  const before = sha(a.target);
  const notJson = join(dir, 'receipt');
  writeFileSync(notJson, 'not json');
  for (const receipt of [notJson, join(dir, 'absent-receipt')]) {
    const { lines, log } = capture();
    expect(() => rehearse({ ledger: a.target, receipt }, {}, log)).toThrow(
      new Refusal('--receipt is not a readable receipt file; nothing was written'),
    );
    expect(lines.some((l) => l.startsWith('result') || l.startsWith('ledger'))).toBe(false);
  }
  expect(sha(a.target)).toBe(before);
  expect(readdirSync(tmp)).toEqual([]);
});
