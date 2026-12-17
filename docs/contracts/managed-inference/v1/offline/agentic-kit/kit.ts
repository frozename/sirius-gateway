// Generic helpers for the opted-in agentic client kit. The kit itself (token
// hashes, balances, client ids) never lives in this repository; the template
// carries the reviewed exposure values and owner placeholders only.
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';

// Owner decision, 2026-12-17: review tier at maxOutput 4096 (raised only after
// one supervised agentic call settles cleanly), 25 POSTs per agentic process,
// and the single in-flight slot per provider stays at one.
export const EXPOSURE = {
  tier: 'review',
  maxOutput: 4096,
  callCapPerProcess: 25,
  singleInFlightLimit: 1,
} as const;

const placeholder = z.string().regex(/^<owner: [^<>]+>$/);
const client = z.strictObject({
  name: placeholder,
  tokenHash: placeholder,
  classification: z.literal('project-source'),
  aliases: z.tuple([z.string().regex(new RegExp('^[a-z]+-' + EXPOSURE.tier + '$'))]),
  projects: z.array(placeholder).min(1),
  limitNanos: placeholder,
  maxOutput: z.literal(EXPOSURE.maxOutput),
  approvals: z.array(z.never()).length(0),
  agentic: z.literal(true),
  allowFunctions: z.literal(true),
});
const template = z.strictObject({
  kit: z.literal('agentic-clients'),
  exposure: z.strictObject({
    tier: z.literal(EXPOSURE.tier),
    maxOutput: z.literal(EXPOSURE.maxOutput),
    maxOutputRaise: z.string().min(1),
    callCapPerProcess: z.literal(EXPOSURE.callCapPerProcess),
    singleInFlightLimit: z.literal(EXPOSURE.singleInFlightLimit),
    holdTolerance: z.string().min(1),
    holdResolution: z.string().min(1),
  }),
  clients: z.array(client).min(1),
});
export type Template = z.infer<typeof template>;

export function checkTemplate(raw: unknown): Template {
  const t = template.parse(raw);
  const aliases = t.clients.map((c) => c.aliases[0]);
  if (new Set(aliases).size !== aliases.length) throw Error('one agentic client per alias');
  return t;
}

// Fill the owner placeholders. In this repository only the rehearsal calls
// this, with synthetic values; the real kit is rendered in the operator area.
export function renderClients(
  t: Template,
  values: { names: string[]; tokenHashes: string[]; limitNanos: string; project: string },
) {
  if (values.names.length !== t.clients.length || values.tokenHashes.length !== t.clients.length)
    throw Error('one name and token hash per kit client');
  return t.clients.map((c, i) => ({
    ...c,
    name: values.names[i]!,
    tokenHash: values.tokenHashes[i]!,
    projects: c.projects.map(() => values.project),
    limitNanos: values.limitNanos,
    approvals: [] as never[],
  }));
}

// The rehearsal only ever works on a private copy of a quiescent ledger copy.
// It refuses the configured live ledger however it is reached (same path,
// symlink or hard link), a copy that still has SQLite sidecars beside it (a
// writer may hold it open), and any run where the live path is not known.
// A path as the service would open it, for comparison only: a leading ~ is
// expanded, the path must then be absolute, and the deepest existing ancestor
// is resolved through symlinks (so a missing file still compares equal to the
// same path reached through a linked directory). Undefined when the path cannot
// be normalized.
export function normalizePath(p: string, home = process.env.HOME): string | undefined {
  let v = p;
  if (v === '~' || v.startsWith('~/')) {
    if (!home || !isAbsolute(home)) return undefined;
    v = home + v.slice(1);
  }
  if (!isAbsolute(v)) return undefined;
  v = resolve(v);
  const rest: string[] = [];
  let head = v;
  for (;;) {
    if (existsSync(head)) {
      try {
        return join(realpathSync.native(head), ...rest.reverse());
      } catch {
        return undefined;
      }
    }
    const up = dirname(head);
    if (up === head) return v;
    rest.push(basename(head));
    head = up;
  }
}

