// Tier-raise rehearsal on a ledger copy. It runs promote, config-only
// rollback and forward-revert rollback at a higher generation through the
// same admin entry point, loader and ledger the gateway uses, with synthetic
// pools, synthetic balances and synthetic credentials. A supervised call is a
// local reserve and settle; nothing is sent to a provider. The rehearsal only
// ever writes to a copy it creates in a fresh private directory: either a new
// ledger or a restore of an explicitly supplied `admin backup` archive.
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { Ledger } from '@sirius/policy/credits/ledger';
import { bound } from '@sirius/policy/credits/pricing';
import { admin } from './admin';
import { digest, loadIncluded } from './config';
import { checkPolicy } from './policy-check';
import { restore } from './recovery';

export interface Options {
  ledger?: string;
  receipt?: string;
  keep?: boolean;
}
type Env = Record<string, string | undefined>;
export class Refusal extends Error {}

const template = join(
  import.meta.dir,
  '../../../../docs/contracts/managed-inference/v1/disabled.yaml',
);
const credentials = ['SIRIUS_INCLUDED_O', 'SIRIUS_INCLUDED_A', 'SIRIUS_INCLUDED_STATUS_TOKEN'];
const scoped = [
  'SIRIUS_INCLUDED_DB',
  'LLAMACTL_PROVIDERS_FILE',
  'SIRIUS_INCLUDED_POLICY',
  'SIRIUS_INCLUDED_O',
  'SIRIUS_INCLUDED_A',
];
const day = 86400000;
const balance = {
  grantNanos: 50000000000n,
  limitNanos: '40000000000',
  marginNanos: '5010000000',
  settleNanos: 1000000n,
};
const maxOutput = 4096;
const tiers = { baseline: '-fast', raised: '-review' } as const;
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const short = (hex: string) => hex.slice(0, 12);

export function parseArgs(args: string[]): Options | undefined {
  const out: Options = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--keep') out.keep = true;
    else if (a === '--ledger' || a === '--receipt') {
      const key = a.slice(2) as 'ledger' | 'receipt';
      if (out[key] !== undefined || args[i + 1] === undefined) return;
      out[key] = args[++i];
    } else return;
  }
  if (out.receipt !== undefined && out.ledger === undefined) return;
  return out;
}

