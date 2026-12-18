import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { admin } from './admin';
import { digest, loadIncluded } from './config';
import { parseSimpleAmount, SimpleStore } from './simple';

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

test('simple amounts accept owner-facing USD and exact nanos without JSON', () => {
  expect(parseSimpleAmount('1')).toBe('1');
  expect(parseSimpleAmount('1.00')).toBe('1000000000');
  expect(parseSimpleAmount('1usd')).toBe('1000000000');
  expect(parseSimpleAmount('1.25')).toBe('1250000000');
  expect(parseSimpleAmount('0.000000001')).toBe('1');
  expect(parseSimpleAmount('2usd')).toBe('2000000000');
  expect(parseSimpleAmount('250000000nanos')).toBe('250000000');
  for (const raw of ['', 'x', '-1', '1e6', '0.0000000001', '1nano USD'])
    expect(() => parseSimpleAmount(raw)).toThrow();
});

test('simple store persists cap arithmetic, pause state, events and owner-only files', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-store-');
  const file = dir + '/simple.db';
  try {
    const db = new SimpleStore(file);
    db.setCap('simple-a', parseSimpleAmount('1.25'));
    db.addCap('simple-a', '250000000');
    db.charge('simple-a', 100n, 'settle', { actualNanos: '100' });
    db.setPaused('simple-a', true);
    expect(db.status('simple-a')).toMatchObject({
      capNanos: '1500000000',
      spentNanos: '100',
      remainingNanos: '1499999900',
      paused: true,
    });
    db.setPaused('simple-a', false);
    db.close();
    for (const suffix of ['', '-shm', '-wal'])
      expect(statSync(file + suffix).mode & 0o777).toBe(0o600);
    const reopened = new SimpleStore(file);
    try {
      const status = reopened.status('simple-a');
      expect(status).toMatchObject({ capNanos: '1500000000', spentNanos: '100', paused: false });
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
    expect(admin(['simple', 'set-cap', 'simple-a', '1250000000'])).toMatchObject({
      capNanos: '1250000000',
      spentNanos: '0',
      remainingNanos: '1250000000',
      paused: false,
    });
    expect(admin(['simple', 'add', 'simple-a', '250000000nanos'])).toMatchObject({
      capNanos: '1500000000',
    });
    expect(admin(['simple', 'pause', 'simple-a'])).toMatchObject({ paused: true });
    expect(admin(['simple', 'resume', 'simple-a'])).toMatchObject({ paused: false });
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

test('simple admin CLI runs without stdin JSON and prints machine-readable status', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-cli-');
  const old = { ...process.env };
  try {
    configure(dir);
    admin(['simple', 'set-cap', 'simple-a', '1.25']);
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
