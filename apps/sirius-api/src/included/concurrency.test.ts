import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Ledger } from '@sirius/policy/credits/ledger';
import { digest, loadIncluded } from './config';
import { IncludedService } from './service';

const inventory = `apiVersion: llamactl/v1
kind: SiriusProviderList
providers: []
managedProviders:
  - schemaVersion: 1
    name: included-openai
    kind: openai
    apiKeyRef: $SIRIUS_INCLUDED_O
    poolId: review-a
    generation: 1
    mode: STRICT_INCLUDED_ONLY
    maxActive: 3
    models:
      - upstreamModelId: gpt-6-luna
        publicModelIds: [openai-fast]
        protocol: responses
        priceVersion: gpt-6-luna-global-standard-20261212
  - schemaVersion: 1
    name: included-anthropic
    kind: anthropic
    apiKeyRef: $SIRIUS_INCLUDED_A
    poolId: review-b
    generation: 1
    mode: STRICT_INCLUDED_ONLY
    models:
      - upstreamModelId: claude-haiku-5-5
        publicModelIds: [anthropic-fast]
        protocol: messages
        priceVersion: claude-haiku-5-5-global-standard-20261212
`;

const payloads = ['one', 'two', 'three', 'four', 'five', 'six'].map((input) => ({
  model: 'openai-fast',
  input,
  max_output_tokens: 1024,
}));

async function until(check: () => boolean) {
  const deadline = Date.now() + 10000;
  while (!check()) {
    if (Date.now() > deadline) throw Error('timed out waiting for state');
    await Bun.sleep(2);
  }
}

function scenario(overrides: { limitNanos?: string } = {}) {
  const dir = mkdtempSync(tmpdir() + '/sirius-concurrency-');
  const old = { ...process.env };
  const token = crypto.randomUUID(),
    upstream = crypto.randomUUID(),
    second = crypto.randomUUID();
  writeFileSync(dir + '/inventory.yaml', inventory);
  writeFileSync(
    dir + '/policy',
    JSON.stringify({
      schemaVersion: 1,
      clients: [
        {
          name: 'solo',
          classification: 'public',
          tokenHash: digest(token),
          aliases: ['openai-fast', 'anthropic-fast'],
          limitNanos: '9000000000',
          maxOutput: 1024,
          approvals: [
            ...payloads.map((v) => ({ resource: v.model, digest: digest(JSON.stringify(v)) })),
            {
              resource: 'anthropic-fast',
              digest: digest(
                JSON.stringify({ model: 'anthropic-fast', messages: [] }),
              ),
            },
          ],
        },
      ],
    }),
  );
  Object.assign(process.env, {
    LLAMACTL_PROVIDERS_FILE: dir + '/inventory.yaml',
    SIRIUS_INCLUDED_ENABLE: '1',
    SIRIUS_INCLUDED_POLICY: dir + '/policy',
    SIRIUS_INCLUDED_DB: dir + '/ledger',
    SIRIUS_INCLUDED_O: upstream,
    SIRIUS_INCLUDED_A: second,
  });
  const db = new Ledger(dir + '/ledger', true);
  const config = loadIncluded();
  const now = Date.now();
  for (const p of config.providers)
    expect(
      db.importGrant({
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
        limitNanos: overrides.limitNanos ?? '9000000000',
        marginNanos: '1000000000',
        externalNanos: '0',
        proof: 'b'.repeat(64),
        manifestHash: config.manifestHash,
        isolated: true,
        noPaidLiability: true,
        autoRecharge: false,
        noPurchasedFunds: true,
        exclusive: true,
        pricesConfirmed: true,
      }),
    ).toBe(true);
  const service = new IncludedService();
  const signal = new AbortController().signal;
  const capacity = async () =>
    (await service.handle('capacity', token, undefined, undefined, signal)).json();
  const slot = (body: { resource: string }, r: any) =>
    r.resources.find((x: any) => x.resource === body.resource);
  const cleanup = () => {
    db.close();
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env, old);
    rmSync(dir, { recursive: true, force: true });
  };
  return { db, service, token, signal, capacity, slot, cleanup };
}

