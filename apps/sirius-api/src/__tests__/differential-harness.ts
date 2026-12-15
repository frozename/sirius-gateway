// Differential harness for issue #54. Drives clients WITHOUT the `agentic`
// opt-in through the real ingress stack and returns a deterministic record of
// admission outcomes, reserved caps, settlement and hold behaviour. The
// pinned record in included-differential.test.ts was produced by running this
// same file against main; it imports only modules main has, so the identical
// file runs unchanged in a main checkout. Keep both trees' records in sync
// before changing any admission, pricing or hold code.
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Ledger } from '@sirius/policy/credits/ledger';
import { loadIncluded, digest } from '../included/config';
import { IncludedService } from '../included/service';
import { createE2eApp } from './e2e-setup';
import { fake } from '../../../../docs/contracts/managed-inference/v1/offline/events';

// Obviously synthetic credentials; they match no real token prefix.
const PUB_TOKEN = 'diff-public-token';
const PLAIN_TOKEN = 'diff-plain-token';
const WRONG_TOKEN = 'diff-wrong-token';
const B1 = { model: 'openai-fast', input: 'diff fixture one', max_output_tokens: 1024 };
const B_TOOLS = {
  model: 'openai-fast',
  input: 'diff fixture tools',
  max_output_tokens: 1024,
  tools: [{ type: 'function', name: 'read', parameters: { type: 'object' } }],
};
const B_STREAM = { ...B1, stream: true };
const scoped = (text: string, project = 'approved-project') => ({
  project,
  model: 'anthropic-fast',
  stream: true,
  max_tokens: 1024,
  system: [{ type: 'text', text: 'ambient harness text' }],
  messages: [{ role: 'user', content: [{ type: 'text', text }] }],
});
// The exact body shape an opted-in client would send. A non-opted client must
// be refused it identically on main and on the branch.
const AGENTIC_SHAPED = {
  project: 'approved-project',
  model: 'anthropic-fast',
  stream: true,
  max_tokens: 1024,
  system: [{ type: 'text', text: 'ambient harness text' }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'read fixture.txt' }] },
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'read', input: { path: 'fixture.txt' } }],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'fixture line' }],
    },
  ],
  tools: [{ name: 'read', input_schema: { type: 'object' } }],
};

type Injected = { statusCode: number; json: () => { error?: { code?: string } } };
const outcome = (res: Injected) => ({
  status: res.statusCode,
  code: res.json().error?.code ?? null,
});

const auditOf = (db: Ledger, pool: string) => {
  const { state, openAttempts, heldNanos, spentNanos } = db.audit(pool);
  if (openAttempts === undefined || heldNanos === undefined || spentNanos === undefined)
    throw Error('unregistered pool ' + pool);
  return { state, openAttempts, heldNanos, spentNanos };
};

const enc = new TextEncoder();
const sse = (events: unknown[]) =>
  enc.encode(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''));

