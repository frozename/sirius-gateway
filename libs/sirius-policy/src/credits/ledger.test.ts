import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Ledger } from './ledger';

const now = Date.now();
const grant = {
  credentialHash: 'e'.repeat(64),
  poolId: 'claude',
  kind: 'anthropic',
  org: 'public-org',
  lot: 'december',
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
};
const request = {
  kind: grant.kind,
  credentialHash: grant.credentialHash,
  poolId: 'claude',
  generation: 1,
  consumer: 'review',
  key: 'one',
  digest: 'f'.repeat(64),
  cap: 7n,
  limit: 100n,
  manifestHash: grant.manifestHash,
  model: 'sonnet',
};
// Pool configuration is bound to the pool, never to a single reservation.
const wide = { maxActive: 100, conservativeConcurrency: false };
function fixture(fn: (a: Ledger, b: Ledger) => void) {
  const dir = mkdtempSync(tmpdir() + '/sirius-ledger-');
  const a = new Ledger(dir + '/ledger', true),
    b = new Ledger(dir + '/ledger');
  try {
    a.importGrant(grant);
    fn(a, b);
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('shared liability across connections, exclusive send and idempotent settlement', () =>
  fixture((a, b) => {
    const ids = Array.from({ length: 100 }, (_, i) =>
      (i % 2 ? a : b).reserve({ ...request, key: String(i) }, wide),
    ).filter(Boolean);
    expect(ids).toHaveLength(14);
    expect(a.status('claude').heldNanos).toBe('98');
    expect(b.reserve({ ...request, key: '0', cap: 1n })).toBeNull();
    expect(a.settle(ids[0]!, 3n, grant.proof)).toBe(true);
    expect(b.settle(ids[0]!, 3n, grant.proof)).toBe(true);
    expect(b.status('claude').heldNanos).toBe('91');
    expect(a.settle(ids[0]!, 1n, grant.proof)).toBe(false);
    expect(a.status('claude').available).toBe(false);
  }));
test('renewal and changed evidence never erase uncertain sends', () =>
  fixture((a, b) => {
    const id = a.reserve(request);
    expect(id).toBeTruthy();
    expect(b.status('claude').heldNanos).toBe('7');
    expect(b.importGrant({ ...grant, revision: 2, observedAt: now + 1, lot: 'next' })).toBe(false);
    expect(b.reserve({ ...request, key: 'two', limit: 12n })).toBeNull();
    expect(a.suspend('claude')).toBe(true);
    expect(b.reserve({ ...request, key: 'three' })).toBeNull();
    expect(a.importGrant(grant)).toBe(false);
    expect(a.status('claude').heldNanos).toBe('7');
  }));
test('reject invalid evidence and stale grants, update costs without resetting liability', () =>
  fixture((a, b) => {
    expect(a.reserve({ ...request, manifestHash: 'd'.repeat(64) })).toBeNull();
    expect(a.reserve({ ...request, generation: 2 })).toBeNull();
    expect(a.reserve({ ...request, cap: -1n })).toBeNull();
    expect(a.importGrant({ ...grant, revision: 2, noPaidLiability: false })).toBe(false);
    expect(a.importGrant({ ...grant, revision: 2, evidenceUntil: now + 1000 })).toBe(false);
    expect(
      a.importGrant({
        ...grant,
        revision: 2,
        observedAt: now + 1,
        externalNanos: '80',
        remainingNanos: '30',
      }),
    ).toBe(true);
    expect(b.status('claude').usableNanos).toBe('20');
    expect(b.reserve({ ...request, cap: 21n })).toBeNull();
  }));
test('ambiguous execution cannot be forgotten, over-bound debits freeze the pool', () =>
  fixture((a, b) => {
    const id = a.reserve(request)!;
    expect(b.reserve({ ...request, key: 'new' })).toBeNull();
    expect(b.settle(id, 8n, grant.proof)).toBe(false);
    expect(b.status('claude').spentNanos).toBe('8');
    expect(b.status('claude').available).toBe(false);
  }));
test('suspension survives refreshed evidence and wrong provider or key never admits', () =>
  fixture((a, b) => {
    expect(b.reserve({ ...request, kind: 'openai' })).toBeNull();
    expect(b.reserve({ ...request, credentialHash: 'c'.repeat(64) })).toBeNull();
    expect(b.status('claude', 1, grant.manifestHash, 'anthropic', 'c'.repeat(64)).available).toBe(
      false,
    );
    a.suspend('claude');
    expect(a.importGrant({ ...grant, revision: 2, observedAt: Date.now() })).toBe(true);
    expect(b.status('claude').available).toBe(false);
    expect(b.resume('claude', 2, grant.proof)).toBe(false);
    expect(
      a.reconcile('claude', {
        org: grant.org,
        lot: grant.lot,
        revision: 2,
        observedAt: Date.now(),
        remainingNanos: '110',
        paidDeltaNanos: '0',
        externalNanos: '0',
        proof: 'c'.repeat(64),
      }),
    ).toBe(true);
    expect(b.resume('claude', 2, grant.proof)).toBe(true);
    expect(a.status('claude').available).toBe(true);
  }));
test('scoped capacity reflects principal and in-flight exposure', () =>
  fixture((a, b) => {
    const id = a.reserve(request)!;
    expect(b.status('claude').available).toBe(false);
    a.settle(id, 5n, grant.proof);
    expect(
      b.status('claude', 1, grant.manifestHash, grant.kind, grant.credentialHash, {
        consumer: request.consumer,
        limit: 5n,
      }).available,
    ).toBe(false);
  }));

test('two processes cannot oversubscribe a lot and abrupt exit preserves committed intent', async () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-race-');
  const path = dir + '/ledger';
  try {
    const db = new Ledger(path, true);
    expect(db.importGrant(grant)).toBe(true);
    db.close();
    const src = `import {Ledger} from ${JSON.stringify(import.meta.dir + '/ledger.ts')};
  const db=new Ledger(${JSON.stringify(path)});
  const req=${JSON.stringify(request, (_, v) => (typeof v === 'bigint' ? String(v) : v))};
  const tag=process.argv.at(-1);
  await Bun.write(${JSON.stringify(dir)}+'/'+tag,'ready');
  while(!await Bun.file(${JSON.stringify(dir)}+'/go').exists())await Bun.sleep(2);
  for(let n=0;n<30;n++){
   try{db.reserve({...req,cap:7n,limit:100n,key:tag+n},${JSON.stringify(wide)})}
   catch(e){if(e.code!=='SQLITE_BUSY')throw e}
   await Bun.sleep(1);
  }
  process.exit(0);`;
    const children = ['A', 'B'].map((tag) =>
      Bun.spawn([process.execPath, '-e', src, tag], { stderr: 'inherit' }),
    );
    try {
      for (let n = 0; n < 300; n++) {
        if ((await Bun.file(dir + '/A').exists()) && (await Bun.file(dir + '/B').exists())) break;
        await Bun.sleep(5);
      }
      await Bun.write(dir + '/go', 'start');
      expect(await Promise.all(children.map((c) => c.exited))).toEqual([0, 0]);
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
    }
    const after = new Ledger(path);
    try {
      expect(after.status('claude').heldNanos).toBe('98');
      expect(after.reserve(request)).toBeNull();
      expect(after.history('claude')).toHaveLength(15);
    } finally {
      after.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('manual resolution requires a suspended matching pool and preserves stop', () =>
  fixture((a) => {
    const id = a.reserve(request)!;
    expect(a.resolveHeld('claude', id, 3n, grant.proof)).toBe(false);
    expect(a.suspend('claude')).toBe(true);
    expect(a.resolveHeld('other', id, 3n, grant.proof)).toBe(false);
    expect(a.resolveHeld('claude', id, 3n, grant.proof)).toBe(true);
    expect(a.resolveHeld('claude', id, 3n, grant.proof)).toBe(false);
    expect(a.status('claude')).toMatchObject({ available: false, heldNanos: '0', spentNanos: '3' });
  }));

test('reconciliation binds the reporting cut, records only one proof, and stops on any paid delta', () =>
  fixture((a, b) => {
    const id = a.reserve(request)!;
    const report = {
      org: grant.org,
      lot: grant.lot,
      revision: 1,
      observedAt: Date.now(),
      remainingNanos: '107',
      paidDeltaNanos: '0',
      externalNanos: '0',
      proof: 'c'.repeat(64),
    };
    expect(a.reconcile('claude', report)).toBe(false);
    expect(a.settle(id, 3n, grant.proof)).toBe(true);
    expect(a.reconcile('claude', { ...report, org: 'elsewhere' })).toBe(false);
    const cut = { ...report, observedAt: Date.now() };
    expect(a.reconcile('claude', cut)).toBe(true);
    expect(b.reconcile('claude', cut)).toBe(true);
    expect(a.history('claude').filter((r: any) => r.action === 'reconciled')).toHaveLength(1);
    expect(b.status('claude').available).toBe(true);
    expect(a.reconcile('claude', { ...cut, paidDeltaNanos: '1' })).toBe(false);
    expect(b.status('claude').available).toBe(false);
  }));
test('unexplained provider debit freezes both connections', () =>
  fixture((a, b) => {
    expect(
      a.reconcile('claude', {
        org: grant.org,
        lot: grant.lot,
        revision: 1,
        observedAt: Date.now(),
        remainingNanos: '109',
        paidDeltaNanos: '0',
        externalNanos: '0',
        proof: 'd'.repeat(64),
      }),
    ).toBe(false);
    expect(b.reserve(request)).toBeNull();
  }));

test('background windows protect interactive funds and cannot replay an older opening', () =>
  fixture((a, b) => {
    const bg = { ...request, background: true };
    expect(a.reserve(bg)).toBeNull();
    const t = Date.now();
    const w = {
      poolId: 'claude',
      generation: 1,
      statementRevision: 1,
      createdAt: t,
      validUntil: t + 300000,
      openingNanos: '100',
      floorNanos: '93',
    };
    expect(a.schedule(w)).toBe(false);
    expect(
      a.reconcile('claude', {
        org: grant.org,
        lot: grant.lot,
        revision: 1,
        observedAt: t,
        remainingNanos: '110',
        externalNanos: '0',
        paidDeltaNanos: '0',
        proof: 'c'.repeat(64),
      }),
    ).toBe(true);
    expect(a.schedule({ ...w, statementRevision: 2 })).toBe(false);
    expect(a.schedule({ ...w, validUntil: t + 300001 })).toBe(false);
    expect(a.schedule(w)).toBe(true);
    expect(
      a.status('claude', undefined, undefined, undefined, undefined, {
        consumer: 'review',
        limit: 100n,
        background: true,
      }).usableNanos,
    ).toBe('7');
    const id = b.reserve(bg)!;
    expect(b.settle(id, 3n, grant.proof)).toBe(true);
    expect(a.schedule(w)).toBe(false);
    expect(a.reserve({ ...bg, key: 'next' })).toBeNull();
    expect(a.reserve({ ...request, key: 'urgent' })).not.toBeNull();
  }));

test('declared Anthropic prepaid balance stays outside included admission and reconciliation', () => {
  const db = new Ledger(':memory:', true);
  const statement = {
    ...grant,
    noPurchasedFunds: false,
    excludedPrepaidNanos: '19990000000',
  };
  try {
    expect(db.importGrant({ ...statement, excludedPrepaidNanos: undefined })).toBe(false);
    expect(db.importGrant({ ...statement, kind: 'openai' })).toBe(false);
    expect(db.importGrant({ ...statement, noPurchasedFunds: true })).toBe(false);
    expect(db.importGrant({ ...statement, excludedPrepaidNanos: '0' })).toBe(false);
    expect(db.importGrant(statement)).toBe(true);
    expect(db.status('claude').usableNanos).toBe('100');
    expect(db.reserve({ ...request, cap: 101n, limit: 110n })).toBeNull();
    const report = {
      org: grant.org,
      lot: grant.lot,
      revision: 1,
      observedAt: Date.now(),
      remainingNanos: '110',
      externalNanos: '0',
      paidDeltaNanos: '0',
      proof: grant.proof,
    };
    expect(
      db.reconcile('claude', {
        ...report,
        excludedPrepaidNanos: statement.excludedPrepaidNanos,
      }),
    ).toBe(true);
    expect(
      db.importGrant({
        ...statement,
        revision: 2,
        observedAt: Date.now(),
        excludedPrepaidNanos: '1',
      }),
    ).toBe(false);
    expect(
      db.reconcile('claude', {
        ...report,
        excludedPrepaidNanos: '19989999999',
      }),
    ).toBe(false);
    expect(db.audit('claude').state).toBe('suspended');
  } finally {
    db.close();
  }
});

test('supervision preserves unknown payment and stops a stranded request exactly once', () =>
  fixture((a, b) => {
    expect(a.supervise('claude').alerts).toContain('unreconciled');
    expect(a.supervise('missing').alerts).toEqual(['unregistered']);
    const id = b.reserve(request)!;
    expect(a.supervise('claude').state).toBe('held');
    const clock = Date.now;
    try {
      const instant = clock();
      Date.now = () => instant + 121000;
      const result = a.supervise('claude');
      expect(result.alerts).toContain('overdue');
      expect(result.state).toBe('suspended');
      expect(result.heldNanos).toBe('7');
      expect(result.reportedPaidNanos).toBeNull();
      expect(b.reserve({ ...request, key: 'second' })).toBeNull();
      b.supervise('claude');
      expect(
        a.history('claude').filter((x) => (x as { action: string }).action === 'stop'),
      ).toHaveLength(1);
      expect(b.settle(id, 2n, grant.proof)).toBe(true);
      expect(a.supervise('claude').state).toBe('suspended');
    } finally {
      Date.now = clock;
    }
  }));

test('a separately authorized foreground review never resumes a suspended pool', () =>
  fixture((a, b) => {
    const initial = a.reserve(request)!;
    const key = 'c'.repeat(64);
    const next = { ...request, key };
    const permit = {
      revision: 1,
      consumer: request.consumer,
      key,
      model: request.model,
      manifestHash: grant.manifestHash,
      ceiling: '7',
      proof: 'd'.repeat(64),
      until: now + 300000,
    };
    expect(a.authorizeReview('claude', permit)).toBe(false);
    a.suspend('claude');
    expect(a.authorizeReview('claude', permit)).toBe(false);
    expect(a.settle(initial, 1n, grant.proof)).toBe(true);
    a.suspend('claude');
    expect(a.authorizeReview('claude', { ...permit, revision: 2 })).toBe(false);
    expect(a.authorizeReview('claude', permit)).toBe(true);
    expect(b.audit('claude').state).toBe('suspended');
    expect(b.reserve({ ...next, key: 'x' })).toBeNull();
    expect(b.reserve({ ...next, consumer: 'other' })).toBeNull();
    expect(b.reserve({ ...next, model: 'other' })).toBeNull();
    expect(b.reserve({ ...next, cap: 8n })).toBeNull();
    expect(b.reserve({ ...next, background: true })).toBeNull();
    const id = b.reserve(next)!;
    expect(id).toBeTruthy();
    expect(b.reserve(next)).toBeNull();
    expect(a.settle(id, 2n, grant.proof)).toBe(true);
    expect(a.audit('claude')).toMatchObject({
      state: 'suspended',
      spentNanos: '3',
      reconciled: false,
    });
    a.suspend('claude');
    expect(a.authorizeReview('claude', permit)).toBe(false);
  }));

test('a financial stop cannot be cleared by reviewing a new public request', () =>
  fixture((a) => {
    a.settle(a.reserve(request)!, 8n, grant.proof);
    a.suspend('claude');
    expect(
      a.authorizeReview('claude', {
        revision: 1,
        consumer: request.consumer,
        key: 'c'.repeat(64),
        model: request.model,
        manifestHash: grant.manifestHash,
        ceiling: '7',
        proof: 'd'.repeat(64),
        until: now + 300000,
      }),
    ).toBe(false);
  }));

test('status and admission use strict evidence and expiration guards and recover the slot after settlement', () => {
  const clock = Date.now;
  Date.now = () => now;
  try {
    for (const [evidenceMs, lifeMs, ready] of [
      [120000, 3600001, false],
      [120001, 3600000, false],
      [120001, 3600001, true],
    ] as const) {
      const db = new Ledger(':memory:', true);
      try {
        expect(
          db.importGrant({ ...grant, evidenceUntil: now + evidenceMs, expiresAt: now + lifeMs }),
        ).toBe(ready);
        expect(db.status('claude').available).toBe(ready);
        const id = db.reserve({ ...request });
        expect(Boolean(id)).toBe(ready);
        if (id) {
          expect(db.status('claude').available).toBe(false);
          expect(db.reserve({ ...request, key: 'concurrent' })).toBeNull();
          expect(db.settle(id, 2n, grant.proof)).toBe(true);
          expect(db.status('claude').available).toBe(true);
          Date.now = () => now + 1;
          expect(db.status('claude').available).toBe(false);
          expect(db.reserve({ ...request, key: 'past-guard' })).toBeNull();
        }
      } finally {
        db.close();
      }
    }
  } finally {
    Date.now = clock;
  }
});

test('operator projection distinguishes a derived remainder from provider evidence', () =>
  fixture((a, b) => {
    const id = a.reserve(request)!;
    const read = (ledger: Ledger) => {
      const state = ledger.status('claude');
      if (!('reconciliation' in state)) throw Error('missing projection');
      return state.reconciliation;
    };
    expect(read(b)?.expectedRemainingNanos).toBeNull();
    a.settle(id, 3n, grant.proof);
    expect(read(b)).toMatchObject({
      expectedRemainingNanos: '107',
      reportedPaidNanos: null,
      reconciled: false,
    });
    expect(
      b.reconcile('claude', {
        org: grant.org,
        lot: grant.lot,
        revision: 1,
        observedAt: Date.now(),
        remainingNanos: '107',
        paidDeltaNanos: '0',
        externalNanos: '0',
        proof: 'd'.repeat(64),
      }),
    ).toBe(true);
    expect(read(a)).toMatchObject({
      expectedRemainingNanos: '107',
      reportedPaidNanos: '0',
      reconciled: true,
    });
    expect(
      a.status('claude', undefined, undefined, undefined, undefined, {
        consumer: 'review',
        limit: 9n,
      }),
    ).not.toHaveProperty('reconciliation');
  }));

test('renewal cannot bury an unreconciled debit even after expiration', () =>
  fixture((a, b) => {
    const clock = Date.now;
    try {
      const id = a.reserve(request)!;
      expect(a.settle(id, 3n, grant.proof)).toBe(true);
      const next = grant.expiresAt + 1;
      Date.now = () => next;
      const renewal = {
        ...grant,
        lot: 'january',
        revision: 2,
        issuedAt: grant.expiresAt,
        observedAt: next,
        evidenceUntil: next + 3600000,
        expiresAt: next + 86400000,
      };
      expect(b.importGrant(renewal)).toBe(false);
      expect(a.audit('claude')).toMatchObject({
        revision: 1,
        spentNanos: '3',
        reconciled: false,
        state: 'expired',
      });
      expect(
        a.reconcile('claude', {
          lot: grant.lot,
          org: grant.org,
          revision: 1,
          observedAt: next,
          remainingNanos: '107',
          paidDeltaNanos: '0',
          externalNanos: '0',
          proof: 'f'.repeat(64),
        }),
      ).toBe(true);
      expect(b.importGrant(renewal)).toBe(true);
      expect(a.audit('claude')).toMatchObject({
        revision: 2,
        spentNanos: '0',
        reportedPaidNanos: null,
      });
    } finally {
      Date.now = clock;
    }
  }));

test('per-pool maxActive admits the configured concurrency and refuses the rest', () =>
  fixture((a, b) => {
    const pool = { maxActive: 3, conservativeConcurrency: false };
    const ids = ['one', 'two', 'three'].map((key) => a.reserve({ ...request, key }, pool));
    expect(ids.filter(Boolean)).toHaveLength(3);
    expect(a.status('claude').heldNanos).toBe('21');
    expect(b.reserve({ ...request, key: 'four' }, pool)).toBeNull();
    expect(a.settle(ids[0]!, 3n, grant.proof)).toBe(true);
    expect(b.reserve({ ...request, key: 'four' }, pool)).toBeTruthy();
  }));

test('concurrent holds can never fund more caps than the pool usable balance', () =>
  fixture((a, b) => {
    const g = {
      ...grant,
      poolId: 'funds',
      lot: 'funds',
      grantNanos: '30',
      remainingNanos: '30',
      limitNanos: '30',
      marginNanos: '10',
    };
    expect(a.importGrant(g)).toBe(true);
    const pool = { maxActive: 3, conservativeConcurrency: false };
    const held = ['one', 'two'].map((key) =>
      a.reserve({ ...request, poolId: 'funds', cap: 7n, key }, pool),
    );
    expect(held.filter(Boolean)).toHaveLength(2);
    // The third hold still has a free slot but the usable balance cannot fund it.
    expect(b.reserve({ ...request, poolId: 'funds', cap: 7n, key: 'three' }, pool)).toBeNull();
    const state = b.status('funds');
    expect(state.heldNanos).toBe('14');
    expect(BigInt(state.heldNanos) + BigInt(state.spentNanos)).toBeLessThanOrEqual(20n);
    expect(a.settle(held[0]!, 3n, grant.proof)).toBe(true);
    expect(b.reserve({ ...request, poolId: 'funds', cap: 7n, key: 'three' }, pool)).toBeTruthy();
    expect(b.reserve({ ...request, poolId: 'funds', cap: 7n, key: 'four' }, pool)).toBeNull();
  }));

test('conservative concurrency stays single-flight unless the pool opts in', () =>
  fixture((a, b) => {
    const g = {
      ...grant,
      poolId: 'fresh',
      lot: 'new',
      grantNanos: '80000000000',
      remainingNanos: '80000000000',
      limitNanos: '72000000000',
      marginNanos: '8010000000',
    };
    expect(a.importGrant(g)).toBe(true);
    const permit = { revision: 1, manifestHash: g.manifestHash, proof: grant.proof };
    expect(a.authorizeConservative('fresh', permit)).toBe(true);
    const r = { ...request, poolId: 'fresh', conservative: true };
    const single = { maxActive: 3, conservativeConcurrency: false };
    const opted = { maxActive: 3, conservativeConcurrency: true };
    const first = a.reserve(r, single)!;
    expect(first).toBeTruthy();
    expect(b.reserve({ ...r, key: 'next' }, single)).toBeNull();
    // The opt-in binds to the pool configuration; a reservation cannot smuggle it in.
    const smuggled = { ...r, key: 'second', conservativeConcurrency: true };
    expect(b.reserve(smuggled, single)).toBeNull();
    expect(b.reserve({ ...r, key: 'second' }, opted)).toBeTruthy();
    const scoped = { consumer: r.consumer, limit: 100n, conservative: true };
    expect(
      b.status('fresh', 1, g.manifestHash, g.kind, g.credentialHash, {
        ...scoped,
        conservativeConcurrency: true,
        maxActive: 3,
      }).available,
    ).toBe(true);
    expect(
      b.status('fresh', 1, g.manifestHash, g.kind, g.credentialHash, scoped).available,
    ).toBe(false);
    expect(a.reserve({ ...r, key: 'third' }, opted)).toBeTruthy();
    expect(b.reserve({ ...r, key: 'fourth' }, opted)).toBeNull();
    expect(b.reserve({ ...r, key: 'bg', background: true }, opted)).toBeNull();
    expect(a.settle(first, 3n, grant.proof)).toBe(true);
    expect(b.reserve({ ...r, key: 'next' })).toBeNull();
  }));

test('conservative approval carries debits, blocks unknown sends and cannot survive suspension', () =>
  fixture((a, b) => {
    const id = a.reserve(request)!;
    expect(a.settle(id, 4n, grant.proof)).toBe(true);
    a.suspend('claude');
    const permit = { revision: 1, manifestHash: grant.manifestHash, proof: grant.proof };
    expect(a.authorizeConservative('claude', permit)).toBe(false);
    const g = {
      ...grant,
      lot: 'new',
      grantNanos: '80000000000',
      remainingNanos: '80000000000',
      limitNanos: '72000000000',
      marginNanos: '8010000000',
      poolId: 'fresh',
    };
    expect(a.importGrant(g)).toBe(true);
    const r = { ...request, poolId: 'fresh', key: 'test', conservative: true };
    expect(a.reserve(r)).toBeNull();
    expect(a.authorizeConservative('fresh', permit)).toBe(true);
    const first = a.reserve(r)!;
    expect(first).toBeTruthy();
    expect(b.reserve({ ...r, key: 'next' })).toBeNull();
    expect(b.settle(first, 3n, grant.proof)).toBe(true);
    expect(b.audit('fresh').reconciled).toBe(false);
    expect(b.audit('fresh').reportedPaidNanos).toBeNull();
    expect(b.status('fresh', 1, g.manifestHash, g.kind, g.credentialHash, r).usableNanos).toBe(
      '97',
    );
    expect(b.reserve(r)).toBeNull();
    expect(b.reserve({ ...r, key: 'next', conservative: false })).toBeNull();
    expect(b.reserve({ ...r, key: 'next' })).toBeTruthy();
    a.suspend('fresh');
    expect(b.authorizeConservative('fresh', permit)).toBe(false);
    expect(b.reserve({ ...r, key: 'later' })).toBeNull();
  }));

test('rounded observation refresh preserves debits and never invents paid evidence', () =>
  fixture((a, b) => {
    const g = {
      ...grant,
      poolId: 'renew',
      lot: 'renew',
      observedAt: now - 500,
      grantNanos: '52000000000',
      remainingNanos: '52000000000',
      marginNanos: '5210000000',
      limitNanos: '46790000000',
    };
    expect(a.importGrant(g)).toBe(true);
    expect(
      a.authorizeConservative(g.poolId, {
        revision: 1,
        manifestHash: g.manifestHash,
        proof: g.proof,
      }),
    ).toBe(true);
    const id = a.reserve({ ...request, poolId: g.poolId, conservative: true, cap: 10n })!;
    const fresh = {
      revision: 1,
      lot: g.lot,
      org: g.org,
      observedAt: Date.now(),
      remainingNanos: g.remainingNanos,
      manifestHash: g.manifestHash,
      proof: 'c'.repeat(64),
      autoRecharge: false,
      exclusive: true,
      pricesConfirmed: true,
    };
    expect(b.refreshConservative(g.poolId, fresh)).toBe(false);
    expect(a.settle(id, 6n, grant.proof)).toBe(true);
    fresh.observedAt = Date.now();
    expect(b.refreshConservative(g.poolId, { ...fresh, lot: 'other' })).toBe(false);
    expect(b.refreshConservative(g.poolId, fresh)).toBe(true);
    expect(b.refreshConservative(g.poolId, fresh)).toBe(false);
    expect(a.audit(g.poolId)).toMatchObject({
      revision: 2,
      spentNanos: '6',
      usableNanos: '46789999994',
      reportedPaidNanos: null,
      reconciled: false,
    });
    a.suspend(g.poolId);
    expect(
      b.refreshConservative(g.poolId, {
        ...fresh,
        revision: 2,
        observedAt: Date.now(),
        proof: 'd'.repeat(64),
      }),
    ).toBe(false);
  }));

const cycleGrant = {
  ...grant,
  poolId: 'cycle',
  lot: 'current-lot',
  grantNanos: '52000000000',
  remainingNanos: '51960000000',
  marginNanos: '5210000000',
  limitNanos: '46790000000',
  expiresAt: now + 10 * 86400000,
};
const cycleRequest = { ...request, poolId: 'cycle', conservative: true, limit: 50000000000n };
const approval = {
  monthlyNanos: '100000000000',
  org: cycleGrant.org,
  lot: cycleGrant.lot,
  manifestHash: grant.manifestHash,
  revision: 1,
  generation: 1,
  statementProof: grant.proof,
  remainingNanos: cycleGrant.remainingNanos,
  expiresAt: cycleGrant.expiresAt,
  extraSpendNanos: '0',
  excludedPrepaidNanos: '0',
};
function prepareCycle(a: Ledger) {
  expect(a.importGrant(cycleGrant)).toBe(true);
  expect(a.authorizeLot('cycle', approval)).toBe(false);
  expect(
    a.authorizeConservative('cycle', {
      revision: 1,
      proof: grant.proof,
      manifestHash: grant.manifestHash,
    }),
  ).toBe(true);
}
test('lot authorization survives the daily deadline only on its bound conservative pool', () =>
  fixture((a, b) => {
    prepareCycle(a);
    for (const bad of [
      { monthlyNanos: '51000000000' },
      { expiresAt: approval.expiresAt + 1 },
      { statementProof: '1'.repeat(64) },
      { lot: 'future' },
      { revision: 2 },
      { org: 'other' },
      { generation: 2 },
      { manifestHash: 'c'.repeat(64) },
      { remainingNanos: '52000000000' },
      { extraSpendNanos: '1' },
      { excludedPrepaidNanos: '1' },
    ])
      expect(b.authorizeLot('cycle', { ...approval, ...bad })).toBe(false);
    const active = a.reserve(cycleRequest)!;
    expect(b.authorizeLot('cycle', approval)).toBe(false);
    expect(b.settle(active, 5n, grant.proof)).toBe(true);
    expect(a.authorizeLot('cycle', approval)).toBe(true);
    expect(b.authorizeLot('cycle', approval)).toBe(false);
    const clock = Date.now;
    try {
      Date.now = () => now + 3 * 86400000;
      expect(b.status('claude').available).toBe(false);
      expect(a.audit('cycle')).toMatchObject({
        state: 'ready',
        spentNanos: '5',
        usableNanos: '46749999995',
        reportedPaidNanos: null,
        reconciled: false,
      });
      expect(b.supervise('cycle').alerts).not.toContain('guarded');
      expect(a.status('cycle').evidenceUntil).toBe(approval.expiresAt);
      expect(b.reserve({ ...cycleRequest, key: 'new', background: true })).toBeNull();
      expect(b.reserve({ ...cycleRequest, key: 'new', conservative: false })).toBeNull();
      expect(b.reserve({ ...cycleRequest, key: 'new', cap: 46749999996n })).toBeNull();
      const next = b.reserve({ ...cycleRequest, key: 'new' })!;
      expect(next).toBeTruthy();
      expect(a.reserve({ ...cycleRequest, key: 'other' })).toBeNull();
      expect(a.settle(next, 3n, grant.proof)).toBe(true);
      Date.now = () => approval.expiresAt - 3600000;
      expect(b.status('cycle').available).toBe(false);
      expect(a.reserve({ ...cycleRequest, key: 'after' })).toBeNull();
      Date.now = () => approval.expiresAt;
      expect(a.audit('cycle').state).toBe('expired');
    } finally {
      Date.now = clock;
    }
  }));
test('revocation restores original evidence bounds and cannot re-enable a stale statement', () =>
  fixture((a, b) => {
    prepareCycle(a);
    expect(a.authorizeLot('cycle', approval)).toBe(true);
    expect(b.revokeLot('cycle', 2)).toBe(false);
    expect(b.revokeLot('cycle', 1)).toBe(true);
    expect(a.status('cycle').evidenceUntil).toBe(cycleGrant.evidenceUntil);
    expect(a.authorizeLot('cycle', approval)).toBe(false);
    const clock = Date.now;
    try {
      Date.now = () => now + 86400000;
      expect(b.authorizeLot('cycle', approval)).toBe(false);
      expect(b.reserve(cycleRequest)).toBeNull();
    } finally {
      Date.now = clock;
    }
  }));
test('a new statement or stop cancels the exception and does not manufacture another reading', () =>
  fixture((a, b) => {
    prepareCycle(a);
    expect(a.authorizeLot('cycle', approval)).toBe(true);
    const clock = Date.now;
    try {
      Date.now = () => now + 10000;
      const newer = { ...cycleGrant, observedAt: Date.now(), revision: 2, proof: 'f'.repeat(64) };
      expect(a.importGrant(newer)).toBe(true);
      expect(b.status('cycle').evidenceUntil).toBe(newer.evidenceUntil);
      expect(
        a.authorizeConservative('cycle', {
          revision: 2,
          proof: newer.proof,
          manifestHash: grant.manifestHash,
        }),
      ).toBe(true);
      expect(
        b.authorizeLot('cycle', { ...approval, revision: 2, statementProof: newer.proof }),
      ).toBe(true);
      expect(a.suspend('cycle')).toBe(true);
      expect(b.status('cycle').available).toBe(false);
      expect(b.status('cycle').evidenceUntil).toBe(newer.evidenceUntil);
    } finally {
      Date.now = clock;
    }
  }));
test('purchased funds remain excluded and a grant cannot be authorized from stale evidence', () =>
  fixture((a, b) => {
    const g = {
      ...cycleGrant,
      noPurchasedFunds: false,
      excludedPrepaidNanos: '19990000000',
      grantNanos: '200000000000',
      remainingNanos: '199920000000',
      marginNanos: '20010000000',
      limitNanos: '179980000000',
    };
    const p = {
      ...approval,
      remainingNanos: g.remainingNanos,
      monthlyNanos: g.grantNanos,
      excludedPrepaidNanos: g.excludedPrepaidNanos,
    };
    expect(a.importGrant(g)).toBe(true);
    expect(
      a.authorizeConservative('cycle', {
        revision: 1,
        proof: grant.proof,
        manifestHash: grant.manifestHash,
      }),
    ).toBe(true);
    const clock = Date.now;
    try {
      Date.now = () => now + 86400000;
      expect(a.authorizeLot('cycle', p)).toBe(false);
      Date.now = clock;
      expect(a.authorizeLot('cycle', { ...p, excludedPrepaidNanos: '0' })).toBe(false);
      expect(a.authorizeLot('cycle', p)).toBe(true);
      expect(b.lotStatus('cycle')).toMatchObject({
        basis: 'current-grant',
        observationUntil: g.evidenceUntil,
        observedAt: g.observedAt,
        cutoff: g.expiresAt - 3600000,
      });
      Date.now = () => now + 86400000;
      expect(b.status('cycle').usableNanos).toBe('179910000000');
      expect(b.reserve({ ...cycleRequest, limit: 200000000000n, cap: 179910000001n })).toBeNull();
      expect(a.suspend('cycle')).toBe(true);
      expect(b.reserve(cycleRequest)).toBeNull();
      expect(b.lotStatus('cycle')?.basis).toBe('observation');
    } finally {
      Date.now = clock;
    }
  }));
