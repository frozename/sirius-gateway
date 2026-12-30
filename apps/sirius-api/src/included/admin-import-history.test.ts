import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '@sirius/policy/credits/ledger';
import { admin } from './admin';
import { digest } from './config';

// Pins the refusal paths of `admin import` and the credentialHash redaction of
// `admin history`, in process, on a temporary ledger with synthetic pools and
// synthetic credentials. Pool review-a is enabled, review-b stays DISABLED.
const root = join(import.meta.dir, '../../../..');
const template = readFileSync(
  join(root, 'docs/contracts/managed-inference/v1/disabled.yaml'),
  'utf8',
);
const scopedEnv = [
  'LLAMACTL_PROVIDERS_FILE',
  'SIRIUS_INCLUDED_DB',
  'SIRIUS_INCLUDED_POLICY',
  'SIRIUS_INCLUDED_O',
  'SIRIUS_INCLUDED_A',
];
let dir: string;
let saved: Array<readonly [string, string | undefined]>;
const keyO = 'synthetic-' + crypto.randomUUID();
const keyA = 'synthetic-' + crypto.randomUUID();

beforeEach(() => {
  saved = scopedEnv.map((k) => [k, process.env[k]] as const);
  dir = mkdtempSync(join(tmpdir(), 'sirius-admin-import-'));
  chmodSync(dir, 0o700);
  Object.assign(process.env, {
    LLAMACTL_PROVIDERS_FILE: join(dir, 'inventory'),
    SIRIUS_INCLUDED_DB: join(dir, 'ledger'),
    SIRIUS_INCLUDED_POLICY: join(dir, 'policy'),
    SIRIUS_INCLUDED_O: keyO,
    SIRIUS_INCLUDED_A: keyA,
  });
  writeFileSync(join(dir, 'inventory'), template.replace('DISABLED', 'STRICT_INCLUDED_ONLY'));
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
              digest: admin(['body'], {
                model: 'openai-fast',
                input: 'synthetic',
              }),
            },
          ],
        },
      ],
    }),
  );
  expect(admin(['init'])).toBe(true);
});
afterEach(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

function statement(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    poolId: 'review-a',
    kind: 'openai',
    org: 'synthetic-org',
    lot: 'synthetic-lot',
    generation: 1,
    revision: 1,
    issuedAt: now - 5000,
    observedAt: now,
    expiresAt: now + 86400000,
    evidenceUntil: now + 300000,
    grantNanos: '5000000000',
    remainingNanos: '5000000000',
    limitNanos: '500000000',
    marginNanos: '100000000',
    externalNanos: '0',
    proof: digest('synthetic-evidence'),
    isolated: true,
    noPaidLiability: true,
    autoRecharge: false,
    noPurchasedFunds: true,
    exclusive: true,
    pricesConfirmed: true,
    manifestHash: admin(['manifest']),
    ...overrides,
  };
}
function rows() {
  const db = new Database(join(dir, 'ledger'), { readonly: true });
  try {
    return {
      pools: db.query('SELECT pool, statement FROM pools').all() as Array<{
        pool: string;
        statement: string;
      }>,
      history: db.query('SELECT action FROM history').all(),
    };
  } finally {
    db.close();
  }
}

test('import refuses a statement no enabled inventory entry matches, writing nothing', () => {
  const refused: Array<Record<string, unknown>> = [
    { poolId: 'review-unknown' },
    { kind: 'anthropic' },
    { poolId: 'review-b', kind: 'anthropic' },
    { generation: 2 },
    { manifestHash: digest('a stale manifest') },
  ];
  for (const overrides of refused) expect(admin(['import'], statement(overrides))).toBe(false);
  expect(rows()).toEqual({ pools: [], history: [] });
});

test('import refuses when the pool credential is unset or blank, writing nothing', () => {
  for (const value of [undefined, '', ' \t ']) {
    if (value === undefined) delete process.env.SIRIUS_INCLUDED_O;
    else process.env.SIRIUS_INCLUDED_O = value;
    expect(admin(['import'], statement())).toBe(false);
  }
  expect(rows()).toEqual({ pools: [], history: [] });
});