test('maxActive and conservativeConcurrency default to 1 and false when omitted', () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-concurrency-');
  writeFileSync(dir + '/inventory.yaml', inventory);
  try {
    writeFileSync(
      dir + '/policy',
      JSON.stringify({
        schemaVersion: 1,
        clients: [
          {
            name: 'solo',
            classification: 'public',
            tokenHash: 'a'.repeat(64),
            aliases: ['openai-fast'],
            limitNanos: '9000000000',
            maxOutput: 1024,
            approvals: [{ resource: 'openai-fast', digest: 'c'.repeat(64) }],
          },
        ],
      }),
    );
    process.env.LLAMACTL_PROVIDERS_FILE = dir + '/inventory.yaml';
    process.env.SIRIUS_INCLUDED_POLICY = dir + '/policy';
    const { providers } = loadIncluded();
    expect(providers[1]).toMatchObject({ poolId: 'review-b', maxActive: 1, conservativeConcurrency: false });
    writeFileSync(dir + '/inventory.yaml', inventory.replace('maxActive: 3', 'maxActive: 0'));
    expect(() => loadIncluded()).toThrow();
    writeFileSync(dir + '/inventory.yaml', inventory.replace('maxActive: 3', 'maxActive: 17'));
    expect(() => loadIncluded()).toThrow();
    writeFileSync(
      dir + '/inventory.yaml',
      inventory.replace('mode: STRICT_INCLUDED_ONLY\n    maxActive: 3', 'mode: STRICT_INCLUDED_ONLY\n    maxActive: 3\n    conservativeConcurrency: strict'),
    );
    expect(() => loadIncluded()).toThrow();
  } finally {
    delete process.env.LLAMACTL_PROVIDERS_FILE;
    delete process.env.SIRIUS_INCLUDED_POLICY;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a pool with maxActive 3 admits three in-flight calls, refuses the fourth and reports slots', async () => {
  const { db, service, token, signal, capacity, slot, cleanup } = scenario();
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const sent: string[] = [];
  (service as unknown as { send: (url: string) => Promise<Response> }).send = async (url: string) => {
    sent.push(url);
    await gate;
    return Response.json({
      id: 'r',
      status: 'completed',
      model: 'gpt-6-luna',
      usage: {
        input_tokens: 1000,
        output_tokens: 100,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      },
    });
  };
  try {
    const before = await capacity();
    expect(slot({ resource: 'openai-fast' }, before)).toMatchObject({
      availability: 'available',
      maxConcurrency: 3,
      freeSlots: 3,
    });
    expect(slot({ resource: 'anthropic-fast' }, before)).toMatchObject({
      maxConcurrency: 1,
      freeSlots: 1,
    });
    const inflight = payloads
      .slice(0, 3)
      .map((body) => service.handle('responses', token, body, undefined, signal));
    // The hold exists only once the send is committed; wait for that signal.
    await until(() => sent.length === 3);
    const audit = db.audit('review-a');
    expect('openAttempts' in audit && audit.openAttempts).toBe(3);
    const middle = await capacity();
    expect(slot({ resource: 'openai-fast' }, middle)).toMatchObject({
      availability: 'unavailable',
      maxConcurrency: 3,
      freeSlots: 0,
    });
    const refused = await service.handle('responses', token, payloads[3]!, undefined, signal);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('admission_refused');
    expect(sent).toHaveLength(3);
    release();
    expect(await Promise.all(inflight.map((p) => p.then((r) => r.status)))).toEqual([
      200,
      200,
      200,
    ]);
    expect(db.status('review-a').spentNanos).toBe('450000');
    const after = await service.handle('responses', token, payloads[4]!, undefined, signal);
    expect(after.status).toBe(200);
    await after.arrayBuffer();
  } finally {
    cleanup();
  }
});

