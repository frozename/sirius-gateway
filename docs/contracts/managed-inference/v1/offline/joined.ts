import { createE2eApp } from '../../../../../apps/sirius-api/src/__tests__/e2e-setup.ts';
import { IncludedService } from '../../../../../apps/sirius-api/src/included/service.ts';
import {
  digest,
  approvedBody,
  loadIncluded,
} from '../../../../../apps/sirius-api/src/included/config.ts';
import { Ledger } from '../../../../../libs/sirius-policy/src/credits/ledger.ts';
import { fake } from './events';
const SECRET_SCAN =
  /-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\bBearer\s+\S{12,}|(?:password|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s]{8,}/i;
const REDACTED_CREDENTIAL = '[REDACTED:credential]';
const [llama, pen, pi] = process.argv.slice(2) as [string, string, string];
const { startAgentServer } = await import(llama + '/packages/remote/src/server/serve.ts');
const { includedCostStatus, includedCapacity, includedForecast } = await import(
  llama + '/packages/remote/src/config/managed-sirius-client.ts'
);
import { mkdtempSync, writeFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
if (process.env.NODE_ENV !== 'test' || !process.env.HOME || !pi)
  throw Error('requires isolated test home and three checkout paths');
const root = mkdtempSync(process.env.HOME! + '/isolated-'),
  dir = mkdtempSync(root + '/rehearse-');
async function exercise(k: string, port = '', trial = '') {
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-install',
      '--no-env-file',
      '--preload',
      import.meta.dir + '/loopback.ts',
      import.meta.dir + '/driver.ts',
      pen,
      pi,
      k,
      port,
    ],
    {
      env: { PATH: process.env.PATH, HOME: root, TRIAL: trial || crypto.randomUUID() },
      stdout: 'inherit',
      stderr: 'inherit',
    },
  );
  if ((await child.exited) !== 0) throw Error(k + ' failed');
}
for (const k of ['claude', 'openai']) await exercise(k);
const app = await createE2eApp();
const token = crypto.randomUUID(),
  internal = crypto.randomUUID();
const inventory = dir + '/inventory',
  policy = dir + '/policy',
  relay = dir + '/relay',
  ledger = dir + '/ledger';
Object.assign(process.env, {
  LLAMACTL_PROVIDERS_FILE: inventory,
  SIRIUS_INCLUDED_ENABLE: '1',
  SIRIUS_INCLUDED_POLICY: policy,
  SIRIUS_INCLUDED_DB: ledger,
  SIRIUS_INCLUDED_O: crypto.randomUUID(),
  SIRIUS_INCLUDED_A: crypto.randomUUID(),
  LLAMACTL_INCLUDED_RELAY_FILE: relay,
});
await Bun.write(
  inventory,
  (await Bun.file(import.meta.dir + '/../disabled.yaml').text()).replaceAll(
    'DISABLED',
    'STRICT_INCLUDED_ONLY',
  ),
);
const bench = Array.from({ length: 96 }, (_, i) => ({
  model: 'openai-fast',
  input: 'Synthetic fixture ' + i,
  stream: true,
  max_output_tokens: 1024,
}));
const probeToken = crypto.randomUUID();
const benchToken = crypto.randomUUID(),
  benchInternal = crypto.randomUUID();
const approvedDigests = await Promise.all(
  ['a', 'o'].map(async (k) =>
    digest(JSON.stringify(approvedBody(await Bun.file(root + '/' + k + '.json').json()))),
  ),
);
await Bun.write(
  policy,
  JSON.stringify({
    schemaVersion: 1,
    clients: [
      {
        name: 'timing',
        background: true,
        classification: 'public',
        aliases: ['openai-fast'],
        limitNanos: '2000000000',
        maxOutput: 4096,
        approvals: bench.map((body) => ({
          resource: body.model,
          digest: digest(JSON.stringify(body)),
        })),
        tokenHash: digest(benchInternal),
      },
      {
        name: 'trial',
        classification: 'public',
        aliases: ['openai-fast', 'anthropic-fast'],
        limitNanos: '2000000000',
        maxOutput: 4096,
        approvals: approvedDigests.map((digest, i) => ({
          digest,
          resource: i ? 'openai-fast' : 'anthropic-fast',
        })),
        tokenHash: digest(internal),
      },
    ],
  }),
);
const db = new Ledger(ledger, true);
const { providers, manifestHash } = loadIncluded();
const now = Date.now();
for (const p of providers)
  if (
    !db.importGrant({
      kind: p.kind,
      poolId: p.poolId,
      credentialHash: digest(process.env[p.apiKeyRef.slice(1)]!),
      manifestHash,
      org: 'testing',
      lot: 'trial',
      generation: 1,
      revision: 1,
      issuedAt: now - 9999,
      observedAt: now,
      expiresAt: now + 86400000,
      evidenceUntil: now + 3600000,
      grantNanos: '5000000000',
      remainingNanos: '5000000000',
      limitNanos: '2000000000',
      externalNanos: '0',
      marginNanos: '100000000',
      proof: digest('offline'),
      isolated: true,
      noPaidLiability: true,
      autoRecharge: false,
      noPurchasedFunds: true,
      exclusive: true,
      pricesConfirmed: true,
    })
  )
    throw Error('grant');