test('import binds the digest of the trimmed pool credential, never a caller-supplied one', () => {
  expect(() => admin(['import'], statement({ credentialHash: digest('caller chosen') }))).toThrow();
  expect(rows().pools).toEqual([]);
  process.env.SIRIUS_INCLUDED_O = `  ${keyO}\n`;
  expect(admin(['import'], statement())).toBe(true);
  const [pool] = rows().pools;
  expect(pool!.pool).toBe('review-a');
  expect(JSON.parse(pool!.statement).credentialHash).toBe(digest(keyO));
});

test('import refuses extra arguments and statements that fail the schema', () => {
  expect(() => admin(['import', 'review-a', 'extra'], statement())).toThrow('unexpected arguments');
  expect(() => admin(['import'], statement({ isolated: false }))).toThrow();
  expect(() => admin(['import'], undefined)).toThrow();
  expect(rows()).toEqual({ pools: [], history: [] });
});

test('import refuses a pool argument that differs from the statement poolId, writing nothing', () => {
  for (const pool of ['review-b', 'review-unknown', '../review-a', '']) {
    expect(() => admin(['import', pool], statement())).toThrow(
      'usage: admin import [<pool>] < statement.json',
    );
  }
  expect(rows()).toEqual({ pools: [], history: [] });
});

test('import with a pool argument equal to the statement poolId imports as without one', () => {
  expect(admin(['import', 'review-a'], statement())).toBe(true);
  const [pool] = rows().pools;
  expect(pool!.pool).toBe('review-a');
  expect(JSON.parse(pool!.statement).credentialHash).toBe(digest(keyO));
  expect(rows().history).toEqual([{ action: 'statement' }]);
});

test('history drops credentialHash from every object detail and keeps the rest', () => {
  const g = statement();
  expect(admin(['import'], g)).toBe(true);
  const db = new Ledger(join(dir, 'ledger'));
  try {
    const id = db.reserve({
      kind: 'openai',
      credentialHash: digest(keyO),
      poolId: 'review-a',
      generation: 1,
      manifestHash: String(g.manifestHash),
      model: 'gpt-6-luna',
      consumer: 'public',
      key: 'synthetic-request',
      digest: digest('synthetic-body'),
      cap: 5000n,
      limit: 10000000n,
    });
    expect(id).toBeString();
  } finally {
    db.close();
  }
  expect(admin(['suspend', 'review-a'])).toBe(true);

  const history = admin(['history', 'review-a']) as Array<{
    pool: string;
    action: string;
    detail: unknown;
  }>;
  expect(history.map((h) => h.action)).toEqual(['statement', 'intent', 'stop']);
  expect(JSON.stringify(history)).not.toContain(digest(keyO));
  const [imported, intent, stop] = history;
  expect(imported!.pool).toBe('review-a');
  expect(imported!.detail).not.toHaveProperty('credentialHash');
  expect(imported!.detail).toMatchObject({
    poolId: 'review-a',
    proof: g.proof,
    revision: 1,
  });
  expect(intent!.detail).not.toHaveProperty('credentialHash');
  expect(intent!.detail).toMatchObject({
    poolId: 'review-a',
    consumer: 'public',
    model: 'gpt-6-luna',
    cap: '5000',
  });
  expect(typeof stop!.detail).toBe('string');

  // The ledger itself still holds the fingerprint; only the report drops it.
  const raw = new Database(join(dir, 'ledger'), { readonly: true });
  try {
    const details = raw.query('SELECT detail FROM history').all() as Array<{
      detail: string;
    }>;
    expect(details.filter((d) => d.detail.includes(digest(keyO)))).toHaveLength(2);
  } finally {
    raw.close();
  }
});

test('history of a pool with no events is empty and an invalid pool id is refused', () => {
  expect(admin(['history', 'review-a'])).toEqual([]);
  expect(() => admin(['history', '../review-a'])).toThrow();
});
