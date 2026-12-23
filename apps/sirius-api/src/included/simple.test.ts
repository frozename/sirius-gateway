import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, linkSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { bound, cost, rates } from '@sirius/policy/credits/pricing';
import { admin } from './admin';
import { digest, loadIncluded } from './config';
import {
  assertSimpleDatabaseLocation,
  parseSimpleAmount,
  SIMPLE_APPLICATION_ID,
  SimpleStore,
  simpleMaxActive,
} from './simple';

const inventory = `apiVersion: llamactl/v1
kind: SiriusProviderList
providers: []
managedProviders:
  - schemaVersion: 1
    name: simple-openai
    kind: openai
    apiKeyRef: $SIRIUS_INCLUDED_O
    poolId: simple-a
    generation: 1
    mode: SIMPLE_CAP
    models:
      - upstreamModelId: gpt-6-luna
        publicModelIds: [openai-fast, openai-alt]
        protocol: responses
        priceVersion: gpt-6-luna-global-standard-20261212
`;

function client(extra: Record<string, unknown> = {}) {
  return {
    name: 'agent',
    classification: 'project-source',
    tokenHash: digest('token'),
    projects: ['approved-project'],
    aliases: ['openai-fast'],
    limitNanos: '9000000000',
    maxOutput: 1024,
    approvals: [],
    allowFunctions: false,
    agentic: false,
    ...extra,
  };
}

function configure(dir: string, policyClient = client()) {
  writeFileSync(dir + '/inventory.yaml', inventory);
  writeFileSync(dir + '/policy', JSON.stringify({ schemaVersion: 1, clients: [policyClient] }));
  Object.assign(process.env, {
    LLAMACTL_PROVIDERS_FILE: dir + '/inventory.yaml',
    SIRIUS_INCLUDED_POLICY: dir + '/policy',
    SIRIUS_SIMPLE_DB: dir + '/simple.db',
  });
}

function restoreEnv(old: NodeJS.ProcessEnv) {
  for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
  Object.assign(process.env, old);
}

function fakeClock() {
  const real = Date.now;
  const at = { value: real() };
  Date.now = () => at.value;
  return {
    advance(ms: number) {
      at.value += ms;
    },
    restore() {
      Date.now = real;
    },
  };
}

test('simple amounts require an explicit owner-facing unit', () => {
  expect(parseSimpleAmount('1nanos')).toBe('1');
  expect(parseSimpleAmount('5usd')).toBe('5000000000');
  expect(parseSimpleAmount('5.25usd')).toBe('5250000000');
  expect(parseSimpleAmount('$5.25')).toBe('5250000000');
  expect(parseSimpleAmount('0.000000001usd')).toBe('1');
  expect(parseSimpleAmount('250000000nanos')).toBe('250000000');
  for (const raw of [
    '',
    '1',
    '1.00',
    '0.5',
    'x',
    '-1usd',
    '1e6usd',
    '0.0000000001usd',
    '1nano USD',
    '$',
    '$1.0000000001',
  ])
    expect(() => parseSimpleAmount(raw)).toThrow();
});

