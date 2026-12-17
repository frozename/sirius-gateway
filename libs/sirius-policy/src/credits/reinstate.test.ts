import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Ledger, SUPERVISION_STOP } from './ledger';

const pool = 'agentic';
const hex = (c: string) => c.repeat(64);
const base = () => {
  const now = Date.now();
  return {
    credentialHash: hex('e'),
    poolId: pool,
    kind: 'anthropic',
    org: 'public-org',
    lot: 'december',
    generation: 1,
    revision: 1,
    issuedAt: now - 1000,
    observedAt: now,
    expiresAt: now + 86400000,
    evidenceUntil: now + 3600000,
    grantNanos: '80000000000',
    remainingNanos: '80000000000',
    limitNanos: '72000000000',
    marginNanos: '8010000000',
    externalNanos: '0',
    proof: hex('b'),
    manifestHash: hex('a'),
    isolated: true,
    noPaidLiability: true,
    autoRecharge: false,
    noPurchasedFunds: true,
    exclusive: true,
    pricesConfirmed: true,
  };
};
let n = 0;
const request = () => ({
  kind: 'anthropic',
  credentialHash: hex('e'),
  poolId: pool,
  generation: 1,
  consumer: 'agent',
  key: 'k' + ++n,
  digest: hex('f'),
  cap: 7n,
  limit: 100000n,
  manifestHash: hex('a'),
  model: 'review',
  conservative: true,
});
const evidence = { reason: 'provider invoice matched the held attempt', proof: hex('9') };

