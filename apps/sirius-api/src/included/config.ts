import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readSiriusDocument } from '@sirius/provider-fromfile';
import { z } from 'zod';
import { identifier, hash, nanos } from '@sirius/policy/credits/ledger';
import { rates, version } from '@sirius/policy/credits/pricing';

const provider = z.strictObject({
  schemaVersion: z.literal(1),
  name: identifier,
  kind: z.enum(['openai', 'anthropic']),
  poolId: identifier,
  apiKeyRef: z.enum(['$SIRIUS_INCLUDED_O', '$SIRIUS_INCLUDED_A']),
  mode: z.enum(['STRICT_INCLUDED_ONLY', 'CONSERVATIVE_INCLUDED_ONLY', 'SIMPLE_CAP', 'DISABLED']),
  generation: z.int().positive(),
  // Per-pool upstream concurrency. Shipping defaults keep single-flight pools byte-identical.
  maxActive: z.int().min(1).max(16).default(1),
  // Conservative pools stay single-flight unless this opt-in lets them admit up to maxActive.
  conservativeConcurrency: z.boolean().default(false),
  models: z
    .array(
      z.strictObject({
        upstreamModelId: identifier,
        publicModelIds: z.array(identifier).min(1),
        protocol: z.enum(['responses', 'messages']),
        priceVersion: identifier,
      }),
    )
    .min(1),
});
export type Provider = z.infer<typeof provider>;
const manifest = z.strictObject({
  apiVersion: z.literal('llamactl/v1'),
  kind: z.literal('SiriusProviderList'),
  providers: z.array(z.object({ name: z.string() })),
  managedProviders: z.array(provider).min(1),
});
const policy = z.strictObject({
  schemaVersion: z.literal(1),
  clients: z
    .array(
      z.strictObject({
        name: identifier,
        tokenHash: hash,
        classification: z.enum(['public', 'project-source']),
        projects: z.array(identifier).min(1).optional(),
        background: z.boolean().optional(),
        aliases: z.array(identifier).min(1),
        limitNanos: nanos,
        maxOutput: z.int().min(16).max(32768),
        approvals: z.array(z.strictObject({ resource: identifier, digest: hash })).max(100),
        allowFunctions: z.boolean().default(false),
        agentic: z.boolean().default(false),
      }),
    )
    .min(1),
});
export function digest(bytes: string) {
  return createHash('sha256').update(bytes).digest('hex');
}
export function equalHash(plain: string, hex: string) {
  return timingSafeEqual(Buffer.from(digest(plain), 'hex'), Buffer.from(hex, 'hex'));
}
function unique(set: Set<string>, id: string) {
  if (set.has(id)) throw Error('conflicting binding');
  set.add(id);
}
export function ledgerPath() {
  const file = process.env.SIRIUS_INCLUDED_DB;
  if (!file || !isAbsolute(file)) throw Error('missing ledger path');
  return file;
}
export function loadIncluded() {
  const path = process.env.LLAMACTL_PROVIDERS_FILE;
  const access = process.env.SIRIUS_INCLUDED_POLICY;
  if (!path || !isAbsolute(path) || !access || !isAbsolute(access))
    throw Error('missing included configuration');
  const cfg = manifest.parse(readSiriusDocument(path));
  const { clients } = policy.parse(JSON.parse(readFileSync(access, 'utf8')));
  const names = new Set(cfg.providers.map((p) => p.name));
  const pools = new Set<string>(),
    kinds = new Set<string>(),
    models = new Set<string>(),
    ids = new Set<string>(),
    hashes = new Set<string>();
  const modeByAlias = new Map<string, Provider['mode']>();
  for (const p of cfg.managedProviders) {
    unique(names, p.name);
    unique(pools, p.poolId);
    unique(kinds, p.kind);
    const o = p.kind === 'openai';
    if (
      p.generation !== cfg.managedProviders[0]?.generation ||
      p.apiKeyRef !== (o ? '$SIRIUS_INCLUDED_O' : '$SIRIUS_INCLUDED_A')
    )
      throw Error('invalid generation or key');
    for (const m of p.models) {
      const id = m.upstreamModelId;
      if (
        !Object.hasOwn(rates, id) ||
        id.startsWith('gpt-') !== o ||
        m.protocol !== (o ? 'responses' : 'messages') ||
        m.priceVersion !== id + version
      )
        throw Error('unsupported tariff');
      unique(models, id);
      for (const alias of m.publicModelIds) {
        if (Object.hasOwn(rates, alias)) throw Error('ambiguous alias');
        unique(names, alias);
        modeByAlias.set(alias, p.mode);
      }
    }
  }
  const simpleClients = new Set<string>();
  for (const c of clients) {
    const modes = new Set(
      c.aliases
        .map((alias) => modeByAlias.get(alias))
        .filter((mode): mode is Provider['mode'] => mode !== undefined),
    );
    if (modes.has('SIMPLE_CAP')) {
      if (c.classification !== 'project-source' || modes.size !== 1 || c.aliases.length !== 1)
        throw Error('invalid simple binding');
      simpleClients.add(c.name);
    }
    if (c.classification === 'project-source') {
      const routed = modeByAlias.get(c.aliases[0]!);
      if (
        !c.projects ||
        c.aliases.length !== 1 ||
        c.approvals.length ||
        c.background ||
        c.allowFunctions !== c.agentic ||
        (routed !== 'CONSERVATIVE_INCLUDED_ONLY' && routed !== 'SIMPLE_CAP')
      )
        throw Error('invalid scoped binding');
    } else if (c.projects || !c.approvals.length || c.agentic) throw Error('missing approval');
    unique(ids, c.name);
    unique(hashes, c.tokenHash);
  }
  const providers = cfg.managedProviders;
  // `agentic` was added after the first rollout. Omitting the defaulted false
  // value from the digest pre-image keeps unchanged schemaVersion-1 policies
  // byte-identical to what main hashed, so existing grants keep matching.
  const hashed = clients.map(({ agentic, ...client }) => {
    const ordered = agentic ? { ...client, agentic } : client;
    if (!simpleClients.has(ordered.name)) return ordered;
    // A simple pool never consults the ledger manifest. Keeping mutable seat
    // policy out of this pre-image lets a reload tune that seat without
    // invalidating grants belonging to the ledger-backed modes.
    const fixed: Record<string, unknown> = { ...ordered };
    delete fixed.aliases;
    delete fixed.limitNanos;
    delete fixed.maxOutput;
    delete fixed.allowFunctions;
    delete fixed.agentic;
    return fixed;
  });
  // `maxActive` and `conservativeConcurrency` came later still. At their
  // defaults they stay out of the pre-image too, so single-flight pools keep
  // the digest they had before per-pool concurrency existed.
  const hashedProviders = providers.map(({ maxActive, conservativeConcurrency, ...provider }) => ({
    ...provider,
    ...(maxActive !== 1 ? { maxActive } : {}),
    ...(conservativeConcurrency ? { conservativeConcurrency } : {}),
  }));
  return {
    providers,
    clients,
    manifestHash: digest(JSON.stringify({ providers: hashedProviders, clients: hashed })),
  };
}
export type Client = ReturnType<typeof loadIncluded>['clients'][number];

// Pi generates a different cache hint on each session. Neither authorize
// nor forward a caller-controlled cache namespace for this public pilot.
export function approvedBody(body: unknown) {
  const obj = z.record(z.string(), z.unknown()).parse(body);
  if ('prompt_cache_key' in obj) {
    z.uuid().parse(obj.prompt_cache_key);
    delete obj.prompt_cache_key;
  }
  return obj;
}
