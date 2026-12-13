import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { admin } from '../included/admin';
import { digest } from '../included/config';
import { Ledger } from '@sirius/policy/credits/ledger';

test('local administration binds current inventory, rejects mismatches and masks key fingerprints', async () => {
  const dir = mkdtempSync(tmpdir() + '/included-');
  const old = { ...process.env };
  const key = crypto.randomUUID();
  try {
    Object.assign(process.env, {
      LLAMACTL_PROVIDERS_FILE: dir + '/inventory',
      SIRIUS_INCLUDED_DB: dir + '/ledger',
      SIRIUS_INCLUDED_POLICY: dir + '/policy',
      SIRIUS_INCLUDED_O: key,
    });
    const yaml = await Bun.file(
      import.meta.dir + '/../../../../docs/contracts/managed-inference/v1/disabled.yaml',
    ).text();
    writeFileSync(dir + '/inventory', yaml.replace('DISABLED', 'STRICT_INCLUDED_ONLY'));
    writeFileSync(
      dir + '/policy',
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
                digest: admin(['body'], { model: 'openai-fast', input: 'test' }),
              },
            ],
          },
        ],
      }),
    );
    expect(() => admin(['history', 'review-a'])).toThrow();
    expect(admin(['init'])).toBe(true);
    expect(() => admin(['init'])).toThrow();
    const now = Date.now();
    const g = {
      poolId: 'review-a',
      org: 'example',
      lot: 'lot',
      kind: 'openai',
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
      proof: digest('evidence'),
      isolated: true,
      noPaidLiability: true,
      autoRecharge: false,
      noPurchasedFunds: true,
      exclusive: true,
      pricesConfirmed: true,
      manifestHash: admin(['manifest']),
    };
    expect(admin(['import'], { ...g, kind: 'anthropic' })).toBe(false);
    expect(admin(['import'], g)).toBe(true);
    expect(admin(['import'], g)).toBe(false);
    expect(JSON.stringify(admin(['history', 'review-a']))).not.toContain(digest(key));
    const live = dir + '/ledger';
    const open = new Ledger(live);
    const request = {
      kind: g.kind,
      credentialHash: digest(key),
      poolId: g.poolId,
      generation: g.generation,
      manifestHash: String(g.manifestHash),
      model: 'gpt-6-luna',
      consumer: 'public',
      key: 'pending',
      digest: digest('body'),
      cap: 5000n,
      limit: 10000000n,
      maxActive: 1,
    };
    const id = open.reserve(request)!;
    expect(id).toBeString();
    const heldArchive = dir + '/held.backup';
    const heldReceipt = admin(['backup', heldArchive]);
    expect(open.settle(id, 0n, digest('confirmed free'))).toBe(true);
    open.close();
    process.env.SIRIUS_INCLUDED_DB = dir + '/held-recovered';
    expect(admin(['restore', heldArchive], heldReceipt)).toBe(true);
    const held = new Ledger(process.env.SIRIUS_INCLUDED_DB);
    try {
      expect(held.status(g.poolId)).toMatchObject({ heldNanos: '5000', available: false });
      expect(held.reserve({ ...request, key: 'next' })).toBeNull();
      expect(held.unused(request.consumer, request.key)).toBe(false);
      expect(admin(['audit', g.poolId])).toMatchObject({
        state: 'suspended',
        heldNanos: '5000',
        openAttempts: 1,
        reconciled: false,
        reportedPaidNanos: null,
      });
    } finally {
      held.close();
    }
    process.env.SIRIUS_INCLUDED_DB = live;
    const archive = dir + '/offline.backup';
    const receipt = admin(['backup', archive]) as { sha256: string };
    expect(receipt.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(() => admin(['backup', archive])).toThrow();
    expect(() => new Ledger(archive)).toThrow();
    expect(() => admin(['restore', archive], receipt)).toThrow();
    const restored = dir + '/recovered';
    process.env.SIRIUS_INCLUDED_DB = restored;
    expect(() => admin(['restore', archive], { sha256: 'f'.repeat(64) })).toThrow();
    writeFileSync(restored + '-wal', 'orphan');
    expect(() => admin(['restore', archive], receipt)).toThrow();
    rmSync(restored + '-wal');
    expect(admin(['restore', archive], receipt)).toBe(true);
    const copy = new Ledger(restored);
    try {
      expect(copy.status('review-a').available).toBe(false);
      expect(admin(['import'], { ...g, revision: 2, observedAt: Date.now() })).toBe(true);
      const resume = { revision: 2, proof: digest('authorization') };
      expect(admin(['resume', 'review-a'], resume)).toBe(false);
      expect(
        admin(['reconcile', 'review-a'], {
          org: g.org,
          lot: g.lot,
          revision: 2,
          remainingNanos: g.remainingNanos,
          externalNanos: '0',
          paidDeltaNanos: '0',
          observedAt: Date.now(),
          proof: digest('final report'),
        }),
      ).toBe(true);
      expect(admin(['resume', 'review-a'], resume)).toBe(true);
      expect(copy.status('review-a').available).toBe(true);
      expect(admin(['audit', g.poolId])).toMatchObject({
        state: 'ready',
        heldNanos: '0',
        openAttempts: 0,
        reconciled: true,
        reportedPaidNanos: '0',
      });
      expect(copy.reserve({ ...request, key: 'new' })).toBeString();
      expect(admin(['audit', g.poolId])).toMatchObject({ state: 'held', reconciled: false });
    } finally {
      copy.close();
    }
    process.env.SIRIUS_INCLUDED_DB = live;
    expect(admin(['suspend', 'review-a'])).toBe(true);
    const db = new Ledger(dir + '/ledger');
    try {
      expect(db.status('review-a').available).toBe(false);
    } finally {
      db.close();
    }
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env, old);
    rmSync(dir, { recursive: true, force: true });
  }
});