const svc = app.get(IncludedService);
const upstreamWires: string[] = [];

Object.assign(svc, {
  send: async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    upstreamWires.push(JSON.stringify(body));
    return fake(body);
  },
});

await app.listen(0, '127.0.0.1');
const direct = await app.getUrl();
Object.assign(process.env, {
  SIRIUS_INCLUDED_STATUS_URL: direct + '/included/v1/status',
  SIRIUS_INCLUDED_STATUS_TOKEN: crypto.randomUUID(),
  LLAMACTL_SIRIUS_PROVIDERS: inventory,
});
writeFileSync(dir + '/bench', benchInternal, { mode: 0o600 });
writeFileSync(dir + '/token', internal, { mode: 0o600 });
await Bun.write(
  relay,
  JSON.stringify({
    schemaVersion: 1,
    port: Number(new URL(direct).port),
    clients: [
      { tokenHash: digest(benchToken), tokenFile: dir + '/bench' },
      { tokenHash: digest(token), tokenFile: dir + '/token' },
      { tokenHash: digest(probeToken), tokenFile: dir + '/token', discoveryOnly: true },
    ],
  }),
);
const agent = startAgentServer({ tokenHash: digest(crypto.randomUUID()) });
try {
  if ((await includedCapacity()).filter((p: any) => p.available).length !== 2)
    throw Error('expected two approved aliases');
  let probeTime = Date.now();
  const { createLocalSeatHealthService, LOCAL_SEAT_HEALTH_TTL_MS } = await import(
    pen + '/packages/daemon/src/services/local-seat-health.ts'
  );
  const health = createLocalSeatHealthService({
    agents: () =>
      ['openai-fast', 'anthropic-fast'].map((name) => ({
        name,
        adapter: 'stdio-acp',
        health: {
          url: agent.url + '/included/v1',
          bearer_file: dir + '/probe',
          expect_model: name,
        },
      })),
    readFile: async () => probeToken,
    now: () => probeTime,
  });
  if (health.getUnhealthyAgents().size !== 2) throw Error('unprobed seats must be unavailable');
  await health.refresh();
  if (health.getUnhealthyAgents().size !== 0) throw Error('approved seats missing');
  for (const k of ['claude', 'openai']) {
    await exercise(k, new URL(agent.url).port, token);
    probeTime += LOCAL_SEAT_HEALTH_TTL_MS;
    await health.refresh();
    const denied = health.getUnhealthyAgents();
    if (!denied.has('anthropic-fast') || denied.has('openai-fast') !== (k === 'openai'))
      throw Error('seat discovery drift');
  }
  for (const p of providers) {
    const state = db.status(p.poolId);
    console.log(p.kind, state.heldNanos, state.spentNanos);
    if (!state.available || state.spentNanos === '0') process.exitCode = 1;
  }
  const background = async () => {
    const r = await fetch(agent.url + '/included/v1/capacity', {
      headers: { authorization: 'Bearer ' + benchToken },
    });
    return ((await r.json()) as any).resources[0].eligibleForBackgroundWork;
  };
  if (await background()) throw Error('background without surplus');
  if (
    !db.reconcile('review-a', {
      org: 'testing',
      lot: 'trial',
      revision: 1,
      observedAt: Date.now(),
      remainingNanos: '4999997500',
      paidDeltaNanos: '0',
      externalNanos: '0',
      proof: digest('synthetic cut'),
    })
  )
    throw Error('reconcile');
  const forecasts = await includedForecast({
    poolId: 'review-a',
    generation: 1,
    finishGuardMs: 3600000,
    observedMs: 86400000,
    observedPriorityNanos: '100000000',
    highNanos: '200000000',
    operationalFloorNanos: '500000000',
    committedNanos: '0',
    expectedDemandNanos: '500000000',
    eligibleBacklogNanos: '500000000',
    serviceLimitNanos: '400000000',
  });
  if (
    !db.schedule(forecasts.find((p: any) => p.poolId === 'review-a')?.backgroundWindow) ||
    !(await background())
  )
    throw Error('missing adaptive capacity');
  console.log('verified forecast, opening and protected floor');
  const cut = await includedCostStatus();
  if (
    cut.length !== 2 ||
    cut.some(
      (p: any) =>
        !p.matched ||
        p.available !== (p.pool?.poolId === 'review-a') ||
        p.pool?.reconciliation?.reconciled !== p.available,
    )
  )
    throw Error('independent cuts');
  const timings: number[][] = [[], []];
  for (let n = 0; n < 48; n++)
    for (const i of [n % 2, 1 - (n % 2)]) {
      const start = performance.now();
      const r = await fetch((i ? agent.url : direct) + '/included/v1/responses', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + (i ? benchToken : benchInternal),
          'content-type': 'application/json',
        },
        body: JSON.stringify(bench[n * 2 + i]),
      });
      if (!r.ok || !(await r.text()).includes('response.completed'))
        throw Error('timing fixture failed');
      if (n >= 8) timings[i]!.push(performance.now() - start);
    }
  for (const t of timings) {
    t.sort((a, b) => a - b);
    console.log('mock SSE median p95', t[19], t[37]);
  }
  if ((await includedCapacity()).some((p: any) => p.available))
    throw Error('spent approval advertised');
  const status = await includedCostStatus();
  if (
    status.length !== 2 ||
    status.some(
      (p: any) => !p.matched || p.available || p.pool?.reconciliation?.reconciled !== p.available,
    )
  )
    throw Error('status mismatch');
  console.log('matched', status.length, 'aliases', (await includedCapacity()).length);
  const times: number[][] = [[], []];
  for (let n = 0; n < 220; n++)
    for (const i of [n % 2, 1 - (n % 2)]) {
      const start = performance.now();
      const r = await fetch((i ? agent.url : direct) + '/included/v1/capacity', {
        headers: { authorization: 'Bearer ' + (i ? token : internal) },
      });
      if (!r.ok) throw Error('bad status');
      await r.json();
      if (n >= 20) times[i]!.push(performance.now() - start);
    }
  for (const t of times) {
    t.sort((a, b) => a - b);
    console.log('median p95', t[99], t[189]);
  }
  const inventory2 = dir + '/inventory2',
    policy2 = dir + '/policy2',
    ledger2 = dir + '/ledger2';
  await Bun.write(
    inventory2,
    (await Bun.file(import.meta.dir + '/../disabled.yaml').text()).replaceAll(
      'DISABLED',
      'CONSERVATIVE_INCLUDED_ONLY',
    ),
  );
  // The agentic tool-loop phase runs at the go-live kit exposure: review tier,
  // maxOutput 4096, opt-in and allowFunctions on, one in-flight slot per pool.
  const agentA = crypto.randomUUID(),
    agentO = crypto.randomUUID();
  const review = { messages: 'anthropic-review', responses: 'openai-review' };
  await Bun.write(
    policy2,
    JSON.stringify({
      schemaVersion: 1,
      clients: [
        {
          name: 'agent-a',
          classification: 'project-source',
          aliases: [review.messages],
          projects: ['approved-project'],
          limitNanos: '40000000000',
          maxOutput: 4096,
          approvals: [],
          agentic: true,
          allowFunctions: true,
          tokenHash: digest(agentA),
        },
        {
          name: 'agent-o',
          classification: 'project-source',
          aliases: [review.responses],
          projects: ['approved-project'],
          limitNanos: '40000000000',
          maxOutput: 4096,
          approvals: [],
          agentic: true,
          allowFunctions: true,
          tokenHash: digest(agentO),
        },
      ],
    }),
  );
  Object.assign(process.env, {
    LLAMACTL_PROVIDERS_FILE: inventory2,
    SIRIUS_INCLUDED_POLICY: policy2,
    SIRIUS_INCLUDED_DB: ledger2,
  });
  const db2 = new Ledger(ledger2, true);
  try {
    const conservative = loadIncluded();
    for (const p of conservative.providers) {
      if (
        !db2.importGrant({
          kind: p.kind,
          poolId: p.poolId,
          credentialHash: digest(process.env[p.apiKeyRef.slice(1)]!),
          manifestHash: conservative.manifestHash,
          org: 'testing',
          lot: 'trial',
          generation: 1,
          revision: 1,
          issuedAt: now - 9999,
          observedAt: now,
          expiresAt: now + 86400000,
          evidenceUntil: now + 3600000,
          // Each review-tier turn reserves its worst-case bound, so the
          // synthetic grant leaves headroom for one turn at a time.
          grantNanos: '60000000000',
          remainingNanos: '60000000000',
          limitNanos: '50000000000',
          externalNanos: '0',
          marginNanos: '6010000000',
          proof: digest('offline'),
          isolated: true,
          noPaidLiability: true,
          autoRecharge: false,
          noPurchasedFunds: true,
          exclusive: true,
          pricesConfirmed: true,
        }) ||
        !db2.authorizeConservative(p.poolId, {
          revision: 1,
          manifestHash: conservative.manifestHash,
          proof: digest('offline'),
        })
      )
        throw Error('conservative grant');
    }
    const fixture = async (route: 'messages' | 'responses', n: number) => {
      const body = await Bun.file(
        import.meta.dir + `/fixtures/agentic-${route}-turn${n}.json`,
      ).json();
      body.model = review[route];
      return body;
    };
    const post = (route: string, token: string, body: unknown) =>
      fetch(direct + '/included/v1/' + route, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    // Row counts, read on a separate read-only connection, so a zero-cost or
    // duplicated write cannot hide behind the status projection.
    const rows = () => {
      const ro = new Database(ledger2, { readonly: true });
      try {
        const n = (t: 'attempts' | 'history') =>
          ro.query<{ n: number }, []>('SELECT count(*) AS n FROM ' + t).get()!.n;
        return { attempts: n('attempts'), history: n('history') };
      } finally {
        ro.close();
      }
    };
    for (const [route, token, marker] of [
      ['messages', agentA, 'tool_use'],
      ['responses', agentO, 'function_call'],
    ] as const) {
      // A full client-side tool loop: tool call, tool result, final answer.
      // Every turn is its own reservation and settles before the next.
      for (const n of [1, 2, 3]) {
        const prior = rows().attempts;
        const r = await post(route, token, await fixture(route, n));
        const text = await r.text();
        if (!r.ok || !text.includes(n === 1 ? marker : 'APPROVED'))
          throw Error('agentic ' + route + ' turn ' + n + ' failed');
        if (conservative.providers.some((p: any) => db2.status(p.poolId).heldNanos !== '0'))
          throw Error('agentic ' + route + ' turn ' + n + ' left a hold');
        if (rows().attempts !== prior + 1)
          throw Error('agentic ' + route + ' turn ' + n + ' did not write exactly one attempt');
      }
      // The request hash, not Idempotency-Key, is the dedupe key: an identical
      // resend is refused before any reservation.
      const resend = await post(route, token, await fixture(route, 1));
      if (resend.status !== 409 || !(await resend.text()).includes('admission_refused'))
        throw Error('agentic ' + route + ' identical resend admitted');
      const counted = rows();
      // A secret-shaped tool result is redacted before transport, then settles.
      const leak = await fixture(route, 2);
      const secretShaped = ['sk', 'joined', 'synthetic', 'value'].join('-');
      for (const item of leak.messages ?? leak.input)
        if (item.type === 'function_call_output') item.output = secretShaped;
        else if (Array.isArray(item.content))
          for (const b of item.content) if (b.type === 'tool_result') b.content = secretShaped;
      const wireCount = upstreamWires.length;
      const redacted = await post(route, token, leak);
      const text = await redacted.text();
      if (redacted.status !== 200 || !text.includes('APPROVED'))
        throw Error('agentic ' + route + ' redacted tool result failed');
      if (upstreamWires.length !== wireCount + 1)
        throw Error('agentic ' + route + ' redacted tool result did not reach upstream once');
      const wire = upstreamWires.at(-1) ?? '';
      if (!wire.includes(REDACTED_CREDENTIAL) || SECRET_SCAN.test(wire))
        throw Error('agentic ' + route + ' upstream wire carries a secret-shaped string');
      const after = rows();
      if (after.attempts !== counted.attempts + 1 || after.history !== counted.history + 2)
        throw Error('agentic ' + route + ' redacted tool result did not reserve and settle once');
      if (conservative.providers.some((p: any) => db2.status(p.poolId).heldNanos !== '0'))
        throw Error('agentic ' + route + ' redacted tool result left a hold');
      console.log(
        'agentic',
        route,
        'three turns settled (1 attempt each), resend 409, secret tool result redacted and settled',
      );
    }
    for (const p of conservative.providers) {
      const state = db2.status(p.poolId);
      console.log('agentic', p.kind, state.heldNanos, state.spentNanos);
      if (state.spentNanos === '0' || state.heldNanos !== '0') process.exitCode = 1;
    }
    console.log('agentic review-tier tool loops settled');
  } finally {
    db2.close();
  }
} finally {
  db.close();
  await app.close();
  await agent.stop();
}
