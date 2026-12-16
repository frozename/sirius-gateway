import { test, expect } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Ledger } from '@sirius/policy/credits/ledger';
import { captureObservation, consumeObservation } from './grant-observation';
const now = Date.now();
const grant = {
  credentialHash: 'e'.repeat(64),
  poolId: 'claude',
  kind: 'anthropic',
  org: 'test-org',
  lot: 'test-lot',
  generation: 1,
  revision: 1,
  issuedAt: now - 86400000,
  observedAt: now - 10000,
  expiresAt: now + 3 * 86400000,
  evidenceUntil: now + 3600000,
  grantNanos: '200000000000',
  remainingNanos: '200000000000',
  limitNanos: '170000000000',
  marginNanos: '20010000000',
  externalNanos: '0',
  proof: 'b'.repeat(64),
  manifestHash: 'a'.repeat(64),
  isolated: true,
  noPaidLiability: true,
  autoRecharge: false,
  noPurchasedFunds: false,
  excludedPrepaidNanos: '19990000000',
  exclusive: true,
  pricesConfirmed: true,
};
const record = {
  pool: 'claude',
  kind: 'anthropic',
  org: 'test-org',
  lot: 'test-lot',
  revision: 1,
  source: 'https://platform.claude.com/spending/billing',
  observedAt: now,
  grantUSD: '200.00',
  remainingUSD: '200.00',
  prepaidUSD: '19.99',
  autoRecharge: false,
  exclusive: true,
  pricesConfirmed: true,
  expiryConfirmed: true,
};
function fixture(check: (dir: string, db: Ledger, scan: () => string, path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-'));
  const path = join(dir, 'claude.json');
  const db = new Ledger(join(dir, 'ledger'), true);
  try {
    expect(db.importGrant(grant)).toBe(true);
    expect(
      db.authorizeConservative('claude', {
        revision: 1,
        manifestHash: grant.manifestHash,
        proof: 'c'.repeat(64),
      }),
    ).toBe(true);
    const scan = () => consumeObservation(dir, grant, (r) => db.refreshConservative('claude', r));
    check(dir, db, scan, path);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
test('fresh observed grant renews the same lot once and preserves unknown paid attribution', () =>
  fixture((dir, db, scan, path) => {
    expect(scan()).toBe('waiting');
    writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
    expect(scan()).toBe('refreshed');
    expect(scan()).toBe('waiting');
    expect(db.supervise('claude')).toMatchObject({
      revision: 2,
      reportedPaidNanos: null,
      reconciled: false,
    });
    expect(readdirSync(dir).some((n) => n.endsWith('.accepted'))).toBe(true);
    writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
    expect(scan()).not.toBe('refreshed');
    expect(db.supervise('claude').revision).toBe(2);
  }));
test('untrusted observations and cost totals cannot advance freshness', () =>
  fixture((dir, db, scan, path) => {
    for (const change of [
      { source: 'usage' },
      { source: 'https://platform.openai.com/settings/organization/billing/credit-grants' },
      { org: 'other' },
      { revision: 2 },
      { lot: 'new' },
      { remainingUSD: '2e2' },
      { remainingUSD: 200 },
      { grantUSD: '201.00' },
      { observedAt: now - 910000 },
      { observedAt: now + 3600000 },
      { autoRecharge: true },
      { prepaidUSD: '0.00' },
      { pricesConfirmed: false },
      { exclusive: false },
      { paidNanos: '0' },
    ]) {
      writeFileSync(path, JSON.stringify({ ...record, ...change }), { mode: 0o600 });
      expect(scan()).toBe('rejected');
    }
    writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
    chmodSync(path, 0o644);
    expect(scan()).toBe('rejected');
    expect(db.supervise('claude').revision).toBe(1);
  }));
test('real unexplained decrease suspends rather than rolling the time forward', () =>
  fixture((dir, db, scan, path) => {
    writeFileSync(path, JSON.stringify({ ...record, remainingUSD: '195.00' }), { mode: 0o600 });
    expect(scan()).toBe('refused');
    expect(db.supervise('claude').revision).toBe(1);
    expect(db.status('claude').available).toBe(false);
  }));

test('a prepaid mismatch at capture is kept as a refused reading for the cost poll', () =>
  fixture((dir, db, scan) => {
    const ask =
      (...answers: string[]) =>
      () =>
        answers.shift() ?? null;
    expect(captureObservation(dir, grant, ask('read', '200.00', '200.00', '0.00'))).toBe(false);
    const names = readdirSync(dir).filter((n) => n.endsWith('.refused'));
    expect(names).toHaveLength(1);
    const kept = JSON.parse(readFileSync(join(dir, names[0]!), 'utf8'));
    expect(kept).toMatchObject({
      pool: 'claude',
      org: 'test-org',
      lot: 'test-lot',
      revision: 1,
      prepaidUSD: '0.00',
    });
    expect(typeof kept.observedAt).toBe('number');
    expect(scan()).toBe('waiting');
  }));

test('operator confirms the active lot and enters exact balances before publishing once', () =>
  fixture((dir, db, scan) => {
    const ask =
      (...answers: string[]) =>
      () =>
        answers.shift() ?? null;
    for (const input of [
      ['skip'],
      ['read', '199.99', '200.00', '0.00', 'confirm'],
      ['read', '199.99', '200.00', '19.99', 'no'],
      ['read', '200.01', '200.00', '19.99', 'confirm'],
    ]) {
      expect(captureObservation(dir, grant, ask(...input))).toBe(false);
      expect(scan()).toBe('waiting');
    }
    const valid = () =>
      captureObservation(dir, grant, ask('read', '200.00', '200.00', '19.99', 'confirm'));
    expect(valid()).toBe(true);
    expect(valid).toThrow();
    expect(scan()).toBe('refreshed');
    expect(db.supervise('claude').revision).toBe(2);
  }));
