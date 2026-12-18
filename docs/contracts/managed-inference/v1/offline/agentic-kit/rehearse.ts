// Offline rehearsal of the opted-in agentic client kit on a ledger backup copy.
//
//   bun run rehearse:agentic-kit --ledger <copy> [--live <path>] [--synthetic] [--keep]
//
// <copy> is a quiescent ledger copy: an `admin backup` archive or a plain
// SQLite copy. The rehearsal never opens it for writing; it works on a private
// copy in a fresh temporary directory, with synthetic provider credentials, a
// fake in-process upstream and no network. It refuses the configured live
// ledger (SIRIUS_INCLUDED_DB or --live) and refuses to start when provider
// credentials are present in the environment. --synthetic first builds a
// synthetic post-tier-raise ledger and writes its `admin backup` archive to
// <copy> (which must not exist), then rehearses on that archive.
//
// Pass criteria (owner decision, 2026-12-17), each printed as PASS or FAIL:
//   1 promote, then config-only rollback, then forward-revert rollback at a higher generation
//   2 each multi-turn tool-loop call reserves and settles
//   3 an identical resend gives 409
//   4 a secret in a tool result is redacted, settles and leaves no hold
//   5 each faulted upstream mode (error, timeout, network failure) leaves exactly the documented durable hold
//   6 zero open attempts apart from those documented holds
// plus two supporting drills: S (one dispatch holds the single in-flight slot)
// and R (the owner's resolution of a durable hold at a terminal, including
// reinstating a pool id after a supervision stop).
import 'reflect-metadata';
import { Database } from 'bun:sqlite';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { IncludedService } from '../../../../../../apps/sirius-api/src/included/service.ts';
import { admin } from '../../../../../../apps/sirius-api/src/included/admin.ts';
import { digest, loadIncluded } from '../../../../../../apps/sirius-api/src/included/config.ts';
import { bound } from '../../../../../../libs/sirius-policy/src/credits/pricing.ts';
import { reinstatedStop } from '../../../../../../libs/sirius-policy/src/credits/ledger.ts';
import { fake } from '../events';
import { EXPOSURE, checkTemplate, parseArgs, refuseLive, renderClients, selectPools } from './kit';

const offline = import.meta.dir + '/..';
function die(message: string): never {
  console.error('agentic kit rehearsal refused: ' + message);
  process.exit(2);
}

let args: ReturnType<typeof parseArgs>;
try {
  args = parseArgs(process.argv.slice(2));
} catch (e) {
  die((e as Error).message);
}
if (process.env.SIRIUS_INCLUDED_O || process.env.SIRIUS_INCLUDED_A)
  die('provider credentials are set in the environment; synthetic credentials only');
const copy = resolve(args.ledger);
if (args.ledger !== copy) die('ledger copy path must be absolute');
const configuredLive = [args.live, process.env.SIRIUS_INCLUDED_DB].filter((v): v is string => !!v);
if (args.synthetic) {
  if (existsSync(copy)) die('--synthetic writes a new copy; the path already exists');
  for (const live of configuredLive) {
    const reason = refuseLive(copy, live, { allowAbsent: true });
    if (reason) die(reason);
  }
} else {
  if (!configuredLive.length) die(refuseLive(copy, undefined)!);
  for (const live of configuredLive) {
    const reason = refuseLive(copy, live);
    if (reason) die(reason);
  }
}

// No network: the provider transport is replaced below, and anything else
// that reaches for fetch fails.
globalThis.fetch = Object.assign(
  () => Promise.reject(Error('offline rehearsal: network refused')),
  fetch,
);
process.umask(0o077);
const tmpBase = resolve(process.env.TMPDIR || tmpdir());
const work = mkdtempSync(join(tmpBase, 'agentic-kit-'));
const must = (ok: unknown, message: string) => {
  if (!ok) throw Error(message);
};

