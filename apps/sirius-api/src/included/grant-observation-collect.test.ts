import { afterEach, beforeEach, expect, test } from 'bun:test';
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
import { digest } from './config';
import { outcomeOf } from './grant-observation';

// Pins the grant-observation command-line collector: the private folders it
// requires, the interactive-only --observe mode, the status.json it writes
// beside the ledger and the exit code that flags a refused or rejected
// reading or an admission cutoff within the hour. Each case runs the real
// entry in a child process with a clean environment on a temporary ledger
// holding one synthetic pool; nothing is sent to a provider.
const root = join(import.meta.dir, '../../../..');
const entry = join(root, 'apps/sirius-api/src/included/grant-observation.ts');
const admin = join(root, 'apps/sirius-api/src/included/admin.ts');
const template = readFileSync(
  join(root, 'docs/contracts/managed-inference/v1/disabled.yaml'),
  'utf8',
);
const UNAVAILABLE = 'Grant evidence unavailable\n';
const hour = 3600000;
let dir: string;
let observations: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sirius-grant-collect-'));
  chmodSync(dir, 0o700);
  observations = join(dir, 'observations');
  mkdirSync(observations, { mode: 0o700 });
  chmodSync(observations, 0o700);
  writeFileSync(
    join(dir, 'inventory'),
    template.replaceAll('DISABLED', 'CONSERVATIVE_INCLUDED_ONLY'),
  );
  writeFileSync(
    join(dir, 'policy'),
    JSON.stringify({
      schemaVersion: 1,
      clients: [
        {
          name: 'public',
          tokenHash: digest('synthetic'),
          classification: 'public',
          aliases: ['openai-fast'],
          limitNanos: '500000000',
          maxOutput: 1024,
          approvals: [
            {
              resource: 'openai-fast',
              digest: digest(JSON.stringify({ model: 'openai-fast', input: 'synthetic' })),
            },
          ],
        },
      ],
    }),
  );
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const env = () => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  LLAMACTL_PROVIDERS_FILE: join(dir, 'inventory'),
  SIRIUS_INCLUDED_DB: join(dir, 'ledger'),
  SIRIUS_INCLUDED_POLICY: join(dir, 'policy'),
  SIRIUS_INCLUDED_O: 'synthetic-key',
});
function run(args: string[] = []) {
  const p = Bun.spawnSync([process.execPath, '--no-env-file', entry, ...args], {
    cwd: root,
    env: env(),
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: p.exitCode,
    out: p.stdout.toString(),
    err: p.stderr.toString(),
  };
}
function manifest() {
  const p = Bun.spawnSync([process.execPath, '--no-env-file', admin, 'manifest'], {
    cwd: root,
    env: env(),
  });
  expect(p.exitCode).toBe(0);
  return JSON.parse(p.stdout.toString()) as string;
}
// One authorized conservative pool, review-a, observed ten seconds ago.
function seed(evidenceFor: number) {
  const now = Date.now();
  const manifestHash = manifest();
  const grant = {
    credentialHash: 'e'.repeat(64),
    poolId: 'review-a',
    kind: 'openai' as const,
    org: 'synthetic-org',
    lot: 'synthetic-lot',
    generation: 1,
    revision: 1,
    issuedAt: now - 86400000,
    observedAt: now - 10000,
    expiresAt: now + 3 * 86400000,
    evidenceUntil: now + evidenceFor,
    grantNanos: '200000000000',
    remainingNanos: '200000000000',
    limitNanos: '170000000000',
    marginNanos: '20010000000',
    externalNanos: '0',
    proof: 'b'.repeat(64),
    manifestHash,
    isolated: true as const,
    noPaidLiability: true as const,
    autoRecharge: false as const,
    noPurchasedFunds: true,
    exclusive: true as const,
    pricesConfirmed: true as const,
  };
  const db = new Ledger(join(dir, 'ledger'), true);
  try {
    expect(db.importGrant(grant)).toBe(true);
    expect(
      db.authorizeConservative('review-a', {
        revision: 1,
        manifestHash,
        proof: 'c'.repeat(64),
      }),
    ).toBe(true);
  } finally {
    db.close();
  }
  return grant;
}
function reading(observedAt = Date.now()) {
  return {
    pool: 'review-a',
    kind: 'openai',
    org: 'synthetic-org',
    lot: 'synthetic-lot',
    revision: 1,
    source: 'https://platform.openai.com/settings/organization/billing/credit-grants',
    observedAt,
    grantUSD: '200.00',
    remainingUSD: '200.00',
    prepaidUSD: '0.00',
    autoRecharge: false,
    exclusive: true,
    pricesConfirmed: true,
    expiryConfirmed: true,
  };
}
function status() {
  const file = join(observations, 'status.json');
  expect(statSync(file).mode & 0o777).toBe(0o600);
  return JSON.parse(readFileSync(file, 'utf8')) as {
    at: number;
    events: Array<{ pool: string; result: string }>;
    pools: Array<Record<string, unknown>>;
  };
}
const outcomes = () =>
  readdirSync(observations)
    .filter((name) => name !== 'status.json')
    .map((name) => outcomeOf('review-a', name));

test('with nothing pending it writes status.json and exits 0 when the cutoff is hours away', () => {
  const g = seed(10 * hour);
  const before = Date.now();
  expect(run()).toEqual({ code: 0, out: '', err: '' });
  const s = status();
  expect(s.at).toBeGreaterThanOrEqual(before);
  expect(s.events).toEqual([{ pool: 'review-a', result: 'waiting' }]);
  expect(s.pools).toEqual([
    {
      pool: 'review-a',
      kind: 'openai',
      org: 'synthetic-org',
      lot: 'synthetic-lot',
      revision: 1,
      observedAt: g.observedAt,
      basis: 'observation',
      monthlyNanos: null,
      cutoff: g.evidenceUntil - 120000,
      observationUntil: g.evidenceUntil,
      paidAttribution: null,
    },
  ]);
  expect(readdirSync(observations)).toEqual(['status.json']);
});

test('an admission cutoff within the hour exits 2', () => {
  seed(hour);
  expect(run()).toEqual({ code: 2, out: '', err: '' });
  expect(status().events).toEqual([{ pool: 'review-a', result: 'waiting' }]);
});

test('a reading that fails validation is kept as rejected and exits 2', () => {
  seed(10 * hour);
  writeFileSync(join(observations, 'review-a.json'), 'not json\n', {
    mode: 0o600,
  });
  expect(run()).toEqual({ code: 2, out: '', err: '' });
  expect(status().events).toEqual([{ pool: 'review-a', result: 'rejected' }]);
  expect(outcomes()).toEqual(['rejected']);
});

test('a valid reading refreshes the pool through admin and the status shows the new revision', () => {
  seed(hour);
  const observed = reading();
  writeFileSync(join(observations, 'review-a.json'), JSON.stringify(observed), {
    mode: 0o600,
  });
  // The refreshed revision carries a day of evidence, so the near cutoff of
  // the seeded revision no longer flags the run.
  expect(run()).toEqual({ code: 0, out: '', err: '' });
  const s = status();
  expect(s.events).toEqual([{ pool: 'review-a', result: 'refreshed' }]);
  expect(s.pools[0]).toMatchObject({
    pool: 'review-a',
    revision: 2,
    observedAt: observed.observedAt,
    observationUntil: observed.observedAt + 86400000,
  });
  expect(outcomes()).toEqual(['accepted']);
});

test('a ledger refusal of a valid reading is kept as refused and exits 2', () => {
  seed(10 * hour);
  writeFileSync(join(observations, 'review-a.json'), JSON.stringify(reading()), { mode: 0o600 });
  writeFileSync(
    join(dir, 'inventory'),
    template
      .replaceAll('DISABLED', 'CONSERVATIVE_INCLUDED_ONLY')
      .replace('generation: 1', 'generation: 2'),
  );
  expect(run()).toEqual({ code: 2, out: '', err: '' });
  expect(status().events).toEqual([{ pool: 'review-a', result: 'refused' }]);
  expect(outcomes()).toEqual(['refused']);
});

test('a missing or shared observations folder is refused before anything is written', () => {
  seed(10 * hour);
  chmodSync(observations, 0o750);
  expect(run()).toEqual({ code: 1, out: '', err: UNAVAILABLE });
  expect(readdirSync(observations)).toEqual([]);
  rmSync(observations, { recursive: true });
  expect(run()).toEqual({ code: 1, out: '', err: UNAVAILABLE });
  expect(existsSync(observations)).toBe(false);
});

test('a shared ledger folder or a missing ledger is refused', () => {
  expect(run()).toEqual({ code: 1, out: '', err: UNAVAILABLE });
  expect(existsSync(join(dir, 'ledger'))).toBe(false);
  seed(10 * hour);
  chmodSync(dir, 0o711);
  expect(run()).toEqual({ code: 1, out: '', err: UNAVAILABLE });
  chmodSync(dir, 0o700);
  expect(readdirSync(observations)).toEqual([]);
});

test('--observe needs an interactive terminal and any other argument is refused', () => {
  seed(10 * hour);
  for (const args of [['--observe'], ['--observe', 'extra'], ['--other']])
    expect(run(args)).toEqual({ code: 1, out: '', err: UNAVAILABLE });
  expect(readdirSync(observations)).toEqual([]);
});