test('simple store persists cap arithmetic, pause state, events and owner-only files', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-store-');
  const file = dir + '/simple.db';
  try {
    const db = new SimpleStore(file);
    db.setCap('simple-a', parseSimpleAmount('1.25usd'));
    db.addCap('simple-a', '250000000');
    const admitted = db.admit('simple-a', 100n);
    expect(admitted).toMatchObject({ accepted: true });
    if (!admitted.accepted) throw Error('admission refused');
    db.settleReservation(admitted.reservation.id, 100n, 'settle', {
      actualNanos: '100',
    });
    db.setPaused('simple-a', true);
    expect(db.status('simple-a')).toMatchObject({
      capNanos: '1500000000',
      spentNanos: '100',
      remainingNanos: '1499999900',
      paused: true,
    });
    db.setPaused('simple-a', false);
    db.close();
    // SQLite removes the sidecars on the last close on some platforms, so only
    // the files that still exist must be owner-only.
    for (const suffix of ['', '-shm', '-wal'])
      if (existsSync(file + suffix)) expect(statSync(file + suffix).mode & 0o777).toBe(0o600);
    const reopened = new SimpleStore(file);
    try {
      const status = reopened.status('simple-a');
      expect(status).toMatchObject({
        capNanos: '1500000000',
        spentNanos: '100',
        paused: false,
      });
      expect(status.events.map((event) => event.action)).toEqual([
        'resume',
        'pause',
        'settle',
        'add-cap',
        'set-cap',
      ]);
      expect(status.events).toHaveLength(5);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('simple admin subcommands mutate and report the isolated pool', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-admin-');
  const old = { ...process.env };
  try {
    configure(dir);
    expect(() => admin(['simple', 'set-cap', 'simple-a', '1250000000'])).toThrow();
    expect(admin(['simple', 'set-cap', 'simple-a', '1.25usd'])).toMatchObject({
      amountNanos: '1250000000',
      amountUsd: '1.25',
      capNanos: '1250000000',
      spentNanos: '0',
      remainingNanos: '1250000000',
      paused: false,
    });
    expect(admin(['simple', 'add', 'simple-a', '$0.25'])).toMatchObject({
      amountNanos: '250000000',
      amountUsd: '0.25',
      capNanos: '1500000000',
    });
    expect(admin(['simple', 'pause', 'simple-a'])).toMatchObject({
      paused: true,
    });
    expect(admin(['simple', 'resume', 'simple-a'])).toMatchObject({
      paused: false,
    });
    const status = admin(['simple', 'status', 'simple-a']) as {
      events: { action: string }[];
    };
    expect(status.events.map((event) => event.action).slice(0, 4)).toEqual([
      'resume',
      'pause',
      'add-cap',
      'set-cap',
    ]);
    expect(admin(['simple', 'status'])).toHaveLength(1);
    expect(admin(['simple', 'status', 'other-pool'])).toBe(false);
    expect(admin(['simple', 'set-cap', 'other-pool', '1'])).toBe(false);
  } finally {
    restoreEnv(old);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('simple admin lists, charges and releases open reservations', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-reservation-admin-');
  const old = { ...process.env };
  const time = fakeClock();
  try {
    configure(dir);
    expect(admin(['simple', 'set-cap', 'simple-a', '1.00usd'])).toMatchObject({
      capNanos: '1000000000',
    });
    const db = new SimpleStore(dir + '/simple.db');
    let firstId: string;
    try {
      const first = db.admit('simple-a', 250000000n);
      if (!first.accepted) throw Error('first admission refused');
      firstId = first.reservation.id;
    } finally {
      db.close();
    }

    time.advance(5000);
    expect(admin(['simple', 'reservations', 'simple-a'])).toEqual([
      {
        id: firstId,
        ageMs: 5000,
        estimateNanos: '250000000',
        estimateUsd: '0.25',
      },
    ]);
    expect(admin(['simple', 'charge', 'simple-a', firstId])).toMatchObject({
      reservationId: firstId,
      reservationState: 'settled',
      estimateNanos: '250000000',
      estimateUsd: '0.25',
      spentNanos: '250000000',
      heldNanos: '0',
      openReservations: 0,
    });

    const secondStore = new SimpleStore(dir + '/simple.db');
    let secondId: string;
    try {
      const second = secondStore.admit('simple-a', 125000000n);
      if (!second.accepted) throw Error('second admission refused');
      secondId = second.reservation.id;
    } finally {
      secondStore.close();
    }
    expect(admin(['simple', 'release', 'simple-a', secondId])).toMatchObject({
      reservationId: secondId,
      reservationState: 'released',
      estimateNanos: '125000000',
      estimateUsd: '0.125',
      spentNanos: '250000000',
      heldNanos: '0',
      openReservations: 0,
      warning:
        'Use release only for a call known not to have been billed; a live call that later completes is still charged.',
    });
    expect(admin(['simple', 'reservations', 'simple-a'])).toEqual([]);
    expect(admin(['simple', 'charge', 'other-pool', firstId])).toBe(false);
  } finally {
    time.restore();
    restoreEnv(old);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('simple admin CLI runs without stdin JSON and prints machine-readable status', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-cli-');
  const old = { ...process.env };
  try {
    configure(dir);
    admin(['simple', 'set-cap', 'simple-a', '1.25usd']);
    const root = resolve(import.meta.dir, '../../../..');
    const result = Bun.spawnSync({
      cmd: ['bun', 'apps/sirius-api/src/included/admin.ts', 'simple', 'status', 'simple-a'],
      cwd: root,
      env: process.env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      poolId: 'simple-a',
      capNanos: '1250000000',
      spentNanos: '0',
      remainingNanos: '1250000000',
      paused: false,
    });
    expect(result.stderr.toString()).toBe('');
  } finally {
    restoreEnv(old);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('simple admission persists intent, holds capacity and releases by reservation id', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-intent-');
  const file = dir + '/simple.db';
  try {
    const db = new SimpleStore(file);
    try {
      db.setCap('simple-a', '1000000000');
      const admitted = db.admit('simple-a', 250000000n);
      expect(admitted).toMatchObject({ accepted: true });
      if (!admitted.accepted) throw Error('admission refused');
      expect(admitted.reservation).toMatchObject({
        poolId: 'simple-a',
        estimateNanos: '250000000',
        state: 'open',
      });
      expect(db.status('simple-a')).toMatchObject({
        spentNanos: '0',
        heldNanos: '250000000',
        openReservations: 1,
      });
      expect(db.admit('simple-a', 1n)).toEqual({
        accepted: false,
        reason: 'busy',
      });
      db.releaseReservation(admitted.reservation.id, {
        reason: 'test-complete',
      });
      expect(db.reservation(admitted.reservation.id)).toMatchObject({
        state: 'released',
      });
      expect(db.status('simple-a')).toMatchObject({
        heldNanos: '0',
        openReservations: 0,
      });
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a released simple reservation never self-charges but a late settle charges once', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-late-settle-');
  const file = dir + '/simple.db';
  const time = fakeClock();
  try {
    const db = new SimpleStore(file);
    try {
      db.setCap('simple-a', '1000000000');
      const admitted = db.admit('simple-a', 250000000n);
      if (!admitted.accepted) throw Error('admission refused');
      db.releaseReservation(admitted.reservation.id, {
        reason: 'test-release',
      });
      time.advance(150001);
      expect(db.status('simple-a')).toMatchObject({
        spentNanos: '0',
        heldNanos: '0',
        openReservations: 0,
      });
      expect(db.reservation(admitted.reservation.id)).toMatchObject({
        state: 'released',
      });

      db.settleReservation(admitted.reservation.id, 100000000n, 'settle', {
        actualNanos: '100000000',
      });
      expect(db.reservation(admitted.reservation.id)).toMatchObject({
        state: 'settled',
      });
      expect(db.status('simple-a').spentNanos).toBe('100000000');
      db.settleReservation(admitted.reservation.id, 200000000n, 'settle', {
        actualNanos: '200000000',
      });
      expect(db.status('simple-a').spentNanos).toBe('100000000');
      expect(
        db.events('simple-a', 10).filter((event) => event.action === 'late-settle'),
      ).toHaveLength(1);
      expect(db.events('simple-a', 10).some((event) => event.action === 'settle')).toBe(false);
    } finally {
      db.close();
    }
  } finally {
    time.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two simple stores on one database file cannot both admit the pool', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-shared-');
  const file = dir + '/simple.db';
  let one: SimpleStore | undefined;
  let two: SimpleStore | undefined;
  try {
    one = new SimpleStore(file);
    one.setCap('simple-a', '1000000000');
    const first = one.admit('simple-a', 100000000n);
    two = new SimpleStore(file);
    const second = two.admit('simple-a', 100000000n);
    expect(first.accepted).toBe(true);
    expect(second).toEqual({ accepted: false, reason: 'busy' });
    if (!first.accepted) throw Error('first admission refused');
    two.releaseReservation(first.reservation.id, { reason: 'test-complete' });
    expect(two.admit('simple-a', 100000000n).accepted).toBe(true);
  } finally {
    two?.close();
    one?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('simple startup recovery waits for the age bound and then charges once', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-recovery-');
  const file = dir + '/simple.db';
  const time = fakeClock();
  try {
    const db = new SimpleStore(file);
    let id: string;
    try {
      db.setCap('simple-a', '1000000000');
      const admitted = db.admit('simple-a', 250000000n);
      if (!admitted.accepted) throw Error('admission refused');
      id = admitted.reservation.id;
    } finally {
      db.close();
    }

    const fresh = new SimpleStore(file);
    try {
      expect(fresh.status('simple-a')).toMatchObject({
        spentNanos: '0',
        heldNanos: '250000000',
        openReservations: 1,
      });
      expect(fresh.admit('simple-a', 1n)).toEqual({
        accepted: false,
        reason: 'busy',
      });
    } finally {
      fresh.close();
    }

    time.advance(150001);
    const recovered = new SimpleStore(file);
    try {
      expect(recovered.reservation(id)).toMatchObject({ state: 'settled' });
      expect(recovered.status('simple-a')).toMatchObject({
        spentNanos: '250000000',
        heldNanos: '0',
        openReservations: 0,
      });
      expect(
        recovered.events('simple-a', 10).filter((event) => event.action === 'crash-recovered'),
      ).toHaveLength(1);
      expect(recovered.events('simple-a', 1)[0]).toMatchObject({
        action: 'crash-recovered',
        detail: { reservationId: id, estimateNanos: '250000000' },
      });
    } finally {
      recovered.close();
    }

    const reopened = new SimpleStore(file);
    try {
      expect(reopened.status('simple-a').spentNanos).toBe('250000000');
      expect(
        reopened.events('simple-a', 10).filter((event) => event.action === 'crash-recovered'),
      ).toHaveLength(1);
    } finally {
      reopened.close();
    }
  } finally {
    time.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('simple admission recovers an expired open reservation before accepting again', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-admission-recovery-');
  const file = dir + '/simple.db';
  const time = fakeClock();
  try {
    const db = new SimpleStore(file);
    try {
      db.setCap('simple-a', '1000000000');
      const stale = db.admit('simple-a', 250000000n);
      if (!stale.accepted) throw Error('initial admission refused');
      time.advance(149999);
      expect(db.admit('simple-a', 250000000n)).toEqual({
        accepted: false,
        reason: 'busy',
      });
      time.advance(2);
      const next = db.admit('simple-a', 100000000n);
      expect(next.accepted).toBe(true);
      expect(db.reservation(stale.reservation.id)).toMatchObject({
        state: 'settled',
      });
      expect(db.status('simple-a')).toMatchObject({
        spentNanos: '250000000',
        heldNanos: '100000000',
        openReservations: 1,
      });
      expect(
        db.events('simple-a', 10).filter((event) => event.action === 'crash-recovered'),
      ).toHaveLength(1);
      if (!next.accepted) throw Error('recovery admission refused');
      db.releaseReservation(next.reservation.id, { reason: 'test-complete' });
    } finally {
      db.close();
    }
  } finally {
    time.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('simple admission applies recovered spend before the cap decision', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-recovery-cap-');
  const file = dir + '/simple.db';
  const time = fakeClock();
  try {
    const db = new SimpleStore(file);
    try {
      db.setCap('simple-a', '349000000');
      const stale = db.admit('simple-a', 250000000n);
      if (!stale.accepted) throw Error('initial admission refused');
      time.advance(150001);
      expect(db.admit('simple-a', 100000000n)).toEqual({
        accepted: false,
        reason: 'cap',
      });
      expect(db.reservation(stale.reservation.id)).toMatchObject({
        state: 'settled',
      });
      expect(db.status('simple-a')).toMatchObject({
        spentNanos: '250000000',
        heldNanos: '0',
        openReservations: 0,
      });
    } finally {
      db.close();
    }
  } finally {
    time.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('simple store migrates a version one file and stamps a distinct application id', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-migration-');
  const file = dir + '/simple.db';
  try {
    const raw = new Database(file, {
      create: true,
      readwrite: true,
      strict: true,
    });
    raw.exec(`CREATE TABLE pool (
      pool_id TEXT PRIMARY KEY,
      cap_nanos TEXT NOT NULL,
      spent_nanos TEXT NOT NULL,
      paused INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE event (
      seq INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      pool_id TEXT NOT NULL,
      action TEXT NOT NULL,
      detail TEXT NOT NULL
    );
    INSERT INTO pool VALUES ('simple-a','1000000000','7',0,1);
    PRAGMA user_version=1;`);
    raw.close();
    const db = new SimpleStore(file);
    try {
      expect(db.status('simple-a')).toMatchObject({
        capNanos: '1000000000',
        spentNanos: '7',
      });
      expect(db.admit('simple-a', 1n).accepted).toBe(true);
    } finally {
      db.close();
    }
    const probe = new Database(file, { readonly: true });
    try {
      expect(probe.query<{ user_version: number }, []>('PRAGMA user_version').get()).toEqual({
        user_version: 2,
      });
      expect(probe.query<{ application_id: number }, []>('PRAGMA application_id').get()).toEqual({
        application_id: SIMPLE_APPLICATION_ID,
      });
    } finally {
      probe.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('simple events bound each pool and refusals update one counted row', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-events-');
  const file = dir + '/simple.db';
  try {
    const db = new SimpleStore(file);
    try {
      for (let i = 0; i < 3; i++) db.record('simple-a', 'cap-refused', { reservedNanos: '1' });
      const refused = db.events('simple-a', 10);
      expect(refused).toHaveLength(1);
      expect(refused[0]?.detail).toMatchObject({
        count: 3,
        reservedNanos: '1',
      });
      for (let i = 0; i < 1005; i++) db.record('simple-b', 'probe', { n: i });
      const bounded = db.events('simple-b', 1100);
      expect(bounded).toHaveLength(1000);
      expect(bounded[0]?.detail).toMatchObject({ n: 1004 });
      expect(bounded[999]?.detail).toMatchObject({ n: 5 });
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('simple refusal coalescing bumps sequence so trimming keeps a live counter', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-refusal-trim-');
  const file = dir + '/simple.db';
  try {
    const db = new SimpleStore(file);
    try {
      let refusals = 1;
      db.record('simple-a', 'cap-refused', { reservedNanos: '1' });
      for (let round = 0; round < 12; round++) {
        for (let i = 0; i < 100; i++) db.record('simple-a', 'probe', { round, i });
        db.record('simple-a', 'cap-refused', { reservedNanos: '1' });
        refusals += 1;
      }
      const refused = db.events('simple-a', 1100).find((event) => event.action === 'cap-refused');
      expect(refused?.detail).toMatchObject({ count: refusals });
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('simple and included database paths refuse hard-linked or identical targets', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-alias-');
  const old = { ...process.env };
  try {
    const ledger = dir + '/ledger.db';
    const simple = dir + '/simple.db';
    writeFileSync(ledger, '');
    linkSync(ledger, simple);
    Object.assign(process.env, {
      SIRIUS_INCLUDED_DB: ledger,
      SIRIUS_SIMPLE_DB: simple,
    });
    expect(() => assertSimpleDatabaseLocation()).toThrow();
    expect(() => new SimpleStore(simple)).toThrow();
    Object.assign(process.env, { SIRIUS_SIMPLE_DB: ledger });
    expect(() => assertSimpleDatabaseLocation()).toThrow();
  } finally {
    restoreEnv(old);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settled usage never exceeds the admitted bound across model cache and output mixes', () => {
  const cacheMixes = [
    { plain: 1000, read: 0, write: 0 },
    { plain: 1000, read: 500, write: 0 },
    { plain: 1000, read: 0, write: 500 },
    { plain: 1000, read: 250, write: 250 },
    { plain: 200000, read: 50000, write: 1000 },
    { plain: 270000, read: 2000, write: 1000 },
    { plain: 900000, read: 50000, write: 25000 },
  ];
  for (const model of Object.keys(rates) as (keyof typeof rates)[]) {
    for (const maxOutput of [16, 1024, 32768]) {
      const admitted = bound(model, maxOutput);
      for (const mix of cacheMixes) {
        for (const outputTokens of [0, Math.min(16, maxOutput), maxOutput]) {
          const inputTokens = model.startsWith('gpt-')
            ? mix.plain + mix.read + mix.write
            : mix.plain;
          const usage = model.startsWith('gpt-')
            ? {
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                input_tokens_details: {
                  cached_tokens: mix.read,
                  cache_write_tokens: mix.write,
                },
              }
            : {
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                cache_read_input_tokens: mix.read,
                cache_creation_input_tokens: mix.write,
              };
          expect(cost(model, usage)).toBeLessThanOrEqual(admitted);
        }
      }
    }
  }
});

test('simple client policy knobs reload without changing the manifest hash', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-policy-');
  const old = { ...process.env };
  try {
    configure(dir);
    const base = loadIncluded().manifestHash;
    for (const next of [
      client({ maxOutput: 16384 }),
      client({ maxOutput: 32768, limitNanos: '1' }),
      client({ aliases: ['openai-alt'] }),
      client({ agentic: true, allowFunctions: true }),
    ]) {
      writeFileSync(dir + '/policy', JSON.stringify({ schemaVersion: 1, clients: [next] }));
      expect(loadIncluded().manifestHash).toBe(base);
    }
  } finally {
    restoreEnv(old);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SIRIUS_SIMPLE_MAX_ACTIVE admits that many open reservations and holds each against the cap', () => {
  const prior = process.env.SIRIUS_SIMPLE_MAX_ACTIVE;
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-active-');
  try {
    process.env.SIRIUS_SIMPLE_MAX_ACTIVE = '3';
    expect(simpleMaxActive()).toBe(3);
    const db = new SimpleStore(dir + '/simple.db');
    try {
      db.setCap('simple-a', '1000000000');
      const first = db.admit('simple-a', 300000000n);
      const second = db.admit('simple-a', 300000000n);
      const third = db.admit('simple-a', 300000000n);
      expect([first, second, third].map((item) => item.accepted)).toEqual([true, true, true]);
      expect(db.admit('simple-a', 1n)).toEqual({ accepted: false, reason: 'busy' });
      if (!first.accepted) throw Error('admission refused');
      db.releaseReservation(first.reservation.id, { reason: 'test-complete' });
      // Two reservations still hold 600000000 of the 1000000000 cap: 500000000 cannot fit.
      expect(db.admit('simple-a', 500000000n)).toEqual({ accepted: false, reason: 'cap' });
      expect(db.admit('simple-a', 400000000n)).toMatchObject({ accepted: true });
    } finally {
      db.close();
    }
  } finally {
    if (prior === undefined) delete process.env.SIRIUS_SIMPLE_MAX_ACTIVE;
    else process.env.SIRIUS_SIMPLE_MAX_ACTIVE = prior;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SIRIUS_SIMPLE_MAX_ACTIVE ignores values outside 1..32', () => {
  const prior = process.env.SIRIUS_SIMPLE_MAX_ACTIVE;
  try {
    for (const bad of ['0', '-1', '2.5', 'abc', '33', '']) {
      process.env.SIRIUS_SIMPLE_MAX_ACTIVE = bad;
      expect(simpleMaxActive()).toBe(1);
    }
    delete process.env.SIRIUS_SIMPLE_MAX_ACTIVE;
    expect(simpleMaxActive()).toBe(1);
  } finally {
    if (prior === undefined) delete process.env.SIRIUS_SIMPLE_MAX_ACTIVE;
    else process.env.SIRIUS_SIMPLE_MAX_ACTIVE = prior;
  }
});

test('SIRIUS_SIMPLE_MAX_ACTIVE accepts only plain decimal digits', () => {
  const prior = process.env.SIRIUS_SIMPLE_MAX_ACTIVE;
  try {
    for (const loose of [' 3 ', '3 ', '\t3', '3\n', '+3', '0x3', '0b11', '1e1', '3.0']) {
      process.env.SIRIUS_SIMPLE_MAX_ACTIVE = loose;
      expect(simpleMaxActive()).toBe(1);
    }
    for (const [raw, value] of [
      ['1', 1],
      ['3', 3],
      ['32', 32],
    ] as const) {
      process.env.SIRIUS_SIMPLE_MAX_ACTIVE = raw;
      expect(simpleMaxActive()).toBe(value);
    }
  } finally {
    if (prior === undefined) delete process.env.SIRIUS_SIMPLE_MAX_ACTIVE;
    else process.env.SIRIUS_SIMPLE_MAX_ACTIVE = prior;
  }
});