test('free slots never exceed the holds the pool balance can still fund', async () => {
  // usable = 700000000; one hold costs 263524000, so the pool funds two
  // holds even though three slots are free.
  const { service, token, signal, capacity, slot, cleanup } = scenario({
    limitNanos: '700000000',
  });
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const sent: string[] = [];
  (service as unknown as { send: (url: string) => Promise<Response> }).send = async (url: string) => {
    sent.push(url);
    await gate;
    return Response.json({
      id: 'r',
      status: 'completed',
      model: 'gpt-6-luna',
      usage: {
        input_tokens: 1000,
        output_tokens: 100,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      },
    });
  };
  try {
    const before = await capacity();
    expect(slot({ resource: 'openai-fast' }, before)).toMatchObject({
      availability: 'available',
      maxConcurrency: 3,
      freeSlots: 2,
    });
    const inflight = payloads
      .slice(0, 2)
      .map((body) => service.handle('responses', token, body, undefined, signal));
    await until(() => sent.length === 2);
    const middle = await capacity();
    expect(slot({ resource: 'openai-fast' }, middle)).toMatchObject({
      availability: 'unavailable',
      maxConcurrency: 3,
      freeSlots: 0,
    });
    const refused = await service.handle('responses', token, payloads[2]!, undefined, signal);
    expect(refused.status).toBe(409);
    release();
    expect(await Promise.all(inflight.map((p) => p.then((r) => r.status)))).toEqual([200, 200]);
  } finally {
    cleanup();
  }
});