// Refuses a ledger copy that is, or may be, the configured live ledger. The
// paths are compared after normalization, so a live path that does not exist
// (mistyped, unexpanded ~, not yet created) is still compared, and refused
// outright unless the caller is about to create a new copy (allowAbsent):
// a live path that names nothing protects nothing.
export function refuseLive(
  copy: string,
  live: string | undefined,
  opts: { allowAbsent?: boolean } = {},
): string | undefined {
  if (!isAbsolute(copy)) return 'ledger copy path must be absolute';
  if (!live) return 'the configured live ledger path is unknown: set SIRIUS_INCLUDED_DB or --live';
  if (resolve(copy) === resolve(live)) return 'refusing the configured live ledger';
  const nLive = normalizePath(live);
  if (!nLive) return 'the configured live ledger path must be absolute: ' + JSON.stringify(live);
  const nCopy = normalizePath(copy);
  if (!nCopy || nCopy === nLive || nCopy.toLowerCase() === nLive.toLowerCase())
    return 'refusing the configured live ledger';
  if (!existsSync(nLive)) {
    if (!opts.allowAbsent)
      return 'the configured live ledger path does not exist; check --live and SIRIUS_INCLUDED_DB';
  } else if (existsSync(copy)) {
    if (realpathSync(copy) === realpathSync(nLive)) return 'refusing the configured live ledger';
    const a = statSync(copy),
      b = statSync(nLive);
    if (a.dev === b.dev && a.ino === b.ino) return 'refusing a hard link to the live ledger';
  }
  for (const suffix of ['-wal', '-shm', '-journal'])
    if (lstatSync(copy + suffix, { throwIfNoEntry: false }))
      return 'ledger copy has a ' + suffix.slice(1) + ' sidecar; copy a quiescent backup instead';
  return undefined;
}

// Picks the rehearsal pool per provider kind from a ledger copy. A pool id
// whose history holds a variance, or a non-operator stop that no owner
// reinstate covers, cannot be re-authorized for conservative dispatch as it
// stands, so it is treated as retired: it is ignored and reported. A
// supervision stop the owner has not reinstated yet counts as retired here.
// Exactly one serviceable pool per kind must remain.
export function selectPools(
  rows: { pool: string; kind: string }[],
  retired: Set<string>,
):
  | { ok: true; pools: { openai: string; anthropic: string }; retired: string[] }
  | { ok: false; reason: string } {
  const out: Record<string, string> = {};
  for (const kind of ['openai', 'anthropic']) {
    const live = rows.filter((r) => r.kind === kind && !retired.has(r.pool));
    if (live.length !== 1)
      return {
        ok: false,
        reason: `the copy must hold exactly one serviceable ${kind} pool (found ${live.length}; retired pool ids are ignored)`,
      };
    out[kind] = live[0]!.pool;
  }
  return {
    ok: true,
    pools: { openai: out.openai!, anthropic: out.anthropic! },
    retired: rows.filter((r) => retired.has(r.pool)).map((r) => r.pool),
  };
}

export interface Args {
  ledger: string;
  live: string | undefined;
  synthetic: boolean;
  keep: boolean;
}
export function parseArgs(argv: string[]): Args {
  const out: Args = { ledger: '', live: undefined, synthetic: false, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ledger' || a === '--live') {
      const v = argv[++i];
      if (!v) throw Error(a + ' needs a path');
      if (a === '--ledger') out.ledger = v;
      else out.live = v;
    } else if (a === '--synthetic') out.synthetic = true;
    else if (a === '--keep') out.keep = true;
    else throw Error('unexpected argument ' + a);
  }
  if (!out.ledger)
    throw Error('usage: rehearse --ledger <copy> [--live <path>] [--synthetic] [--keep]');
  return out;
}
