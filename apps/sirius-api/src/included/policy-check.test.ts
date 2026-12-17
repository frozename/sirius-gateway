import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { checkPolicy } from './policy-check';
import { digest, loadIncluded } from './config';

// Every fixture here is synthetic. The inventory is derived at run time from
// the shipped disabled template so no tariff entry is restated in a test.
const root = join(import.meta.dir, '../../../..');
const template = join(root, 'docs/contracts/managed-inference/v1/disabled.yaml');
const cli = join(import.meta.dir, 'policy-check.ts');
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'sirius-policy-check-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Model {
  upstreamModelId: string;
  publicModelIds: string[];
  [key: string]: unknown;
}
interface Inventory {
  managedProviders: { kind: string; mode: string; models: Model[]; [key: string]: unknown }[];
  [key: string]: unknown;
}
function inventory(): Inventory {
  const doc = parse(readFileSync(template, 'utf8')) as Inventory;
  for (const p of doc.managedProviders) {
    p.mode = 'CONSERVATIVE_INCLUDED_ONLY';
    p.poolId = 'synthetic-' + p.kind;
  }
  return doc;
}
function alias(doc: Inventory, kind: string, suffix: string) {
  const p = doc.managedProviders.find((x) => x.kind === kind)!;
  return p.models.flatMap((m) => m.publicModelIds).find((a) => a.endsWith(suffix))!;
}
function client(name: string, tier: string): Record<string, unknown> {
  return {
    name,
    tokenHash: digest('synthetic-token-' + name),
    classification: 'project-source',
    projects: ['synthetic-project'],
    aliases: [tier],
    limitNanos: '9000000000',
    maxOutput: 4096,
    approvals: [],
  };
}
function policy(doc: Inventory): Record<string, unknown> & { clients: Record<string, unknown>[] } {
  return {
    schemaVersion: 1,
    clients: [
      client('synthetic-seat-a', alias(doc, 'anthropic', '-review')),
      client('synthetic-seat-o', alias(doc, 'openai', '-review')),
    ],
  };
}
let n = 0;
function files(inv: unknown, pol: unknown) {
  const base = join(dir, String(n++));
  writeFileSync(base + '.yaml', stringify(inv));
  writeFileSync(base + '.json', JSON.stringify(pol));
  return { tiers: base + '.yaml', policy: base + '.json' };
}

test('a valid synthetic policy passes and yields the loader manifest hash', () => {
  const inv = inventory();
  const f = files(inv, policy(inv));
  const result = checkPolicy(f.policy, f.tiers);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.manifestHash).toMatch(/^[a-f0-9]{64}$/);
  const saved = { ...process.env };
  try {
    process.env.LLAMACTL_PROVIDERS_FILE = f.tiers;
    process.env.SIRIUS_INCLUDED_POLICY = f.policy;
    expect(loadIncluded().manifestHash).toBe(result.manifestHash);
  } finally {
    process.env.LLAMACTL_PROVIDERS_FILE = saved.LLAMACTL_PROVIDERS_FILE;
    process.env.SIRIUS_INCLUDED_POLICY = saved.SIRIUS_INCLUDED_POLICY;
    if (saved.LLAMACTL_PROVIDERS_FILE === undefined) delete process.env.LLAMACTL_PROVIDERS_FILE;
    if (saved.SIRIUS_INCLUDED_POLICY === undefined) delete process.env.SIRIUS_INCLUDED_POLICY;
  }
});

test('the check leaves the calling environment untouched', () => {
  const inv = inventory();
  const f = files(inv, policy(inv));
  const before = [process.env.LLAMACTL_PROVIDERS_FILE, process.env.SIRIUS_INCLUDED_POLICY];
  checkPolicy(f.policy, f.tiers);
  expect([process.env.LLAMACTL_PROVIDERS_FILE, process.env.SIRIUS_INCLUDED_POLICY]).toEqual(before);
});

test('an unknown client key fails and names its path', () => {
  const inv = inventory();
  const pol = policy(inv);
  pol.clients[1]!.unexpectedKey = true;
  const f = files(inv, pol);
  expect(checkPolicy(f.policy, f.tiers)).toEqual({
    ok: false,
    path: 'policy:clients[1].unexpectedKey',
    reason: 'unknown key',
  });
});

test('an unknown top-level policy key fails and names its path', () => {
  const inv = inventory();
  const f = files(inv, { ...policy(inv), extra: 1 });
  expect(checkPolicy(f.policy, f.tiers)).toEqual({
    ok: false,
    path: 'policy:extra',
    reason: 'unknown key',
  });
});

test('an unknown managed provider key fails and names its inventory path', () => {
  const inv = inventory();
  const pol = policy(inv);
  inv.managedProviders[1]!.surprise = 'x';
  const f = files(inv, pol);
  expect(checkPolicy(f.policy, f.tiers)).toEqual({
    ok: false,
    path: 'inventory:managedProviders[1].surprise',
    reason: 'unknown key',
  });
});