export async function runDifferential(): Promise<Record<string, unknown>> {
  const app = await createE2eApp();
  const dir = mkdtempSync(tmpdir() + '/sirius-differential-');
  const old = { ...process.env };
  const vector = readFileSync(
    resolve(import.meta.dir, '../../../../docs/contracts/managed-inference/v1/disabled.yaml'),
    'utf8',
  );
  const record: Record<string, unknown> = {};
  const dbs: Ledger[] = [];
  try {
    Object.assign(process.env, {
      LLAMACTL_PROVIDERS_FILE: dir + '/inventory.yaml',
      SIRIUS_INCLUDED_ENABLE: '1',
      SIRIUS_INCLUDED_POLICY: dir + '/policy',
      SIRIUS_INCLUDED_O: 'diff-upstream-o',
      SIRIUS_INCLUDED_A: 'diff-upstream-a',
      SIRIUS_INCLUDED_STATUS_TOKEN: 'diff-status-token',
    });
    const server = app.getHttpAdapter().getInstance();
    const svc = app.get(IncludedService);
    const send = (route: string, payload?: unknown, auth = PUB_TOKEN, headers = {}) =>
      server.inject({
        method: payload ? 'POST' : 'GET',
        url: '/included/v1/' + route,
        headers: { authorization: 'Bearer ' + auth, ...headers },
        payload,
      });
    const importPools = (db: Ledger, manifestHash: string) => {
      const now = Date.now();
      for (const p of loadIncluded().providers) {
        if (
          !db.importGrant({
            credentialHash: digest(process.env[p.apiKeyRef.slice(1)]!),
            poolId: p.poolId,
            kind: p.kind,
            org: 'org',
            lot: 'december',
            generation: 1,
            revision: 1,
            issuedAt: now - 1000,
            observedAt: now,
            expiresAt: now + 86400000,
            evidenceUntil: now + 3600000,
            grantNanos: '10000000000',
            remainingNanos: '10000000000',
            limitNanos: '9000000000',
            marginNanos: '5010000000',
            externalNanos: '0',
            proof: 'b'.repeat(64),
            manifestHash,
            isolated: true,
            noPaidLiability: true,
            autoRecharge: false,
            noPurchasedFunds: true,
            exclusive: true,
            pricesConfirmed: true,
          })
        )
          throw Error('grant import failed');
      }
    };

    // ---- phase A: a public client on STRICT pools (JSON and streamed) ----
    writeFileSync(dir + '/inventory.yaml', vector.replaceAll('DISABLED', 'STRICT_INCLUDED_ONLY'));
    writeFileSync(
      dir + '/policy',
      JSON.stringify({
        schemaVersion: 1,
        clients: [
          {
            name: 'pub',
            classification: 'public',
            tokenHash: digest(PUB_TOKEN),
            aliases: ['openai-fast'],
            limitNanos: '9000000000',
            maxOutput: 1024,
            approvals: [B1, B_TOOLS, B_STREAM].map((v) => ({
              resource: v.model,
              digest: digest(JSON.stringify(v)),
            })),
            allowFunctions: false,
          },
        ],
      }),
    );
    process.env.SIRIUS_INCLUDED_DB = dir + '/ledger-a';
    const dbA = new Ledger(dir + '/ledger-a', true);
    dbs.push(dbA);
    const cfgA = loadIncluded();
    importPools(dbA, cfgA.manifestHash);
    const phaseA: Record<string, unknown> = { manifestHash: cfgA.manifestHash };
    Object.assign(svc, {
      send: async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        if (!url.endsWith('responses')) throw Error('unexpected route');
        return Response.json({
          id: 'r_diff',
          status: 'completed',
          model: body.model,
          usage: {
            input_tokens: 1000,
            output_tokens: 100,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          },
        });
      },
    });
    phaseA.wrongToken = outcome(await send('responses', B1, WRONG_TOKEN));
    phaseA.approvedJson = (await send('responses', B1)).statusCode;
    phaseA.auditAfterApproved = auditOf(dbA, 'review-a');
    phaseA.repeat = outcome(await send('responses', B1));
    phaseA.repeatDifferentKey = outcome(
      await send('responses', B1, PUB_TOKEN, { 'idempotency-key': 'diff-key-2' }),
    );
    phaseA.unapproved = outcome(await send('responses', { ...B1, input: 'diff fixture other' }));
    phaseA.toolsRefused = outcome(await send('responses', B_TOOLS));
    // A streamed public request: observe the reserved cap while the attempt is
    // open, then settle.
    let ctrlA!: ReadableStreamDefaultController<Uint8Array>;
    Object.assign(svc, {
      send: () =>
        Promise.resolve(
          new Response(new ReadableStream({ start(c) { ctrlA = c; } }), {
            headers: { 'content-type': 'text/event-stream' },
          }),
        ),
    });
    const resA = await svc.handle(
      'responses',
      PUB_TOKEN,
      B_STREAM,
      undefined,
      new AbortController().signal,
    );
    phaseA.streamStatus = resA.status;
    if (resA.status !== 200) throw Error('phase A stream refused: ' + resA.status);
    phaseA.streamInflight = auditOf(dbA, 'review-a');
    const readerA = resA.body!.getReader();
    ctrlA.enqueue(
      sse([
        {
          type: 'response.output_text.delta',
          item_id: 'msg_1',
          output_index: 0,
          content_index: 0,
          delta: 'APPROVED',
        },
      ]),
    );
    phaseA.firstFrame = new TextDecoder().decode((await readerA.read()).value);
    ctrlA.enqueue(
      sse([
        {
          type: 'response.completed',
          response: {
            id: 'r_diff',
            model: 'gpt-6-luna',
            status: 'completed',
            usage: {
              input_tokens: 1000,
              input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
              output_tokens: 100,
            },
          },
        },
      ]),
    );
    ctrlA.close();
    while (!(await readerA.read()).done) continue;
    phaseA.auditAfterStream = auditOf(dbA, 'review-a');
    record.phaseA = phaseA;

    // ---- phase B: a project-source client WITHOUT the opt-in ----
    writeFileSync(dir + '/inventory.yaml', vector.replaceAll('DISABLED', 'CONSERVATIVE_INCLUDED_ONLY'));
    writeFileSync(
      dir + '/policy',
      JSON.stringify({
        schemaVersion: 1,
        clients: [
          {
            name: 'plain',
            classification: 'project-source',
            tokenHash: digest(PLAIN_TOKEN),
            projects: ['approved-project'],
            aliases: ['anthropic-fast'],
            limitNanos: '9000000000',
            maxOutput: 4096,
            approvals: [],
            allowFunctions: false,
          },
        ],
      }),
    );
    process.env.SIRIUS_INCLUDED_DB = dir + '/ledger-b';
    const dbB = new Ledger(dir + '/ledger-b', true);
    dbs.push(dbB);
    const cfgB = loadIncluded();
    importPools(dbB, cfgB.manifestHash);
    for (const p of cfgB.providers) {
      if (
        !dbB.authorizeConservative(p.poolId, {
          revision: 1,
          manifestHash: cfgB.manifestHash,
          proof: 'b'.repeat(64),
        })
      )
        throw Error('conservative authorization failed');
    }
    const phaseB: Record<string, unknown> = { manifestHash: cfgB.manifestHash };
    const callsB: string[] = [];
    Object.assign(svc, {
      send: async (url: string, init: RequestInit) => {
        callsB.push(url);
        return fake(JSON.parse(String(init.body)));
      },
    });
    phaseB.wrongToken = outcome(await send('messages', scoped('diff wrong'), WRONG_TOKEN));
    phaseB.scopedOk = (await send('messages', scoped('diff scoped'), PLAIN_TOKEN)).statusCode;
    phaseB.auditAfterScoped = auditOf(dbB, 'review-b');
    phaseB.agenticShapedRefused = outcome(await send('messages', AGENTIC_SHAPED, PLAIN_TOKEN));
    phaseB.wrongProject = outcome(
      await send('messages', scoped('diff project', 'other-project'), PLAIN_TOKEN),
    );
    phaseB.secretText = outcome(
      await send('messages', scoped('Bearer ' + 'x'.repeat(20)), PLAIN_TOKEN),
    );
    phaseB.auditAfterRefusals = auditOf(dbB, 'review-b');
    phaseB.protocolMismatch = outcome(
      await send('responses', { model: 'anthropic-fast', input: 'diff mismatch' }, PLAIN_TOKEN),
    );
    // The reserved cap: open attempt while the stream is in flight, settled
    // once the terminal chunk flows.
    let ctrlB!: ReadableStreamDefaultController<Uint8Array>;
    Object.assign(svc, {
      send: () =>
        Promise.resolve(
          new Response(new ReadableStream({ start(c) { ctrlB = c; } }), {
            headers: { 'content-type': 'text/event-stream' },
          }),
        ),
    });
    const resB = await svc.handle(
      'messages',
      PLAIN_TOKEN,
      scoped('diff cap'),
      undefined,
      new AbortController().signal,
    );
    phaseB.capStatus = resB.status;
    if (resB.status !== 200) throw Error('phase B cap refused: ' + resB.status);
    phaseB.capInflight = auditOf(dbB, 'review-b');
    const readerB = resB.body!.getReader();
    ctrlB.enqueue(
      sse([
        {
          type: 'message_start',
          message: {
            id: 'm_diff',
            model: 'claude-haiku-5-5',
            usage: {
              input_tokens: 10,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 1,
            },
          },
        },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'APPROVED' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
        { type: 'message_stop' },
      ]),
    );
    ctrlB.close();
    while (!(await readerB.read()).done) continue;
    phaseB.auditAfterCap = auditOf(dbB, 'review-b');
    // Durable hold: a transport failure after reservation keeps the attempt
    // open and the cap held; a retry is refused while it stands. Runs last:
    // it leaves the pool with an open attempt.
    Object.assign(svc, {
      send: async () => {
        throw Error('diff network failure');
      },
    });
    const heldRes = await svc.handle(
      'messages',
      PLAIN_TOKEN,
      scoped('diff hold'),
      undefined,
      new AbortController().signal,
    );
    phaseB.holdStatus = heldRes.status;
    phaseB.holdAudit = auditOf(dbB, 'review-b');
    const retry = await svc.handle(
      'messages',
      PLAIN_TOKEN,
      scoped('diff hold'),
      undefined,
      new AbortController().signal,
    );
    phaseB.holdRetryStatus = retry.status;
    phaseB.holdAuditAfterRetry = auditOf(dbB, 'review-b');
    phaseB.upstreamCalls = callsB.length;
    record.phaseB = phaseB;
  } finally {
    for (const db of dbs) db.close();
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env, old);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
  return record;
}

if (import.meta.main) {
  console.log(JSON.stringify(await runDifferential(), null, 2));
}