function same(a: string, b: string) {
  try {
    const x = statSync(a),
      y = statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}
function real(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
// Every check here runs before the rehearsal creates or writes anything.
export function refuse(options: Options, env: Env) {
  for (const name of credentials)
    if (env[name]?.trim())
      throw new Refusal(
        `${name} is set; run without provider credentials, synthetic ones are used`,
      );
  if (options.ledger === undefined) return;
  const source = resolve(options.ledger);
  const live = env.SIRIUS_INCLUDED_DB?.trim();
  if (live && (real(source) === real(live) || same(source, live)))
    throw new Refusal('refusing the configured live ledger; pass an admin backup archive');
  const stat = lstatSync(source, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Refusal('--ledger must name an existing regular file');
  for (const suffix of ['-wal', '-shm', '-journal'])
    if (lstatSync(source + suffix, { throwIfNoEntry: false }))
      throw new Refusal(
        '--ledger has SQLite sidecar files and may be live; pass an admin backup archive',
      );
}

interface Provider {
  kind: string;
  poolId: string;
  name: string;
  mode: string;
  generation: number;
  models: { publicModelIds: string[] }[];
}
function inventory(generation: number) {
  const doc = parse(readFileSync(template, 'utf8')) as { managedProviders: Provider[] };
  for (const p of doc.managedProviders) {
    p.name = 'rehearsal-' + p.kind;
    p.poolId = 'rehearsal-' + p.kind;
    p.mode = 'CONSERVATIVE_INCLUDED_ONLY';
    p.generation = generation;
  }
  return doc;
}
function tierAlias(p: Provider, suffix: string) {
  const alias = p.models.flatMap((m) => m.publicModelIds).find((a) => a.endsWith(suffix));
  if (!alias) throw Error(`the template has no ${suffix} tier for ${p.kind}`);
  return alias;
}

export function rehearse(
  options: Options,
  env: Env = process.env,
  log: (line: string) => void = console.log,
) {
  refuse(options, env);
  const dir = mkdtempSync(join(tmpdir(), 'sirius-tier-raise-'));
  chmodSync(dir, 0o700);
  const saved = scoped.map((k) => [k, process.env[k]] as const);
  try {
    const files = {
      ledger: join(dir, 'ledger'),
      inventory: join(dir, 'inventory.yaml'),
      policy: join(dir, 'policy.json'),
    };
    const live = env.SIRIUS_INCLUDED_DB?.trim();
    if (live && real(files.ledger) === real(live)) throw new Refusal('target is the live ledger');
    Object.assign(process.env, {
      SIRIUS_INCLUDED_DB: files.ledger,
      LLAMACTL_PROVIDERS_FILE: files.inventory,
      SIRIUS_INCLUDED_POLICY: files.policy,
      SIRIUS_INCLUDED_O: 'synthetic-' + randomUUID(),
      SIRIUS_INCLUDED_A: 'synthetic-' + randomUUID(),
    });
    log('tier-raise rehearsal: synthetic pools, balances and credentials; no provider call');
    if (options.ledger === undefined) {
      if (admin(['init']) !== true) throw Error('cannot create the rehearsal ledger');
      log('ledger           new ledger created by the rehearsal');
    } else {
      let supplied: unknown;
      if (options.receipt !== undefined)
        try {
          supplied = JSON.parse(readFileSync(resolve(options.receipt), 'utf8'));
        } catch {
          throw new Refusal('--receipt is not a readable receipt file; nothing was written');
        }
      const archive = join(dir, 'archive');
      copyFileSync(resolve(options.ledger), archive);
      chmodSync(archive, 0o600);
      const digestOf = sha(readFileSync(archive));
      const receipt = options.receipt === undefined ? { sha256: digestOf } : supplied;
      try {
        restore(archive, files.ledger, receipt);
      } catch {
        throw new Refusal(
          '--ledger is not an admin backup archive matching its receipt; nothing was written',
        );
      }
      rmSync(archive);
      log(`ledger           copy restored from the supplied backup (sha256 ${short(digestOf)})`);
    }

    const base = inventory(1).managedProviders;
    const pools = base.map((p) => p.poolId);
    for (const pool of pools)
      if ((admin(['audit', pool]) as { state: string }).state !== 'unregistered')
        throw new Refusal(`the ledger copy already holds pool ${pool}`);
    const now = Date.now();
    const lot = 'rehearsal-' + randomUUID().slice(0, 8);
    const grant = { issuedAt: now - 1000, expiresAt: now + 10 * day };
    const tokens = new Map(base.map((p) => [p.kind, digest('synthetic-' + randomUUID())]));
    const spent = new Map(pools.map((p) => [p, 0n]));
    let revision = 0;
    let step = 0;
    const tick = () => Bun.sleepSync(3);

    const apply = (generation: number, suffix: string) => {
      const inv = inventory(generation);
      const policy = {
        schemaVersion: 1,
        clients: inv.managedProviders.map((p) => ({
          name: 'rehearsal-seat-' + p.kind,
          tokenHash: tokens.get(p.kind)!,
          classification: 'project-source',
          projects: ['rehearsal-project'],
          aliases: [tierAlias(p, suffix)],
          limitNanos: '9000000000',
          maxOutput,
          approvals: [],
        })),
      };
      writeFileSync(files.inventory, stringify(inv));
      writeFileSync(files.policy, JSON.stringify(policy));
      const checked = checkPolicy(files.policy, files.inventory);
      if (!checked.ok) throw Error(`policy:check refused ${checked.path}: ${checked.reason}`);
      if (admin(['manifest']) !== checked.manifestHash)
        throw Error('policy:check and the admin manifest disagree');
      return checked.manifestHash;
    };
    const reserve = (pool: string) => {
      const cfg = loadIncluded();
      const provider = cfg.providers.find((p) => p.poolId === pool)!;
      const client = cfg.clients.find((c) =>
        provider.models.some((m) => m.publicModelIds.includes(c.aliases[0]!)),
      )!;
      const model = provider.models.find((m) =>
        m.publicModelIds.includes(client.aliases[0]!),
      )!.upstreamModelId;
      const db = new Ledger(files.ledger);
      try {
        const id = db.reserve(
          {
            kind: provider.kind,
            credentialHash: digest(process.env[provider.apiKeyRef.slice(1)]!),
            poolId: pool,
            generation: provider.generation,
            manifestHash: cfg.manifestHash,
            model,
            key: digest('rehearsal-request-' + randomUUID()),
            project: 'rehearsal-project',
            consumer: client.name,
            conservative: true,
            digest: digest('rehearsal-wire-' + randomUUID()),
            cap: bound(model, client.maxOutput),
            limit: BigInt(client.limitNanos),
            background: false,
          },
          {
            maxActive: provider.maxActive,
            conservativeConcurrency: provider.conservativeConcurrency,
          },
        );
        if (id === null) return null;
        if (!db.settle(id, balance.settleNanos, digest('rehearsal-settlement-' + id)))
          throw Error(`settlement refused on ${pool}`);
        spent.set(pool, spent.get(pool)! + balance.settleNanos);
        return id;
      } finally {
        db.close();
      }
    };
    const audit = (pool: string) =>
      z
        .object({ openAttempts: z.int(), generation: z.int(), state: z.string() })
        .parse(admin(['audit', pool]));
    const enrol = (generation: number, manifestHash: string) => {
      revision++;
      for (const p of base) {
        tick();
        const observedAt = Date.now();
        const statement = {
          poolId: p.poolId,
          kind: p.kind,
          org: 'rehearsal-org',
          lot,
          generation,
          revision,
          ...grant,
          observedAt,
          evidenceUntil: observedAt + 3600000,
          grantNanos: String(balance.grantNanos),
          remainingNanos: String(balance.grantNanos - spent.get(p.poolId)!),
          limitNanos: balance.limitNanos,
          marginNanos: balance.marginNanos,
          externalNanos: '0',
          proof: digest(`rehearsal-statement-${p.poolId}-${revision}`),
          manifestHash,
          isolated: true,
          noPaidLiability: true,
          autoRecharge: false,
          noPurchasedFunds: true,
          exclusive: true,
          pricesConfirmed: true,
        };
        if (admin(['import'], statement) !== true)
          throw Error(`statement import refused on ${p.poolId}`);
        const permit = {
          revision,
          manifestHash,
          proof: digest(`rehearsal-authorization-${p.poolId}-${revision}`),
        };
        if (admin(['authorize-conservative', p.poolId], permit) !== true)
          throw Error(`authorize-conservative refused on ${p.poolId}`);
      }
    };
    const supervised = (generation: number) =>
      pools
        .map((pool) => {
          if (!reserve(pool)) throw Error(`supervised call refused admission on ${pool}`);
          const a = audit(pool);
          if (a.openAttempts !== 0 || a.generation !== generation || a.state !== 'ready')
            throw Error(`unexpected audit on ${pool}: ${JSON.stringify(a)}`);
          return `${pool} settled, open 0`;
        })
        .join('; ');
    const suspend = () => {
      for (const pool of pools)
        if (admin(['suspend', pool]) !== true) throw Error(`suspend refused on ${pool}`);
    };
    const record = (
      name: string,
      generation: number,
      suffix: string,
      hash: string,
      detail: string,
    ) => {
      step++;
      log(
        `${step}. ${name.padEnd(16)} gen ${generation}  tier *${suffix.padEnd(8)} maxOutput ${maxOutput}  manifest ${short(hash)}  ${detail}  PASS`,
      );
    };

    const h0 = apply(1, tiers.baseline);
    enrol(1, h0);
    record('baseline', 1, tiers.baseline, h0, supervised(1));

    suspend();
    const h1 = apply(2, tiers.raised);
    if (h1 === h0) throw Error('promotion did not change the manifest hash');
    for (const pool of pools)
      if (reserve(pool)) throw Error(`stale grant admitted the raised tier on ${pool}`);
    enrol(2, h1);
    record('promote', 2, tiers.raised, h1, supervised(2));

    const back = apply(1, tiers.baseline);
    if (back !== h0) throw Error('config-only rollback did not restore the previous manifest');
    for (const pool of pools)
      if (reserve(pool)) throw Error(`config-only rollback admitted a call on ${pool}`);
    suspend();
    for (const p of base) {
      tick();
      const backwards = {
        poolId: p.poolId,
        kind: p.kind,
        org: 'rehearsal-org',
        lot,
        generation: 1,
        revision: revision + 1,
        ...grant,
        observedAt: Date.now(),
        evidenceUntil: Date.now() + 3600000,
        grantNanos: String(balance.grantNanos),
        remainingNanos: String(balance.grantNanos - spent.get(p.poolId)!),
        limitNanos: balance.limitNanos,
        marginNanos: balance.marginNanos,
        externalNanos: '0',
        proof: digest(`rehearsal-backwards-${p.poolId}`),
        manifestHash: back,
        isolated: true,
        noPaidLiability: true,
        autoRecharge: false,
        noPurchasedFunds: true,
        exclusive: true,
        pricesConfirmed: true,
      };
      if (admin(['import'], backwards) !== false)
        throw Error(`the ledger accepted a lower generation on ${p.poolId}`);
    }
    const open = pools.map((pool) => audit(pool).openAttempts).reduce((a, b) => a + b, 0);
    if (open) throw Error('open attempts after config-only rollback');
    record(
      'rollback-config',
      1,
      tiers.baseline,
      back,
      'manifest equals baseline; admission refused; lower-generation import refused; pools suspended; open 0',
    );

    const h2 = apply(3, tiers.baseline);
    if (h2 === h0 || h2 === h1) throw Error('forward revert did not produce a new manifest hash');
    enrol(3, h2);
    record('rollback-forward', 3, tiers.baseline, h2, supervised(3));

    const final = pools.map((pool) => audit(pool).openAttempts).reduce((a, b) => a + b, 0);
    if (final !== 0) throw Error(`open attempts remain: ${final}`);
    log(`result PASS  open attempts 0  settled ${pools.length * 3} synthetic calls`);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (!options.keep) rmSync(dir, { recursive: true, force: true });
    else log(`kept rehearsal directory ${dir}`);
  }
}

const usage =
  'usage: bun run rehearse:tier-raise [--ledger <admin-backup-archive> [--receipt <receipt-file>]] [--keep]';
export function main(args: string[], env: Env = process.env) {
  const options = parseArgs(args);
  if (!options) {
    console.error(usage);
    return 2;
  }
  try {
    process.umask(0o077);
    rehearse(options, env);
    return 0;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.log(`result FAIL  ${err instanceof Refusal ? 'refused: ' : ''}${reason}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