test('an alias whose model is outside the tariff fails and names the model path', () => {
  const inv = inventory();
  const pol = policy(inv);
  const tier = alias(inv, 'anthropic', '-review');
  const i = inv.managedProviders.findIndex((p) => p.kind === 'anthropic');
  const j = inv.managedProviders[i]!.models.findIndex((m) => m.publicModelIds.includes(tier));
  const m = inv.managedProviders[i]!.models[j]!;
  m.upstreamModelId = 'synthetic-untariffed-model';
  m.priceVersion = 'synthetic-untariffed-model-global-standard-20261212';
  const f = files(inv, pol);
  expect(checkPolicy(f.policy, f.tiers)).toEqual({
    ok: false,
    path: `inventory:managedProviders[${i}].models[${j}].upstreamModelId`,
    reason: `model behind alias "${tier}" is outside the tariff`,
  });
});

test('a scoped tier missing from the inventory fails and names the client alias', () => {
  const inv = inventory();
  const pol = policy(inv);
  pol.clients[0]!.aliases = ['synthetic-missing-tier'];
  const f = files(inv, pol);
  expect(checkPolicy(f.policy, f.tiers)).toEqual({
    ok: false,
    path: 'policy:clients[0].aliases[0]',
    reason: 'tier "synthetic-missing-tier" is missing from the inventory',
  });
});

test('a public tier missing from the inventory fails even though the loader accepts it', () => {
  const inv = inventory();
  const pol = policy(inv);
  pol.clients.push({
    name: 'synthetic-public',
    tokenHash: digest('synthetic-token-public'),
    classification: 'public',
    aliases: ['synthetic-absent-public-tier'],
    limitNanos: '1000000000',
    maxOutput: 1024,
    approvals: [{ resource: 'synthetic-absent-public-tier', digest: digest('synthetic-body') }],
  });
  const f = files(inv, pol);
  expect(checkPolicy(f.policy, f.tiers)).toEqual({
    ok: false,
    path: 'policy:clients[2].aliases[0]',
    reason: 'tier "synthetic-absent-public-tier" is missing from the inventory',
  });
});

test('a scoped tier on a pool that is not conservative fails at the client alias', () => {
  const inv = inventory();
  const pol = policy(inv);
  inv.managedProviders.find((p) => p.kind === 'anthropic')!.mode = 'DISABLED';
  const f = files(inv, pol);
  const result = checkPolicy(f.policy, f.tiers);
  expect(result).toMatchObject({ ok: false, path: 'policy:clients[0].aliases[0]' });
});

test('a missing candidate file fails closed', () => {
  const inv = inventory();
  const f = files(inv, policy(inv));
  expect(checkPolicy(join(dir, 'absent.json'), f.tiers)).toMatchObject({
    ok: false,
    path: 'policy',
  });
  expect(checkPolicy(f.policy, join(dir, 'absent.yaml'))).toMatchObject({
    ok: false,
    path: 'inventory',
  });
});

function run(args: string[], env: Record<string, string> = {}) {
  const r = Bun.spawnSync([process.execPath, cli, ...args], {
    cwd: root,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmpdir(), ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test('the command prints the would-be manifest hash and exits 0 on success', () => {
  const inv = inventory();
  const f = files(inv, policy(inv));
  const r = run([f.policy, '--tiers', f.tiers]);
  expect(r.code).toBe(0);
  expect(r.out.trim()).toBe(
    (checkPolicy(f.policy, f.tiers) as { manifestHash: string }).manifestHash,
  );
});

test('the command takes the inventory from LLAMACTL_PROVIDERS_FILE without --tiers', () => {
  const inv = inventory();
  const f = files(inv, policy(inv));
  const r = run([f.policy], { LLAMACTL_PROVIDERS_FILE: f.tiers });
  expect(r.code).toBe(0);
  expect(r.out.trim()).toMatch(/^[a-f0-9]{64}$/);
});

test('the command exits non-zero and names the offending path on failure', () => {
  const inv = inventory();
  const pol = policy(inv);
  pol.clients[0]!.unexpectedKey = 1;
  const f = files(inv, pol);
  const r = run([f.policy, '--tiers', f.tiers]);
  expect(r.code).toBe(1);
  expect(r.out).toBe('');
  expect(r.err).toContain('policy:clients[0].unexpectedKey');
});

test('the command refuses missing or extra arguments', () => {
  expect(run([]).code).toBe(2);
  expect(run(['a.json', '--tiers']).code).toBe(2);
  expect(run(['a.json', 'b.json']).code).toBe(2);
  expect(run(['a.json', '--other', 'x']).code).toBe(2);
  // No --tiers and no inventory in the environment: fail closed.
  expect(run(['a.json']).code).toBe(2);
});