type Ctx = {
  l: Ledger;
  path: string;
  grant: ReturnType<typeof base>;
  restate: (patch?: Record<string, unknown>) => boolean;
  timerStop: () => string;
  raw: (sql: string, ...p: (string | number)[]) => void;
  actions: () => string[];
};
function fixture(fn: (c: Ctx) => void | Promise<void>) {
  return async () => {
    const dir = mkdtempSync(tmpdir() + '/sirius-reinstate-');
    const path = dir + '/ledger';
    const l = new Ledger(path, true);
    const grant = base();
    let revision = 1;
    const ctx: Ctx = {
      l,
      path,
      grant,
      restate(patch = {}) {
        const now = Date.now();
        revision++;
        return l.importGrant({
          ...grant,
          revision,
          observedAt: now,
          evidenceUntil: now + 3600000,
          proof: hex(String(revision % 10)),
          ...patch,
        });
      },
      // A conservative call whose hold the supervision timer stops after 120 s.
      timerStop() {
        const id = l.reserve(request())!;
        expect(id).toBeString();
        ctx.raw('UPDATE attempts SET sent=sent-180000 WHERE id=?', id);
        const s = l.supervise(pool);
        expect(s.alerts).toContain('overdue');
        expect(s.state).toBe('suspended');
        return id;
      },
      raw(sql, ...p) {
        const db = new Database(path, { readwrite: true });
        try {
          db.run(sql, p);
        } finally {
          db.close();
        }
      },
      actions: () => l.history(pool).map((r) => (r as { action: string }).action),
    };
    try {
      expect(l.importGrant(grant)).toBe(true);
      expect(
        l.authorizeConservative(pool, { revision: 1, manifestHash: hex('a'), proof: hex('c') }),
      ).toBe(true);
      await fn(ctx);
    } finally {
      l.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
const tick = () => Bun.sleep(3);
const authorize = (l: Ledger, revision: number, proof = hex('d')) =>
  l.authorizeConservative(pool, { revision, manifestHash: hex('a'), proof });
const refusal = (r: unknown) => (r as { refused?: string }).refused;

test(
  'success: stop, resolve, import, reinstate, authorize-conservative, a served call',
  fixture(async ({ l, restate, timerStop, actions }) => {
    const id = timerStop();
    // Without reinstate the timer stop keeps the pool id out of conservative dispatch.
    expect(l.resolveHeld(pool, id, 7n, hex('8'))).toBe(true);
    await tick();
    expect(restate()).toBe(true);
    expect(authorize(l, 2)).toBe(false);
    const r = l.reinstate(pool, evidence);
    expect(r).toMatchObject({ reinstated: true, revision: 2 });
    const event = l.history(pool).at(-1) as { seq: number; action: string; detail: string };
    expect(event.action).toBe('reinstate');
    const detail = JSON.parse(event.detail);
    expect(detail).toMatchObject({ reason: evidence.reason, proof: evidence.proof, revision: 2 });
    expect(detail.covers).toEqual((r as { covers: number[] }).covers);
    expect(detail.stops).toEqual([
      expect.objectContaining({ seq: detail.covers[0], reason: SUPERVISION_STOP }),
    ]);
    expect(detail.at).toBeNumber();
    // Reinstate never authorizes by itself.
    expect(l.audit(pool)).toMatchObject({
      state: 'suspended',
      lastReinstate: { seq: event.seq, revision: 2, covers: detail.covers },
    });
    expect(l.reserve(request())).toBeNull();
    expect(authorize(l, 2)).toBe(true);
    expect(l.audit(pool).state).toBe('ready');
    const served = l.reserve(request())!;
    expect(served).toBeString();
    expect(l.settle(served, 3n, hex('7'))).toBe(true);
    expect(l.audit(pool).openAttempts).toBe(0);
    expect(actions()).toContain('reinstate');
  }),
);

test(
  'a later timer stop still blocks until reinstated again',
  fixture(async ({ l, restate, timerStop }) => {
    l.resolveHeld(pool, timerStop(), 7n, hex('8'));
    await tick();
    restate();
    expect(l.reinstate(pool, evidence)).toMatchObject({ reinstated: true });
    expect(authorize(l, 2)).toBe(true);
    const id = timerStop();
    expect(l.resolveHeld(pool, id, 7n, hex('6'))).toBe(true);
    await tick();
    restate();
    expect(authorize(l, 3, hex('5'))).toBe(false);
    // An earlier proof cannot be replayed for the new stop.
    expect(refusal(l.reinstate(pool, evidence))).toMatch(/proof already used/);
    expect(l.reinstate(pool, { ...evidence, proof: hex('4') })).toMatchObject({
      reinstated: true,
    });
    expect(authorize(l, 3, hex('5'))).toBe(true);
  }),
);

test(
  'a stop after the reinstate blocks authorization',
  fixture(async ({ l, restate, timerStop }) => {
    l.resolveHeld(pool, timerStop(), 7n, hex('8'));
    await tick();
    restate();
    expect(l.reinstate(pool, evidence)).toMatchObject({ reinstated: true });
    await tick();
    l.suspend(pool);
    // The operator stop is newer than the statement observation.
    expect(authorize(l, 2)).toBe(false);
  }),
);

test(
  'refuses malformed stdin',
  fixture(async ({ l, restate, timerStop }) => {
    l.resolveHeld(pool, timerStop(), 7n, hex('8'));
    await tick();
    restate();
    for (const bad of [
      undefined,
      {},
      { reason: '', proof: hex('9') },
      { reason: '   ', proof: hex('9') },
      { reason: 'ok', proof: 'not-a-hash' },
      { reason: 'ok', proof: hex('A') },
      { ...evidence, extra: 1 },
    ])
      expect(refusal(l.reinstate(pool, bad))).toMatch(/stdin must be/);
  }),
);

test(
  'refuses an unknown pool and a pool that is not stopped',
  fixture(({ l }) => {
    expect(refusal(l.reinstate('missing', evidence))).toBe('unknown pool');
    expect(refusal(l.reinstate(pool, evidence))).toBe('pool is not stopped');
  }),
);

test(
  'refuses a plain operator suspension (nothing to reinstate)',
  fixture(async ({ l, restate }) => {
    l.suspend(pool);
    await tick();
    restate();
    expect(refusal(l.reinstate(pool, evidence))).toMatch(/no supervision stop/);
    expect(authorize(l, 2)).toBe(true);
  }),
);

for (const [kind, label, setup] of [
  [
    'bound exceeded',
    /stop #\d+ \(bound exceeded\) is permanently non-reinstatable/,
    (c: Ctx) => {
      c.l.resolveHeld(pool, c.timerStop(), 9n, hex('8'));
    },
  ],
  [
    'conflicting settlement',
    /stop #\d+ \(conflicting settlement\) is permanently non-reinstatable/,
    (c: Ctx) => {
      const id = c.timerStop();
      c.l.resolveHeld(pool, id, 7n, hex('8'));
      c.l.settle(id, 6n, hex('8'));
    },
  ],
  [
    'restore',
    /stop #\d+ \(restore\) is permanently non-reinstatable/,
    (c: Ctx) => {
      c.l.resolveHeld(pool, c.timerStop(), 7n, hex('8'));
      c.raw(
        "INSERT INTO history(pool,action,at,detail) VALUES (?,'stop',?,?)",
        pool,
        Date.now(),
        JSON.stringify({ restore: hex('3') }),
      );
    },
  ],
  [
    'variance',
    /variance #\d+ is permanently non-reinstatable/,
    (c: Ctx) => {
      c.l.resolveHeld(pool, c.timerStop(), 7n, hex('8'));
      c.raw(
        "INSERT INTO history(pool,action,at,detail) VALUES (?,'variance',?,?)",
        pool,
        Date.now(),
        '{}',
      );
    },
  ],
] as const)
  test(
    `refuses a ${kind} and names it`,
    fixture(async (c) => {
      setup(c);
      await tick();
      c.restate();
      expect(refusal(c.l.reinstate(pool, evidence))).toMatch(label);
      expect(c.actions()).not.toContain('reinstate');
    }),
  );

test(
  'refuses while a hold is open',
  fixture(async ({ l, restate, timerStop }) => {
    timerStop();
    await tick();
    restate();
    expect(refusal(l.reinstate(pool, evidence))).toMatch(/1 open attempt/);
  }),
);

test(
  'refuses a hold closed by a late settlement instead of resolve',
  fixture(async ({ l, restate, timerStop }) => {
    const id = timerStop();
    expect(l.settle(id, 7n, hex('8'))).toBe(true);
    await tick();
    restate();
    expect(refusal(l.reinstate(pool, evidence))).toMatch(
      new RegExp(`hold ${id} open at stop #\\d+ was not resolved through resolve`),
    );
  }),
);

test(
  'refuses without a fresh statement after the latest stop',
  fixture(async ({ l, timerStop, restate }) => {
    l.resolveHeld(pool, timerStop(), 7n, hex('8'));
    expect(refusal(l.reinstate(pool, evidence))).toMatch(/no statement imported after stop/);
    // A statement imported after an earlier stop does not cover a later one.
    await tick();
    restate();
    await tick();
    l.suspend(pool);
    expect(refusal(l.reinstate(pool, evidence))).toMatch(/no statement imported after stop/);
  }),
);

test(
  'refuses a fresh statement at another generation or manifest',
  fixture(async ({ l, timerStop, restate, raw }) => {
    l.resolveHeld(pool, timerStop(), 7n, hex('8'));
    await tick();
    expect(restate({ generation: 2 })).toBe(true);
    expect(refusal(l.reinstate(pool, evidence))).toMatch(/same generation and manifestHash/);
    // Same generation with a changed manifest is already refused at import;
    // force one into history to prove reinstate checks it independently.
    raw(
      "UPDATE pools SET statement=json_set(statement,'$.generation',1,'$.manifestHash',?) WHERE pool=?",
      hex('0'),
      pool,
    );
    expect(refusal(l.reinstate(pool, evidence))).toMatch(/same generation and manifestHash/);
  }),
);

test(
  'refuses a fresh statement observed before the stop',
  fixture(async ({ l, timerStop, grant }) => {
    await tick();
    l.resolveHeld(pool, timerStop(), 7n, hex('8'));
    expect(
      l.importGrant({ ...grant, revision: 2, observedAt: grant.observedAt + 1, proof: hex('2') }),
    ).toBe(true);
    expect(refusal(l.reinstate(pool, evidence))).toMatch(/observed before stop/);
  }),
);

test(
  'authorize-conservative clears only supervision stops, even if a reinstate event lists another stop',
  fixture(async ({ l, restate, timerStop, raw }) => {
    l.resolveHeld(pool, timerStop(), 9n, hex('8'));
    const stops = l
      .history(pool)
      .filter((r) => (r as { action: string }).action === 'stop')
      .map((r) => (r as { seq: number }).seq);
    expect(stops).toHaveLength(2);
    await tick();
    restate();
    // A forged event that covers the bound stop as well must not clear it.
    raw(
      "INSERT INTO history(pool,action,at,detail) VALUES (?,'reinstate',?,?)",
      pool,
      Date.now(),
      JSON.stringify({ covers: stops, revision: 2 }),
    );
    expect(authorize(l, 2)).toBe(false);
  }),
);

test(
  'refuses a statement imported before the hold was resolved',
  fixture(async ({ l, restate, timerStop, actions }) => {
    const id = timerStop();
    await tick();
    // Import is allowed with the hold still open, but that observation cannot
    // reflect the final liability the later resolution settles.
    expect(restate()).toBe(true);
    expect(l.resolveHeld(pool, id, 7n, hex('8'))).toBe(true);
    expect(refusal(l.reinstate(pool, evidence))).toMatch(
      /history changed after statement #\d+; resolve every hold, then import a fresh statement/,
    );
    expect(actions()).not.toContain('reinstate');
    expect(authorize(l, 2)).toBe(false);
    // Importing again after the resolution makes the statement the newest event.
    await tick();
    expect(restate()).toBe(true);
    expect(l.reinstate(pool, evidence)).toMatchObject({ reinstated: true, revision: 3 });
    expect(authorize(l, 3)).toBe(true);
  }),
);

test(
  'refuses a second reinstate for stops already covered',
  fixture(async ({ l, restate, timerStop, actions }) => {
    l.resolveHeld(pool, timerStop(), 7n, hex('8'));
    await tick();
    restate();
    expect(l.reinstate(pool, evidence)).toMatchObject({ reinstated: true });
    expect(refusal(l.reinstate(pool, { ...evidence, proof: hex('4') }))).toMatch(
      /already reinstated; run authorize-conservative/,
    );
    expect(actions().filter((a) => a === 'reinstate')).toHaveLength(1);
    expect(authorize(l, 2)).toBe(true);
  }),
);
