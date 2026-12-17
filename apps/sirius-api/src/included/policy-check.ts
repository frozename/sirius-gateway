// Load check for a candidate included policy and its tier inventory. The
// verdict always comes from loadIncluded(), the loader the gateway runs, so
// this command cannot drift from the binary. Everything else here only
// locates the offending path for the operator, plus one stricter rule: every
// client tier (alias) must be served by the inventory, public clients too.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { readSiriusDocument } from '@sirius/provider-fromfile';
import { rates, version } from '@sirius/policy/credits/pricing';
import { loadIncluded } from './config';

export type CheckResult =
  { ok: true; manifestHash: string } | { ok: false; path: string; reason: string };
type Doc = 'policy' | 'inventory';
type Segment = string | number | symbol;

const fail = (path: string, reason: string): CheckResult => ({ ok: false, path, reason });
function render(doc: Doc, path: readonly Segment[]) {
  let out = doc as string;
  for (const s of path)
    out += typeof s === 'number' ? `[${s}]` : out === doc ? `:${String(s)}` : `.${String(s)}`;
  return out;
}
function at(value: unknown, path: readonly Segment[]) {
  let v = value;
  for (const s of path) {
    if (v === null || typeof v !== 'object') return undefined;
    v = (v as Record<PropertyKey, unknown>)[s as PropertyKey];
  }
  return v;
}
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strings = (v: unknown) => list(v).filter((s): s is string => typeof s === 'string');

interface Docs {
  inventory: unknown;
  policy: unknown;
}
function providers(docs: Docs) {
  return list(record(docs.inventory).managedProviders).map(record);
}
function served(docs: Docs, alias: string, conservative = false) {
  return providers(docs).some(
    (p) =>
      (!conservative || p.mode === 'CONSERVATIVE_INCLUDED_ONLY') &&
      list(p.models).some((m) => strings(record(m).publicModelIds).includes(alias)),
  );
}
function missingTier(docs: Docs): CheckResult | undefined {
  const clients = list(record(docs.policy).clients).map(record);
  for (const [i, c] of clients.entries())
    for (const [j, alias] of strings(c.aliases).entries())
      if (!served(docs, alias))
        return fail(
          render('policy', ['clients', i, 'aliases', j]),
          `tier "${alias}" is missing from the inventory`,
        );
}

function locateSchema(err: z.ZodError, docs: Docs): CheckResult {
  const issue = err.issues[0]!;
  if (issue.code === 'unrecognized_keys') {
    for (const doc of ['inventory', 'policy'] as const) {
      const target = record(at(docs[doc], issue.path));
      if (issue.keys.every((k) => Object.hasOwn(target, k)))
        return fail(render(doc, [...issue.path, issue.keys[0]!]), 'unknown key');
    }
  }
  const doc: Doc = ['clients', 'schemaVersion'].includes(String(issue.path[0]))
    ? 'policy'
    : 'inventory';
  return fail(render(doc, issue.path), issue.message);
}
function locateTariff(docs: Docs): CheckResult | undefined {
  for (const [i, p] of providers(docs).entries()) {
    const o = p.kind === 'openai';
    for (const [j, raw] of list(p.models).entries()) {
      const m = record(raw);
      const id = String(m.upstreamModelId);
      const aliases = strings(m.publicModelIds).join('", "');
      const path = (field: string) =>
        render('inventory', ['managedProviders', i, 'models', j, field]);
      if (!Object.hasOwn(rates, id))
        return fail(
          path('upstreamModelId'),
          `model behind alias "${aliases}" is outside the tariff`,
        );
      if (m.protocol !== (o ? 'responses' : 'messages'))
        return fail(path('protocol'), 'protocol does not match the provider kind');
      if (m.priceVersion !== id + version)
        return fail(path('priceVersion'), 'price version does not match the current tariff');
    }
  }
}
function locateClient(docs: Docs): CheckResult | undefined {
  const clients = list(record(docs.policy).clients).map(record);
  for (const [i, c] of clients.entries()) {
    const path = (...rest: Segment[]) => render('policy', ['clients', i, ...rest]);
    if (c.classification === 'project-source') {
      const aliases = strings(c.aliases);
      if (aliases.length !== 1)
        return fail(path('aliases'), 'a scoped client has exactly one tier');
      if (!served(docs, aliases[0]!))
        return fail(path('aliases', 0), `tier "${aliases[0]}" is missing from the inventory`);
      if (!served(docs, aliases[0]!, true))
        return fail(
          path('aliases', 0),
          `tier "${aliases[0]}" is not served by a CONSERVATIVE_INCLUDED_ONLY pool`,
        );
      if (!c.projects) return fail(path('projects'), 'a scoped client needs a projects allowlist');
      if (list(c.approvals).length)
        return fail(path('approvals'), 'a scoped client has no approvals');
      if (c.background) return fail(path('background'), 'a scoped client cannot run in background');
      if ((c.allowFunctions ?? false) !== (c.agentic ?? false))
        return fail(path('agentic'), 'agentic and allowFunctions must be set together');
    } else {
      if (c.projects) return fail(path('projects'), 'a public client has no projects');
      if (!list(c.approvals).length)
        return fail(path('approvals'), 'a public client needs approvals');
      if (c.agentic) return fail(path('agentic'), 'a public client cannot be agentic');
    }
  }
}
function locateBinding(docs: Docs): CheckResult | undefined {
  const names = new Set(list(record(docs.inventory).providers).map((p) => String(record(p).name)));
  const seen = { pool: new Set<string>(), kind: new Set<string>(), model: new Set<string>() };
  const ps = providers(docs);
  for (const [i, p] of ps.entries()) {
    const path = (...rest: Segment[]) => render('inventory', ['managedProviders', i, ...rest]);
    for (const [field, set, value] of [
      ['name', names, p.name],
      ['poolId', seen.pool, p.poolId],
      ['kind', seen.kind, p.kind],
    ] as const) {
      if (set.has(String(value)))
        return fail(path(field), `conflicting ${field} "${String(value)}"`);
      set.add(String(value));
    }
    if (p.generation !== ps[0]?.generation)
      return fail(path('generation'), 'every managed provider carries the same generation');
    if (p.apiKeyRef !== (p.kind === 'openai' ? '$SIRIUS_INCLUDED_O' : '$SIRIUS_INCLUDED_A'))
      return fail(path('apiKeyRef'), 'key reference does not match the provider kind');
    for (const [j, raw] of list(p.models).entries()) {
      const m = record(raw);
      const id = String(m.upstreamModelId);
      if (seen.model.has(id))
        return fail(path('models', j, 'upstreamModelId'), 'conflicting model');
      seen.model.add(id);
      for (const [k, alias] of strings(m.publicModelIds).entries()) {
        const at = path('models', j, 'publicModelIds', k);
        if (Object.hasOwn(rates, alias)) return fail(at, `alias "${alias}" is ambiguous`);
        if (names.has(alias)) return fail(at, `conflicting alias "${alias}"`);
        names.add(alias);
      }
    }
  }
  const clients = list(record(docs.policy).clients).map(record);
  for (const field of ['name', 'tokenHash'] as const) {
    const set = new Set<string>();
    for (const [i, c] of clients.entries()) {
      if (set.has(String(c[field])))
        return fail(render('policy', ['clients', i, field]), `conflicting ${field}`);
      set.add(String(c[field]));
    }
  }
}

