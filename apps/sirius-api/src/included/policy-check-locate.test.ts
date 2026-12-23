import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { checkPolicy, parseArgs } from './policy-check';
import { digest } from './config';

// Pins how policy:check locates a refusal in the cases policy-check.test.ts
// leaves open: the scoped and public client rules, provider, model, alias
// and client conflicts, schema errors placed by document, the tariff
// protocol and price version rules, the fallback for a refusal no locator
// names, and in-process argument parsing. Every fixture is synthetic and
// derived at run time from the shipped disabled template, so no tariff entry
// is restated here.
const template = join(
  import.meta.dir,
  '../../../../docs/contracts/managed-inference/v1/disabled.yaml',
);
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'sirius-policy-locate-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Model {
  upstreamModelId: string;
  publicModelIds: string[];
  [key: string]: unknown;
}
interface ManagedProvider {
  name: string;
  kind: string;
  mode: string;
  poolId: string;
  apiKeyRef: string;
  generation: number;
  models: Model[];
  [key: string]: unknown;
}
interface Inventory {
  providers: { name: string }[];
  managedProviders: ManagedProvider[];
  [key: string]: unknown;
}
type Client = Record<string, unknown>;
interface Policy {
  schemaVersion: number;
  clients: Client[];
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
function index(inv: Inventory, kind: string) {
  return inv.managedProviders.findIndex((p) => p.kind === kind);
}
function tier(inv: Inventory, kind: string, suffix: string) {
  return inv.managedProviders[index(inv, kind)]!.models.flatMap((m) => m.publicModelIds).find(
    (a) => a.endsWith(suffix),
  )!;
}
function scoped(name: string, alias: string): Client {
  return {
    name,
    tokenHash: digest('synthetic-token-' + name),
    classification: 'project-source',
    projects: ['synthetic-project'],
    aliases: [alias],
    limitNanos: '9000000000',
    maxOutput: 4096,
    approvals: [],
  };
}
function publicClient(name: string, alias: string): Client {
  return {
    name,
    tokenHash: digest('synthetic-token-' + name),
    classification: 'public',
    aliases: [alias],
    limitNanos: '1000000000',
    maxOutput: 1024,
    approvals: [{ resource: alias, digest: digest('synthetic-body') }],
  };
}
function policy(inv: Inventory): Policy {
  return {
    schemaVersion: 1,
    clients: [
      scoped('synthetic-seat-a', tier(inv, 'anthropic', '-review')),
      scoped('synthetic-seat-o', tier(inv, 'openai', '-review')),
    ],
  };
}
let n = 0;
function check(inv: Inventory, pol: Policy) {
  const base = join(dir, String(n++));
  writeFileSync(base + '.yaml', stringify(inv));
  writeFileSync(base + '.json', JSON.stringify(pol));
  return checkPolicy(base + '.json', base + '.yaml');
}

describe('scoped client rules', () => {
  test('a scoped client with two tiers fails at its alias list', () => {
    const inv = inventory();
    const pol = policy(inv);
    pol.clients[0]!.aliases = [tier(inv, 'anthropic', '-review'), tier(inv, 'anthropic', '-fast')];
    expect(check(inv, pol)).toEqual({
      ok: false,
      path: 'policy:clients[0].aliases',
      reason: 'a scoped client has exactly one tier',
    });
  });

  test('a scoped client without a projects allowlist fails at projects', () => {
    const inv = inventory();
    const pol = policy(inv);
    delete pol.clients[1]!.projects;
    expect(check(inv, pol)).toEqual({
      ok: false,
      path: 'policy:clients[1].projects',
      reason: 'a scoped client needs a projects allowlist',
    });
  });

  test('a scoped client with approvals fails at approvals', () => {
    const inv = inventory();
    const pol = policy(inv);
    pol.clients[0]!.approvals = [
      { resource: tier(inv, 'anthropic', '-review'), digest: digest('synthetic-body') },
    ];
    expect(check(inv, pol)).toEqual({
      ok: false,
      path: 'policy:clients[0].approvals',
      reason: 'a scoped client has no approvals',
    });
  });

  test('a scoped background client fails at background', () => {
    const inv = inventory();
    const pol = policy(inv);
    pol.clients[1]!.background = true;
    expect(check(inv, pol)).toEqual({
      ok: false,
      path: 'policy:clients[1].background',
      reason: 'a scoped client cannot run in background',
    });
  });

  test('allowFunctions or agentic set alone fails at agentic', () => {
    for (const flags of [{ allowFunctions: true }, { agentic: true }]) {
      const inv = inventory();
      const pol = policy(inv);
      Object.assign(pol.clients[1]!, flags);
      expect(check(inv, pol)).toEqual({
        ok: false,
        path: 'policy:clients[1].agentic',
        reason: 'agentic and allowFunctions must be set together',
      });
    }
  });

  test('agentic and allowFunctions set together pass', () => {
    const inv = inventory();
    const pol = policy(inv);
    Object.assign(pol.clients[1]!, { allowFunctions: true, agentic: true });
    expect(check(inv, pol)).toMatchObject({ ok: true });
  });
});

describe('public client rules', () => {
  function withPublic(inv: Inventory, patch: Client = {}): Policy {
    const pol = policy(inv);
    const client = publicClient('synthetic-public', tier(inv, 'openai', '-fast'));
    pol.clients.push({ ...client, ...patch });
    return pol;
  }

  test('a public client on a served tier with approvals passes', () => {
    const inv = inventory();
    expect(check(inv, withPublic(inv))).toMatchObject({ ok: true });
  });

  test('a public client with projects fails at projects', () => {
    const inv = inventory();
    expect(check(inv, withPublic(inv, { projects: ['synthetic-project'] }))).toEqual({
      ok: false,
      path: 'policy:clients[2].projects',
      reason: 'a public client has no projects',
    });
  });

  test('a public client without approvals fails at approvals', () => {
    const inv = inventory();
    expect(check(inv, withPublic(inv, { approvals: [] }))).toEqual({
      ok: false,
      path: 'policy:clients[2].approvals',
      reason: 'a public client needs approvals',
    });
  });

  test('an agentic public client fails at agentic', () => {
    const inv = inventory();
    expect(check(inv, withPublic(inv, { agentic: true }))).toEqual({
      ok: false,
      path: 'policy:clients[2].agentic',
      reason: 'a public client cannot be agentic',
    });
  });
});

describe('binding conflicts', () => {
  test('a second managed provider with the same pool, name or kind fails at that field', () => {
    for (const field of ['poolId', 'name', 'kind'] as const) {
      const inv = inventory();
      const pol = policy(inv);
      const first = inv.managedProviders[0]![field];
      inv.managedProviders[1]![field] = first;
      expect(check(inv, pol)).toEqual({
        ok: false,
        path: `inventory:managedProviders[1].${field}`,
        reason: `conflicting ${field} "${first}"`,
      });
    }
  });

  test('a managed provider named like a plain provider fails at its name', () => {
    const inv = inventory();
    const pol = policy(inv);
    const name = inv.managedProviders[0]!.name;
    inv.providers = [{ name }];
    expect(check(inv, pol)).toEqual({
      ok: false,
      path: 'inventory:managedProviders[0].name',
      reason: `conflicting name "${name}"`,
    });
  });

  test('a provider on another generation fails at generation', () => {
    const inv = inventory();
    const pol = policy(inv);
    inv.managedProviders[1]!.generation = inv.managedProviders[0]!.generation + 1;
    expect(check(inv, pol)).toEqual({
      ok: false,
      path: 'inventory:managedProviders[1].generation',
      reason: 'every managed provider carries the same generation',
    });
  });

  test('a key reference of the other kind fails at apiKeyRef', () => {
    const inv = inventory();
    const pol = policy(inv);
    const o = index(inv, 'openai');
    inv.managedProviders[o]!.apiKeyRef = inv.managedProviders[index(inv, 'anthropic')]!.apiKeyRef;
    expect(check(inv, pol)).toEqual({
      ok: false,
      path: `inventory:managedProviders[${o}].apiKeyRef`,
      reason: 'key reference does not match the provider kind',
    });
  });

  test('the same upstream model twice fails at the second model', () => {
    const inv = inventory();
    const pol = policy(inv);
    const a = index(inv, 'anthropic');
    const models = inv.managedProviders[a]!.models;
    models.push({ ...models[0]!, publicModelIds: ['synthetic-extra-tier'] });
    expect(check(inv, pol)).toEqual({
      ok: false,
      path: `inventory:managedProviders[${a}].models[${models.length - 1}].upstreamModelId`,
      reason: 'conflicting model',
    });
  });

  test('an alias that is a tariff model id fails as ambiguous', () => {
    const inv = inventory();
    const pol = policy(inv);
    const a = index(inv, 'anthropic');
    const models = inv.managedProviders[a]!.models;
    const id = models[1]!.upstreamModelId;
    models[0]!.publicModelIds.push(id);
    expect(check(inv, pol)).toEqual({
      ok: false,
      path: `inventory:managedProviders[${a}].models[0].publicModelIds[1]`,
      reason: `alias "${id}" is ambiguous`,
    });
  });

  test('an alias served twice fails at the second occurrence', () => {
    const inv = inventory();
    const pol = policy(inv);
    const a = index(inv, 'anthropic');
    const models = inv.managedProviders[a]!.models;
    const alias = models[0]!.publicModelIds[0]!;
    models[1]!.publicModelIds.push(alias);
    expect(check(inv, pol)).toEqual({
      ok: false,
      path: `inventory:managedProviders[${a}].models[1].publicModelIds[1]`,
      reason: `conflicting alias "${alias}"`,
    });
  });

  test('two clients with the same name or token hash fail at the second client', () => {
    for (const field of ['name', 'tokenHash'] as const) {
      const inv = inventory();
      const pol = policy(inv);
      pol.clients[1]![field] = pol.clients[0]![field];
      expect(check(inv, pol)).toEqual({
        ok: false,
        path: `policy:clients[1].${field}`,
        reason: `conflicting ${field}`,
      });
    }
  });
});

describe('schema errors are placed in the document that holds them', () => {
  test('an out-of-range client field is reported in the policy', () => {
    const inv = inventory();
    const pol = policy(inv);
    pol.clients[0]!.maxOutput = 8;
    expect(check(inv, pol)).toMatchObject({
      ok: false,
      path: 'policy:clients[0].maxOutput',
      reason: expect.any(String),
    });
  });

  test('a wrong policy schemaVersion is reported in the policy', () => {
    const inv = inventory();
    const pol = policy(inv);
    pol.schemaVersion = 2;
    expect(check(inv, pol)).toMatchObject({ ok: false, path: 'policy:schemaVersion' });
  });

  test('an invalid managed provider field is reported in the inventory', () => {
    const inv = inventory();
    const pol = policy(inv);
    inv.managedProviders[1]!.generation = 0;
    expect(check(inv, pol)).toMatchObject({
      ok: false,
      path: 'inventory:managedProviders[1].generation',
      reason: expect.any(String),
    });
  });
});

describe('tariff rules', () => {
  test('a protocol that does not match the provider kind fails at protocol', () => {
    const inv = inventory();
    const pol = policy(inv);
    const o = index(inv, 'openai');
    inv.managedProviders[o]!.models[0]!.protocol = 'messages';
    expect(check(inv, pol)).toEqual({
      ok: false,
      path: `inventory:managedProviders[${o}].models[0].protocol`,
      reason: 'protocol does not match the provider kind',
    });
  });

  test('a stale price version fails at priceVersion', () => {
    const inv = inventory();
    const pol = policy(inv);
    const a = index(inv, 'anthropic');
    const m = inv.managedProviders[a]!.models[2]!;
    m.priceVersion = m.upstreamModelId + '-synthetic-stale';
    expect(check(inv, pol)).toEqual({
      ok: false,
      path: `inventory:managedProviders[${a}].models[2].priceVersion`,
      reason: 'price version does not match the current tariff',
    });
  });
});

test('a refusal no locator names fails closed and quotes the loader', () => {
  const inv = inventory();
  const pol = policy(inv);
  inv.managedProviders[index(inv, 'anthropic')]!.mode = 'SIMPLE_CAP';
  pol.clients.push(publicClient('synthetic-public', tier(inv, 'anthropic', '-fast')));
  expect(check(inv, pol)).toEqual({
    ok: false,
    path: 'policy+inventory',
    reason: 'the loader refused the pair: invalid simple binding',
  });
});

describe('parseArgs', () => {
  test('takes one candidate file and --tiers in either order', () => {
    const want = { policy: 'candidate.json', tiers: 'tiers.yaml' };
    expect(parseArgs(['candidate.json', '--tiers', 'tiers.yaml'], {})).toEqual(want);
    expect(parseArgs(['--tiers', 'tiers.yaml', 'candidate.json'], {})).toEqual(want);
  });

  test('--tiers wins over LLAMACTL_PROVIDERS_FILE', () => {
    expect(
      parseArgs(['candidate.json', '--tiers', 'tiers.yaml'], {
        LLAMACTL_PROVIDERS_FILE: 'env.yaml',
      }),
    ).toEqual({ policy: 'candidate.json', tiers: 'tiers.yaml' });
  });

  test('falls back to a trimmed LLAMACTL_PROVIDERS_FILE', () => {
    expect(parseArgs(['candidate.json'], { LLAMACTL_PROVIDERS_FILE: '  env.yaml  ' })).toEqual({
      policy: 'candidate.json',
      tiers: 'env.yaml',
    });
  });

  test('a blank LLAMACTL_PROVIDERS_FILE is no inventory', () => {
    expect(parseArgs(['candidate.json'], { LLAMACTL_PROVIDERS_FILE: '   ' })).toBeUndefined();
    expect(parseArgs(['candidate.json'], { LLAMACTL_PROVIDERS_FILE: '' })).toBeUndefined();
  });

  test('refuses a missing candidate, a repeated or dangling --tiers, flags and extra files', () => {
    const env = { LLAMACTL_PROVIDERS_FILE: 'env.yaml' };
    expect(parseArgs([], env)).toBeUndefined();
    expect(parseArgs(['--tiers', 'tiers.yaml'], env)).toBeUndefined();
    expect(parseArgs(['candidate.json', '--tiers'], env)).toBeUndefined();
    expect(
      parseArgs(['candidate.json', '--tiers', 'a.yaml', '--tiers', 'b.yaml'], env),
    ).toBeUndefined();
    expect(parseArgs(['candidate.json', '--verbose'], env)).toBeUndefined();
    expect(parseArgs(['-', 'candidate.json'], env)).toBeUndefined();
    expect(parseArgs(['candidate.json', 'other.json'], env)).toBeUndefined();
  });
});