for (const [mode, outcome] of [
  ['reject', 503],
  ['http', 502],
  ['abort', 503],
] as const) {
  test(`a ${mode} failure keeps its durable hold until verification settles it`, async () => {
    const { db, service, token, signal, capacity, slot, cleanup } = scenario();
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const sent: string[] = [];
    const ac = new AbortController();
    const success = () =>
      Response.json({
        id: 'r',
        status: 'completed',
        model: 'gpt-6-luna',
        usage: {
          input_tokens: 1000,
          output_tokens: 100,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      });
    (
      service as unknown as {
        send: (url: string, init: RequestInit) => Promise<Response>;
      }
    ).send = async (url: string, init: RequestInit) => {
      sent.push(url);
      if (mode === 'abort') {
        // Only the three gated holds observe the abort; later sends succeed.
        if (sent.length <= 3)
          await new Promise((_, reject) =>
            init.signal!.addEventListener('abort', () => reject(init.signal!.reason), {
              once: true,
            }),
          );
        return success();
      }
      await gate;
      if (sent.length <= 3) {
        if (mode === 'reject') throw Error('upstream unreachable');
        return new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
      }
      return success();
    };
    try {
      const inflight = payloads.slice(0, 3).map((body) =>
        service.handle('responses', token, body, undefined, mode === 'abort' ? ac.signal : signal),
      );
      await until(() => sent.length === 3);
      const held = db.audit('review-a');
      expect('openAttempts' in held && held.openAttempts).toBe(3);
      if (mode === 'abort') ac.abort();
      else release();
      expect(await Promise.all(inflight.map((p) => p.then((r) => r.status)))).toEqual([
        outcome,
        outcome,
        outcome,
      ]);
      // A committed send is a durable hold by design: the failure alone never
      // releases it, and the slots stay closed to new work.
      const during = db.audit('review-a');
      expect('openAttempts' in during && during.openAttempts).toBe(3);
      const heldCapacity = await capacity();
      expect(slot({ resource: 'openai-fast' }, heldCapacity)).toMatchObject({
        availability: 'unavailable',
        maxConcurrency: 3,
        freeSlots: 0,
      });
      const blocked = await service.handle('responses', token, payloads[3]!, undefined, signal);
      expect(blocked.status).toBe(409);
      // Verification settles the uncertain sends at zero; only then do the
      // holds release and the slots return to the pool.
      for (const row of db.history('review-a') as Array<{ action: string; detail: string }>) {
        if (row.action !== 'intent') continue;
        expect(db.settle(JSON.parse(row.detail).id, 0n, digest('verified'))).toBe(true);
      }
      await until(() => {
        const audit = db.audit('review-a');
        return 'openAttempts' in audit && audit.openAttempts === 0;
      });
      const after = await capacity();
      expect(slot({ resource: 'openai-fast' }, after)).toMatchObject({
        availability: 'available',
        maxConcurrency: 3,
        freeSlots: 3,
      });
      const next = await service.handle('responses', token, payloads[4]!, undefined, signal);
      expect(next.status).toBe(200);
      await next.arrayBuffer();
    } finally {
      cleanup();
    }
  });
}

test('a conservative pool without the opt-in reports a single effective slot', async () => {
  const dir = mkdtempSync(tmpdir() + '/sirius-concurrency-');
  const old = { ...process.env };
  const token = crypto.randomUUID();
  const upstream = crypto.randomUUID();
  const second = crypto.randomUUID();
  writeFileSync(
    dir + '/inventory.yaml',
    `apiVersion: llamactl/v1
kind: SiriusProviderList
providers: []
managedProviders:
  - schemaVersion: 1
    name: included-openai
    kind: openai
    apiKeyRef: $SIRIUS_INCLUDED_O
    poolId: review-a
    generation: 1
    mode: CONSERVATIVE_INCLUDED_ONLY
    maxActive: 3
    models:
      - upstreamModelId: gpt-6-luna
        publicModelIds: [conservative-fast]
        protocol: responses
        priceVersion: gpt-6-luna-global-standard-20261212
  - schemaVersion: 1
    name: included-anthropic
    kind: anthropic
    apiKeyRef: $SIRIUS_INCLUDED_A
    poolId: review-b
    generation: 1
    mode: STRICT_INCLUDED_ONLY
    models:
      - upstreamModelId: claude-haiku-5-5
        publicModelIds: [anthropic-fast]
        protocol: messages
        priceVersion: claude-haiku-5-5-global-standard-20261212
`,
  );
  writeFileSync(
    dir + '/policy',
    JSON.stringify({
      schemaVersion: 1,
      clients: [
        {
          name: 'scoped',
          classification: 'project-source',
          projects: ['proj'],
          tokenHash: digest(token),
          aliases: ['conservative-fast'],
          limitNanos: '9000000000',
          maxOutput: 1024,
          approvals: [],
        },
      ],
    }),
  );
  Object.assign(process.env, {
    LLAMACTL_PROVIDERS_FILE: dir + '/inventory.yaml',
    SIRIUS_INCLUDED_ENABLE: '1',
    SIRIUS_INCLUDED_POLICY: dir + '/policy',
    SIRIUS_INCLUDED_DB: dir + '/ledger',
    SIRIUS_INCLUDED_O: upstream,
    SIRIUS_INCLUDED_A: second,
  });
  const db = new Ledger(dir + '/ledger', true);
  const service = new IncludedService();
  try {
    const config = loadIncluded();
    const now = Date.now();
    expect(
      db.importGrant({
        credentialHash: digest(upstream),
        poolId: 'review-a',
        kind: 'openai',
        org: 'org',
        lot: 'december',
        generation: 1,
        revision: 1,
        issuedAt: now - 1000,
        observedAt: now,
        expiresAt: now + 86400000,
        evidenceUntil: now + 3600000,
        grantNanos: '80000000000',
        remainingNanos: '80000000000',
        limitNanos: '72000000000',
        marginNanos: '8010000000',
        externalNanos: '0',
        proof: 'b'.repeat(64),
        manifestHash: config.manifestHash,
        isolated: true,
        noPaidLiability: true,
        autoRecharge: false,
        noPurchasedFunds: true,
        exclusive: true,
        pricesConfirmed: true,
      }),
    ).toBe(true);
    expect(
      db.authorizeConservative('review-a', {
        revision: 1,
        manifestHash: config.manifestHash,
        proof: 'b'.repeat(64),
      }),
    ).toBe(true);
    const body = (await (
      await service.handle('capacity', token, undefined, undefined, new AbortController().signal)
    ).json()) as any;
    expect(body.resources.find((x: any) => x.resource === 'conservative-fast')).toMatchObject({
      availability: 'available',
      maxConcurrency: 1,
      freeSlots: 1,
    });
  } finally {
    db.close();
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env, old);
    rmSync(dir, { recursive: true, force: true });
  }
});