function read(policyFile: string, tiersFile: string): Docs | CheckResult {
  let inventory: unknown, policy: unknown;
  try {
    inventory = readSiriusDocument(tiersFile);
  } catch {
    return fail('inventory', 'cannot read the tier inventory as YAML');
  }
  try {
    policy = JSON.parse(readFileSync(policyFile, 'utf8'));
  } catch {
    return fail('policy', 'cannot read the candidate policy as JSON');
  }
  return { inventory, policy };
}

export function checkPolicy(policyFile: string, tiersFile: string): CheckResult {
  const policyPath = resolve(policyFile);
  const tiersPath = resolve(tiersFile);
  const docs = read(policyPath, tiersPath);
  if ('ok' in docs) return docs;
  const saved = [process.env.LLAMACTL_PROVIDERS_FILE, process.env.SIRIUS_INCLUDED_POLICY];
  let manifestHash: string;
  try {
    process.env.LLAMACTL_PROVIDERS_FILE = tiersPath;
    process.env.SIRIUS_INCLUDED_POLICY = policyPath;
    manifestHash = loadIncluded().manifestHash;
  } catch (err) {
    if (err instanceof z.ZodError) return locateSchema(err, docs);
    const message = err instanceof Error ? err.message : String(err);
    const located =
      message === 'unsupported tariff'
        ? locateTariff(docs)
        : message === 'invalid scoped binding' || message === 'missing approval'
          ? locateClient(docs)
          : locateBinding(docs);
    return located ?? fail('policy+inventory', `the loader refused the pair: ${message}`);
  } finally {
    for (const [key, value] of [
      ['LLAMACTL_PROVIDERS_FILE', saved[0]],
      ['SIRIUS_INCLUDED_POLICY', saved[1]],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  return missingTier(docs) ?? { ok: true, manifestHash };
}

const usage = 'usage: bun run policy:check <candidate-policy-file> [--tiers <tier-inventory-file>]';
export function parseArgs(args: string[], env: Record<string, string | undefined>) {
  let policy: string | undefined, tiers: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--tiers') {
      if (tiers !== undefined || args[i + 1] === undefined) return;
      tiers = args[++i];
    } else if (a.startsWith('-') || policy !== undefined) return;
    else policy = a;
  }
  tiers ??= env.LLAMACTL_PROVIDERS_FILE?.trim() || undefined;
  if (!policy || !tiers) return;
  return { policy, tiers };
}

if (import.meta.main) {
  const parsed = parseArgs(process.argv.slice(2), process.env);
  if (!parsed) {
    console.error(usage);
    process.exit(2);
  }
  const result = checkPolicy(parsed.policy, parsed.tiers);
  if (result.ok) console.log(result.manifestHash);
  else {
    console.error(`policy:check FAIL ${result.path}: ${result.reason}`);
    process.exitCode = 1;
  }
}