type Mode = 'ok' | 'gated' | 'error' | 'limited' | 'timeout' | 'network';
const TARGETS = ['https://api.openai.com/v1/responses', 'https://api.anthropic.com/v1/messages'];
class Rehearsal extends IncludedService {
  mode: Mode = 'ok';
  sent = 0;
  wires: string[] = [];
  gate: Promise<void> = Promise.resolve();
  protected override send(url: string, init: RequestInit): Promise<Response> {
    if (!TARGETS.includes(url)) return Promise.reject(Error('offline'));
    this.sent++;
    const body = JSON.parse(String(init.body));
    this.wires.push(JSON.stringify(body));
    const signal = init.signal!;
    switch (this.mode) {
      case 'error':
        return Promise.resolve(Response.json({ error: { type: 'server_error' } }, { status: 500 }));
      case 'limited':
        return Promise.resolve(Response.json({ error: { type: 'rate_limit' } }, { status: 429 }));
      case 'network':
        return Promise.reject(new TypeError('fetch failed'));
      case 'timeout':
        // Never answers; rejects only when the gateway's transport deadline
        // aborts the request, exactly as fetch does.
        return new Promise((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      case 'gated': {
        const gate = this.gate;
        const source = fake(body);
        return Promise.resolve(
          new Response(
            new ReadableStream({
              async start(controller) {
                await gate;
                controller.enqueue(new Uint8Array(await source.arrayBuffer()));
                controller.close();
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          ),
        );
      }
      default:
        return Promise.resolve(fake(body));
    }
  }
}
const svc = new Rehearsal();
type Route = 'responses' | 'messages';
async function call(route: Route | 'capacity', token: string, body?: unknown) {
  const res = await svc.handle(route, token, body, undefined, new AbortController().signal);
  let text: string;
  try {
    text = await res.text();
  } catch {
    text = '<incomplete stream>';
  }
  return { status: res.status, text };
}
async function capacity(token: string) {
  const r = await call('capacity', token);
  return { status: r.status, resources: r.status === 200 ? JSON.parse(r.text).resources : [] };
}

// Ledger reads go through the same admin entry point the owner uses.
const audit = (pool: string) => admin(['audit', pool]) as Record<string, any>;
function count(table: 'attempts' | 'history', file = process.env.SIRIUS_INCLUDED_DB!) {
  const db = new Database(file, { readwrite: true, create: false });
  try {
    return db.query<{ n: number }, []>('SELECT count(*) AS n FROM ' + table).get()!.n;
  } finally {
    db.close();
  }
}
function openAttempts(file = process.env.SIRIUS_INCLUDED_DB!) {
  const db = new Database(file, { readwrite: true, create: false });
  try {
    return db
      .query<{ id: string; pool: string; consumer: string; cap: string }, []>(
        'SELECT id,pool,consumer,cap FROM attempts WHERE paid IS NULL',
      )
      .all();
  } finally {
    db.close();
  }
}
function fork(name: string, from = process.env.SIRIUS_INCLUDED_DB!) {
  const target = join(work, name + '.db');
  const src = new Database(from, { readwrite: true, create: false });
  try {
    src.query('VACUUM INTO ?').run(target);
  } finally {
    src.close();
  }
  const db = new Database(target, { readwrite: true });
  db.exec('PRAGMA journal_mode=WAL;');
  db.close();
  return target;
}

// Synthetic identities. Nothing here is a real token, hash or balance.
const PROJECT = 'approved-project';
const LIMIT = '40000000000';
const tokens = {
  tierA: crypto.randomUUID(),
  tierO: crypto.randomUUID(),
  agentA: crypto.randomUUID(),
  agentO: crypto.randomUUID(),
};
const ALIAS = { anthropic: 'anthropic-' + EXPOSURE.tier, openai: 'openai-' + EXPOSURE.tier };
const baseClients = [
  ['tier-a', tokens.tierA, ALIAS.anthropic],
  ['tier-o', tokens.tierO, ALIAS.openai],
].map(([name, token, alias]) => ({
  name: name!,
  tokenHash: digest(token!),
  classification: 'project-source',
  aliases: [alias!],
  projects: [PROJECT],
  limitNanos: LIMIT,
  maxOutput: EXPOSURE.maxOutput,
  approvals: [],
}));
const template = checkTemplate(await Bun.file(import.meta.dir + '/policy.template.json').json());
const kitClients = renderClients(template, {
  names: template.clients.map((c) => (c.aliases[0] === ALIAS.anthropic ? 'agent-a' : 'agent-o')),
  tokenHashes: template.clients.map((c) =>
    digest(c.aliases[0] === ALIAS.anthropic ? tokens.agentA : tokens.agentO),
  ),
  limitNanos: LIMIT,
  project: PROJECT,
});

const inventoryTemplate = Bun.YAML.parse(
  await Bun.file(offline + '/../disabled.yaml').text(),
) as any;
let pools = { openai: 'review-a', anthropic: 'review-b' };
async function stage(name: string, generation: number, clients: unknown[]) {
  const inventory = structuredClone(inventoryTemplate);
  for (const p of inventory.managedProviders) {
    p.mode = 'CONSERVATIVE_INCLUDED_ONLY';
    p.generation = generation;
    p.poolId = pools[p.kind as 'openai' | 'anthropic'];
  }
  const inv = join(work, name + '.inventory.yaml');
  const pol = join(work, name + '.policy.json');
  await Bun.write(inv, JSON.stringify(inventory));
  await Bun.write(pol, JSON.stringify({ schemaVersion: 1, clients }));
  process.env.LLAMACTL_PROVIDERS_FILE = inv;
  process.env.SIRIUS_INCLUDED_POLICY = pol;
  return loadIncluded();
}
const upstream = (alias: string) =>
  loadIncluded()
    .providers.flatMap((p) => p.models)
    .find((m) => m.publicModelIds.includes(alias))!.upstreamModelId;
const holdFor = (alias: string) => String(bound(upstream(alias), EXPOSURE.maxOutput));

function statement(pool: string) {
  const db = new Database(process.env.SIRIUS_INCLUDED_DB!, { readwrite: true, create: false });
  try {
    const row = db
      .query<{ statement: string }, [string]>('SELECT statement FROM pools WHERE pool=?')
      .get(pool);
    must(row, 'pool ' + pool + ' missing from the copy');
    return JSON.parse(row!.statement);
  } finally {
    db.close();
  }
}
// The owner's apply step for one pool at the current configuration: a fresh
// statement at the configured generation and manifest, then the conservative
// authorization. Balances stay those of the copy's lot.
async function restate(pool: string, generation: number, expectAuthorized = true) {
  const { manifestHash } = loadIncluded();
  const { credentialHash: _, ...cur } = statement(pool);
  const expected = audit(pool).expectedRemainingNanos;
  must(expected !== null, pool + ': open attempts or no opening statement on the copy');
  await Bun.sleep(3);
  const now = Date.now();
  const remaining = BigInt(expected) < BigInt(cur.remainingNanos) ? expected : cur.remainingNanos;
  const next = {
    ...cur,
    generation,
    revision: cur.revision + 1,
    observedAt: now,
    evidenceUntil: now + 23 * 3600000,
    remainingNanos: remaining,
    manifestHash,
    proof: digest('rehearsal statement ' + crypto.randomUUID()),
  };
  must(
    admin(['import'], next) === true,
    pool + ': statement at generation ' + generation + ' refused',
  );
  const authorized =
    admin(['authorize-conservative', pool], {
      revision: next.revision,
      manifestHash,
      proof: digest('rehearsal permit ' + crypto.randomUUID()),
    }) === true;
  must(
    authorized === expectAuthorized,
    pool +
      (expectAuthorized
        ? ': conservative authorization refused (stops, variance or margin on the copy)'
        : ': conservative authorization unexpectedly granted'),
  );
}

// series '' is the captured three-turn read loop; 'edit-' is Pi's four-turn
// read, read, edit loop. Its last responses turn replays an upstream reasoning
// item, and its last messages turn replays an empty upstream thinking block
// ahead of two edit calls.
const fixture = async (route: Route, n: number, series = '') => {
  const body = await Bun.file(offline + `/fixtures/agentic-${route}-${series}turn${n}.json`).json();
  body.model = route === 'messages' ? ALIAS.anthropic : ALIAS.openai;
  return body;
};
// A fresh first turn: same shape, distinct request hash.
const fresh = async (route: Route, label: string) => {
  const body = await fixture(route, 1);
  const first = route === 'messages' ? body.messages[0] : body.input[1];
  first.content[0].text += ' [' + label + ']';
  return body;
};
const scoped = (route: Route, label: string) =>
  route === 'messages'
    ? {
        model: ALIAS.anthropic,
        project: PROJECT,
        stream: true,
        max_tokens: 1024,
        system: [{ type: 'text', text: 'Synthetic rehearsal.' }],
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Respond APPROVED ' + label }] },
        ],
      }
    : {
        model: ALIAS.openai,
        project: PROJECT,
        stream: true,
        store: false,
        max_output_tokens: 1024,
        input: [
          { role: 'system', content: 'Synthetic rehearsal.' },
          { role: 'user', content: [{ type: 'input_text', text: 'Respond APPROVED ' + label }] },
        ],
      };
const ROUTES: [Route, 'anthropic' | 'openai', string, string][] = [
  ['messages', 'anthropic', tokens.agentA, 'tool_use'],
  ['responses', 'openai', tokens.agentO, 'function_call'],
];

Object.assign(process.env, {
  SIRIUS_INCLUDED_ENABLE: '1',
  SIRIUS_INCLUDED_O: crypto.randomUUID(),
  SIRIUS_INCLUDED_A: crypto.randomUUID(),
});
delete process.env.SIRIUS_INCLUDED_STATUS_TOKEN;

// --synthetic: a disposable stand-in for the live ledger after the tier-raise
// kit (generation 2, two review-tier project-source clients, one settled call
// per pool), archived with the owner's `admin backup`.
async function synthesize() {
  const live = join(work, 'live');
  mkdirSync(live, { mode: 0o700 });
  process.env.SIRIUS_INCLUDED_DB = join(live, 'ledger.db');
  const { manifestHash } = await stage('tier-raise', 2, baseClients);
  must(admin(['init']) === true, 'init');
  const now = Date.now();
  for (const [kind, pool] of Object.entries(pools)) {
    const g = {
      poolId: pool,
      kind,
      org: 'rehearsal',
      lot: 'synthetic',
      generation: 2,
      revision: 1,
      issuedAt: now - 10000,
      observedAt: now,
      expiresAt: now + 7 * 86400000,
      evidenceUntil: now + 23 * 3600000,
      grantNanos: '100000000000',
      remainingNanos: '100000000000',
      limitNanos: '80000000000',
      marginNanos: '10010000000',
      externalNanos: '0',
      proof: digest('synthetic statement ' + pool),
      manifestHash,
      isolated: true,
      noPaidLiability: true,
      autoRecharge: false,
      noPurchasedFunds: true,
      exclusive: true,
      pricesConfirmed: true,
    };
    must(admin(['import'], g) === true, 'synthetic import');
    must(
      admin(['authorize-conservative', pool], {
        revision: 1,
        manifestHash,
        proof: digest('synthetic permit ' + pool),
      }) === true,
      'synthetic authorization',
    );
  }
  for (const [route, token] of [
    ['messages', tokens.tierA],
    ['responses', tokens.tierO],
  ] as const) {
    const r = await call(route, token, scoped(route, 'tier-raise'));
    must(r.status === 200 && r.text.includes('APPROVED'), 'synthetic tier-raise call');
  }
  must((admin(['backup', copy]) as { sha256: string }).sha256, 'synthetic backup archive');
  return process.env.SIRIUS_INCLUDED_DB!;
}

type Result = { id: string; title: string; ok: boolean; details: string[] };
const results: Result[] = [
  ['1', 'promote, config-only rollback, forward-revert rollback at a higher generation'],
  ['2', 'each multi-turn tool-loop call reserves and settles'],
  ['3', 'an identical resend gives 409'],
  ['4', 'a secret in a tool result is redacted, settles and leaves no hold'],
  ['5', 'each faulted upstream mode leaves exactly the documented durable hold'],
  ['6', 'zero open attempts apart from the documented holds'],
  ['S', 'one agentic dispatch holds the single in-flight slot until it settles'],
  ['R', 'the owner resolves a durable hold at a terminal'],
].map(([id, title]) => ({ id: id!, title: title!, ok: false, details: [] }));
const record = (id: string, detail: string) =>
  results.find((r) => r.id === id)!.details.push(detail);
const pass = (id: string) => (results.find((r) => r.id === id)!.ok = true);
let current = '1';

const holds: { mode: string; file: string; pool: string; cap: string }[] = [];
let baseGeneration = 0;
try {
  if (args.synthetic) {
    const live = await synthesize();
    const reason = refuseLive(copy, live);
    must(!reason, 'synthetic copy: ' + reason);
    for (const l of configuredLive)
      must(!refuseLive(copy, l, { allowAbsent: true }), 'synthetic copy refused');
  }
  // A private working copy; the supplied copy is only ever read.
  const ledger = join(work, 'ledger.db');
  copyFileSync(copy, ledger);
  chmodSync(ledger, 0o600);
  {
    const db = new Database(ledger, { readwrite: true });
    try {
      const v = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
      must(v === 1 || v === 901, 'not a ledger or ledger backup archive');
      must(
        db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get()!
          .integrity_check === 'ok',
        'integrity check failed',
      );
      // An `admin backup` archive is a suspended, non-serving snapshot. On the
      // private rehearsal copy only, mark it serviceable again; the pools stay
      // stopped until the kit's statements are authorized below.
      if (v === 901) db.exec('PRAGMA user_version=1;');
      db.exec('PRAGMA journal_mode=WAL;');
      const rows = db
        .query<{ pool: string; statement: string }, []>('SELECT pool,statement FROM pools')
        .all()
        .map((r) => ({ pool: r.pool, ...JSON.parse(r.statement) }));
      const retired = new Set(
        db
          .query<{ pool: string }, [string]>(
            `SELECT DISTINCT h.pool FROM history h WHERE (h.action='stop' AND h.detail!=? AND NOT ${reinstatedStop('h')}) OR h.action='variance'`,
          )
          .all(JSON.stringify('operator'))
          .map((r) => r.pool),
      );
      const picked = selectPools(rows, retired);
      if (!picked.ok) throw Error(picked.reason);
      pools = picked.pools;
      if (picked.retired.length)
        record('1', `ignored ${picked.retired.length} retired pool id(s) on the copy`);
      const chosen = rows.filter((r) => r.pool === pools.openai || r.pool === pools.anthropic);
      baseGeneration = Math.max(...chosen.map((r) => r.generation));
    } finally {
      db.close();
    }
  }
  process.env.SIRIUS_INCLUDED_DB = ledger;
  const G = baseGeneration;
  const baseFiles = await stage('base', G, baseClients);
  const baseInventory = process.env.LLAMACTL_PROVIDERS_FILE!,
    basePolicy = process.env.SIRIUS_INCLUDED_POLICY!;
  must(
    baseFiles.clients.every((c) => !c.agentic),
    'base policy must carry no agentic client',
  );

  // 1a. Promote: bundle and policy swap together at generation G+1.
  const kit = await stage('kit', G + 1, [...baseClients, ...kitClients]);
  must(kit.clients.filter((c) => c.agentic && c.allowFunctions).length === 2, 'kit clients');
  for (const pool of Object.values(pools)) await restate(pool, G + 1);
  for (const [route, kind, token] of ROUTES) {
    const a = audit(pools[kind]);
    must(a.generation === G + 1 && a.state === 'ready', kind + ' pool not ready after promote');
    const cap = await capacity(token);
    const r = cap.resources.find((x: any) => x.resource === ALIAS[kind]);
    must(r?.availability === 'available', route + ' alias unavailable after promote');
    must(r.maxConcurrency === EXPOSURE.singleInFlightLimit, 'single in-flight limit changed');
  }
  record(
    '1',
    `promoted generation ${G} -> ${G + 1}; both agentic aliases available, maxConcurrency 1`,
  );

  // 2. Multi-turn tool loops: every turn is its own reservation and settles.
  current = '2';
  for (const [route, kind, token, marker] of ROUTES) {
    for (const [series, turns] of [
      ['', [1, 2, 3]],
      ['edit-', [1, 2, 3, 4]],
    ] as const) {
      const label = series ? 'read, read, edit loop' : 'read loop';
      for (const n of turns) {
        const before = count('attempts');
        const r = await call(route, token, await fixture(route, n, series));
        const at = `${route} ${label} turn ${n}`;
        must(r.status === 200, `${at}: HTTP ${r.status}`);
        must(r.text.includes(n === 1 ? marker : 'APPROVED'), `${at}: unexpected frames`);
        must(count('attempts') === before + 1, `${at}: no reservation`);
        must(openAttempts().length === 0, `${at}: not settled`);
      }
      const a = audit(pools[kind]);
      must(a.heldNanos === '0' && a.openAttempts === 0, kind + ' holds after the loop');
      record(
        '2',
        `${route} ${label}: ${turns.length} turns reserved and settled (spent ${a.spentNanos}, held 0)`,
      );
    }
  }
  pass('2');

  // 3. Identical resend.
  current = '3';
  for (const [route, , token] of ROUTES) {
    const before = count('attempts');
    const r = await call(route, token, await fixture(route, 1));
    must(
      r.status === 409 && r.text.includes('admission_refused'),
      `${route}: resend HTTP ${r.status}`,
    );
    must(count('attempts') === before, route + ': resend wrote an attempt');
    record('3', `${route}: identical turn-1 resend -> 409 admission_refused, no new attempt`);
  }
  pass('3');

  // 4. A secret-shaped tool result is redacted before transport, then settles.
  current = '4';
  const secretShaped = ['sk', 'rehearsal', 'synthetic', 'value'].join('-');
  const scan =
    /-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\bBearer\s+\S{12,}|(?:password|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s]{8,}/i;
  for (const [route, , token] of ROUTES) {
    const body = await fixture(route, 2);
    if (route === 'messages')
      for (const m of body.messages)
        for (const b of m.content)
          if (b.type === 'tool_result') b.content = 'fixture line one\n' + secretShaped;
    if (route === 'responses')
      for (const i of body.input)
        if (i.type === 'function_call_output') i.output = 'fixture line one\n' + secretShaped;
    const before = count('attempts'),
      sent = svc.sent,
      wires = svc.wires.length;
    const r = await call(route, token, body);
    must(r.status === 200 && r.text.includes('APPROVED'), `${route}: HTTP ${r.status}`);
    must(
      count('attempts') === before + 1 && svc.sent === sent + 1 && svc.wires.length === wires + 1,
      route + ': redacted body did not reserve and reach upstream exactly once',
    );
    const wire = svc.wires.at(-1)!;
    must(
      wire.includes('[REDACTED:credential]') && !scan.test(wire),
      route + ': forwarded wire still carries a secret-shaped string',
    );
    must(openAttempts().length === 0, route + ': hold left');
    record(
      '4',
      `${route}: secret in tool result -> [REDACTED:credential], one settled attempt, no hold`,
    );
  }
  pass('4');

  // S. The single in-flight slot is held from reservation to settlement.
  current = 'S';
  {
    let release!: () => void;
    svc.gate = new Promise<void>((r) => (release = r));
    svc.mode = 'gated';
    const first = await svc.handle(
      'responses',
      tokens.agentO,
      await fresh('responses', 'slot drill'),
      undefined,
      new AbortController().signal,
    );
    must(first.status === 200, 'slot drill: first turn refused');
    must(openAttempts().length === 1, 'slot drill: no open reservation while streaming');
    for (const token of [tokens.agentO, tokens.tierO]) {
      const cap = await capacity(token);
      const r = cap.resources.find((x: any) => x.resource === ALIAS.openai);
      must(r && r.freeSlots === 0, 'slot drill: a free slot was advertised mid-dispatch');
    }
    svc.mode = 'ok';
    const other = await call('responses', tokens.tierO, scoped('responses', 'slot drill'));
    must(other.status === 409, 'slot drill: a second client was admitted mid-dispatch');
    release();
    must((await first.text()).includes('function_call'), 'slot drill: frames');
    must(openAttempts().length === 0, 'slot drill: not settled');
    const after = await call('responses', tokens.tierO, scoped('responses', 'slot drill after'));
    must(after.status === 200, 'slot drill: slot not released after settlement');
    record(
      'S',
      'while one agentic turn streamed: open attempts 1, freeSlots 0 for every client of the pool, a second client got 409; after settlement the slot was free again',
    );
  }
  pass('S');

  // 5. Faulted upstream modes, each on its own fork of the promoted copy
  // (a durable hold blocks the pool's only slot).
  current = '5';
  const main = process.env.SIRIUS_INCLUDED_DB!;
  const faults: [string, Mode, Route, 'anthropic' | 'openai', string, number, string][] = [
    ['error', 'error', 'responses', 'openai', tokens.agentO, 502, 'upstream_unconfirmed'],
    ['error-429', 'limited', 'messages', 'anthropic', tokens.agentA, 429, 'provider_limited'],
    ['timeout', 'timeout', 'responses', 'openai', tokens.agentO, 503, 'included_unavailable'],
    [
      'network failure',
      'network',
      'messages',
      'anthropic',
      tokens.agentA,
      503,
      'included_unavailable',
    ],
  ];
  const realTimeout = AbortSignal.timeout;
  for (const [label, mode, route, kind, token, status, code] of faults) {
    const file = fork('fault-' + mode, main);
    process.env.SIRIUS_INCLUDED_DB = file;
    svc.mode = mode;
    // The transport deadline is 90 s; compress it in this process only so
    // the real abort path runs without the wait.
    if (mode === 'timeout')
      AbortSignal.timeout = (ms: number) => realTimeout.call(AbortSignal, ms >= 1000 ? 50 : ms);
    let r;
    try {
      r = await call(route, token, await fresh(route, 'fault ' + label));
    } finally {
      AbortSignal.timeout = realTimeout;
      svc.mode = 'ok';
    }
    must(r.status === status && r.text.includes(code), `${label}: HTTP ${r.status} ${r.text}`);
    const open = openAttempts();
    const cap = holdFor(ALIAS[kind]);
    must(
      open.length === 1 && open[0]!.pool === pools[kind] && open[0]!.cap === cap,
      `${label}: expected exactly one durable hold of the worst-case bound`,
    );
    const a = audit(pools[kind]);
    must(a.state === 'held' && a.openAttempts === 1 && a.heldNanos === cap, label + ': audit');
    const blocked = await call(route, token, await fresh(route, 'after ' + label));
    must(blocked.status === 409, label + ': pool admitted a call over a durable hold');
    holds.push({ mode: label, file, pool: pools[kind], cap });
    record(
      '5',
      `${label}: HTTP ${status} ${code}; 1 open attempt holding ${cap} nanos on the ${kind} pool; pool slot blocked (409)`,
    );
  }
  process.env.SIRIUS_INCLUDED_DB = main;
  pass('5');

  // R. The owner's resolution at a terminal, on a fork of the error fork:
  // suspend, resolve with evidence, fresh statement, authorize, serve again.
  current = 'R';
  {
    const errorFork = holds[0]!;
    process.env.SIRIUS_INCLUDED_DB = fork('resolution', errorFork.file);
    const pool = errorFork.pool;
    const [held] = openAttempts();
    must(admin(['suspend', pool]) === true, 'suspend');
    must(
      admin(['resolve', pool], {
        id: held!.id,
        actualNanos: held!.cap,
        proof: digest('synthetic final liability evidence'),
      }) === true,
      'resolve',
    );
    const a = audit(pool);
    must(a.state === 'suspended' && a.openAttempts === 0, 'resolution: audit');
    await restate(pool, G + 1);
    must(audit(pool).state === 'ready', 'resolution: pool not ready after re-authorization');
    const r = await call('responses', tokens.agentO, await fresh('responses', 'after resolution'));
    must(r.status === 200 && openAttempts().length === 0, 'resolution: call did not settle');
    record(
      'R',
      'suspend -> resolve (actual = worst-case bound) -> fresh statement -> authorize-conservative -> next call settled',
    );
    // The same resolution after the supervision timer has already stopped the
    // pool for an overdue hold. On this private fork only, the hold is aged
    // past the 120 s supervision threshold instead of waiting for it.
    process.env.SIRIUS_INCLUDED_DB = fork('supervised', errorFork.file);
    {
      const raw = new Database(process.env.SIRIUS_INCLUDED_DB, { readwrite: true, create: false });
      raw.run('UPDATE attempts SET sent = sent - 180000 WHERE paid IS NULL');
      raw.close();
    }
    const supervised = admin(['supervise', pool]) as Record<string, any>;
    must(
      supervised.alerts.includes('overdue') && supervised.state === 'suspended',
      'supervision did not stop the pool for an overdue hold',
    );
    const [overdue] = openAttempts();
    must(
      admin(['resolve', pool], {
        id: overdue!.id,
        actualNanos: overdue!.cap,
        proof: digest('synthetic final liability evidence, supervised'),
      }) === true && audit(pool).openAttempts === 0,
      'resolve after supervision stop',
    );
    // Without reinstate the timer stop keeps the pool id refused.
    await restate(pool, G + 1, false);
    must(audit(pool).state === 'suspended', 'pool served after a supervision stop');
    const reinstated = admin(['reinstate', pool], {
      reason: 'synthetic final liability matched the held attempt',
      proof: digest('synthetic owner evidence, supervised'),
    }) as Record<string, any>;
    must(reinstated.reinstated === true, 'reinstate refused: ' + reinstated.refused);
    // Reinstate records the owner's decision only; it never authorizes.
    must(
      audit(pool).state === 'suspended' &&
        audit(pool).lastReinstate?.revision === reinstated.revision,
      'reinstate changed the serving state or left no audit trail',
    );
    must(
      admin(['authorize-conservative', pool], {
        revision: reinstated.revision,
        manifestHash: loadIncluded().manifestHash,
        proof: digest('rehearsal permit after reinstate'),
      }) === true,
      'authorize-conservative refused after reinstate',
    );
    must(audit(pool).state === 'ready', 'supervised: pool not ready after reinstate');
    const served = await call(
      'responses',
      tokens.agentO,
      await fresh('responses', 'after reinstate'),
    );
    must(served.status === 200 && openAttempts().length === 0, 'supervised: call did not settle');
    record(
      'R',
      'after a supervision stop for an overdue hold: resolve -> fresh statement (authorize-conservative refused) -> reinstate -> authorize-conservative -> next call settled',
    );
    process.env.SIRIUS_INCLUDED_DB = main;
  }
  pass('R');

  // 1b. Config-only rollback: put back the generation-G files. The ledger
  // stays at G+1, so nothing is admitted and nothing is written.
  current = '1';
  process.env.LLAMACTL_PROVIDERS_FILE = baseInventory;
  process.env.SIRIUS_INCLUDED_POLICY = basePolicy;
  {
    const attempts = count('attempts'),
      history = count('history');
    for (const token of [tokens.agentA, tokens.agentO])
      must((await capacity(token)).status === 401, 'config-only rollback: agentic token accepted');
    for (const [route, token] of [
      ['messages', tokens.tierA],
      ['responses', tokens.tierO],
    ] as const) {
      const cap = await capacity(token);
      must(
        cap.status === 200 && cap.resources.every((x: any) => x.availability === 'unavailable'),
        'config-only rollback: capacity advertised',
      );
      const r = await call(route, token, scoped(route, 'config rollback'));
      must(r.status === 409, `config-only rollback: ${route} HTTP ${r.status}`);
    }
    must(
      count('attempts') === attempts && count('history') === history,
      'config-only rollback wrote to the ledger',
    );
    record(
      '1',
      `config-only rollback to generation ${G} files: agentic tokens 401, base clients 409, no capacity, ledger unchanged`,
    );
  }

  // 1c. Forward revert: the prior policy republished at generation G+2.
  await stage('revert', G + 2, baseClients);
  for (const pool of Object.values(pools)) await restate(pool, G + 2);
  for (const [route, kind, token] of [
    ['messages', 'anthropic', tokens.tierA],
    ['responses', 'openai', tokens.tierO],
  ] as const) {
    must(audit(pools[kind]).generation === G + 2, 'forward revert generation');
    const r = await call(route, token, scoped(route, 'forward revert'));
    must(
      r.status === 200 && r.text.includes('APPROVED'),
      `forward revert: ${route} HTTP ${r.status}`,
    );
  }
  for (const token of [tokens.agentA, tokens.agentO])
    must((await capacity(token)).status === 401, 'forward revert: agentic token accepted');
  must(openAttempts().length === 0, 'forward revert: open attempts');
  record(
    '1',
    `forward revert at generation ${G + 2}: prior clients served and settled, agentic tokens 401`,
  );
  pass('1');

  // 6. Final ledger state.
  current = '6';
  for (const pool of Object.values(pools)) {
    const a = audit(pool);
    must(
      a.openAttempts === 0 && a.heldNanos === '0',
      pool + ': open attempts on the rehearsal ledger',
    );
  }
  record('6', 'rehearsal ledger: 0 open attempts on both pools');
  for (const h of holds) {
    const open = openAttempts(h.file);
    must(open.length === 1 && open[0]!.cap === h.cap, h.mode + ': hold changed');
    record('6', `${h.mode} fork: exactly the documented hold (1 open attempt, ${h.cap} nanos)`);
  }
  const resolved = openAttempts(join(work, 'resolution.db'));
  must(resolved.length === 0, 'resolution fork: open attempts');
  record('6', 'resolution fork: 0 open attempts');
  pass('6');
} catch (e) {
  record(current, 'error: ' + (e as Error).message);
} finally {
  if (!args.keep && work.startsWith(tmpBase + '/agentic-kit-'))
    rmSync(work, { recursive: true, force: true });
}

console.log(
  `agentic kit rehearsal: copy ${args.synthetic ? 'synthetic backup archive' : 'supplied'}, base generation ${baseGeneration}, kit ${baseGeneration + 1}, forward revert ${baseGeneration + 2}`,
);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.id} ${r.title}`);
  for (const d of r.details) console.log('    ' + d);
}
const ok = results.every((r) => r.ok);
console.log(
  'RECORD ' +
    JSON.stringify({
      result: ok ? 'PASS' : 'FAIL',
      exposure: EXPOSURE,
      criteria: Object.fromEntries(results.map((r) => [r.id, r.ok])),
      holds: holds.map(({ mode, cap }) => ({ mode, cap })),
    }),
);
console.log('RESULT ' + (ok ? 'PASS' : 'FAIL'));
if (args.keep) console.log('kept private work directory ' + work);
if (!ok) {
  console.error('agentic kit rehearsal: FAIL');
  process.exitCode = 1;
}
