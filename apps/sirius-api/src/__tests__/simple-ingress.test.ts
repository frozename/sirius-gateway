import { test, expect, spyOn } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Ledger } from '@sirius/policy/credits/ledger';
import { bound, cost } from '@sirius/policy/credits/pricing';
import { createE2eApp } from './e2e-setup';
import { admin } from '../included/admin';
import { digest, loadIncluded } from '../included/config';
import { IncludedService } from '../included/service';
import { SimpleStore } from '../included/simple';

const simpleProvider = `  - schemaVersion: 1
    name: simple-openai
    kind: openai
    apiKeyRef: $SIRIUS_INCLUDED_O
    poolId: simple-a
    generation: 1
    mode: SIMPLE_CAP
    models:
      - upstreamModelId: gpt-6-luna
        publicModelIds: [openai-fast]
        protocol: responses
        priceVersion: gpt-6-luna-global-standard-20261212
`;

const inventory = `apiVersion: llamactl/v1
kind: SiriusProviderList
providers: []
managedProviders:
${simpleProvider}`;

const mixedInventory = `apiVersion: llamactl/v1
kind: SiriusProviderList
providers: []
managedProviders:
${simpleProvider}  - schemaVersion: 1
    name: included-anthropic
    kind: anthropic
    apiKeyRef: $SIRIUS_INCLUDED_A
    poolId: review-b
    generation: 1
    mode: CONSERVATIVE_INCLUDED_ONLY
    models:
      - upstreamModelId: claude-haiku-5-5
        publicModelIds: [anthropic-fast]
        protocol: messages
        priceVersion: claude-haiku-5-5-global-standard-20261212
`;

const usage = {
  input_tokens: 1000,
  output_tokens: 100,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
};

function requestBody(maxOutput = 1024, text = 'do the simple task') {
  return {
    model: 'openai-fast',
    project: 'approved-project',
    stream: true,
    store: false,
    max_output_tokens: maxOutput,
    input: [
      { role: 'system', content: 'client system text' },
      { role: 'user', content: [{ type: 'input_text', text }] },
    ],
  };
}

function scopedAnthropicBody() {
  return {
    model: 'anthropic-fast',
    project: 'approved-project',
    stream: true,
    max_tokens: 1024,
    system: [{ type: 'text', text: 'client system text' }],
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'do the conservative task' }],
      },
    ],
  };
}

function sse(events: unknown[]) {
  return new TextEncoder().encode(
    events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
  );
}

function successfulStream() {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          sse([
            {
              type: 'response.created',
              response: {
                id: 'r-simple',
                status: 'in_progress',
                model: 'gpt-6-luna',
              },
            },
            {
              type: 'response.completed',
              response: {
                id: 'r-simple',
                status: 'completed',
                model: 'gpt-6-luna',
                usage,
              },
            },
          ]),
        );
        controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function policy(maxOutput = 1024, conservative = false, limitNanos = '9000000000') {
  const simple = {
    name: 'simple-agent',
    classification: 'project-source',
    tokenHash: digest('simple-token'),
    projects: ['approved-project'],
    aliases: ['openai-fast'],
    limitNanos,
    maxOutput,
    approvals: [],
    allowFunctions: false,
    agentic: false,
  };
  const clients = [simple];
  if (conservative)
    clients.push({
      ...simple,
      name: 'conservative-agent',
      tokenHash: digest('conservative-token'),
      aliases: ['anthropic-fast'],
    });
  return { schemaVersion: 1, clients };
}

function restoreEnv(old: NodeJS.ProcessEnv) {
  for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
  Object.assign(process.env, old);
}

function fakeClock() {
  const real = Date.now;
  const at = { value: real() };
  Date.now = () => at.value;
  return {
    advance(ms: number) {
      at.value += ms;
    },
    restore() {
      Date.now = real;
    },
  };
}

async function scenario(
  options: { maxOutput?: number; mixed?: boolean; limitNanos?: string } = {},
) {
  const app = await createE2eApp();
  const dir = mkdtempSync(tmpdir() + '/sirius-simple-e2e-');
  const old = { ...process.env };
  writeFileSync(dir + '/inventory.yaml', options.mixed ? mixedInventory : inventory);
  writeFileSync(
    dir + '/policy',
    JSON.stringify(
      policy(options.maxOutput ?? 1024, options.mixed === true, options.limitNanos ?? '9000000000'),
    ),
  );
  Object.assign(process.env, {
    LLAMACTL_PROVIDERS_FILE: dir + '/inventory.yaml',
    SIRIUS_INCLUDED_ENABLE: '1',
    SIRIUS_INCLUDED_POLICY: dir + '/policy',
    SIRIUS_INCLUDED_DB: dir + (options.mixed ? '/ledger' : '/forbidden-ledger'),
    SIRIUS_INCLUDED_O: crypto.randomUUID(),
    SIRIUS_INCLUDED_A: crypto.randomUUID(),
    SIRIUS_INCLUDED_STATUS_TOKEN: crypto.randomUUID(),
    SIRIUS_SIMPLE_DB: dir + '/simple.db',
  });
  const service = app.get(IncludedService);
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  let responder: () => Response | Promise<Response> = () => successfulStream();
  Object.assign(service, {
    send: async (url: string, init: RequestInit) => {
      calls.push({
        url,
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
      });
      return responder();
    },
  });
  const server = app.getHttpAdapter().getInstance();
  const send = (route: string, payload: unknown, token = 'simple-token') =>
    server.inject({
      method: 'POST',
      url: '/included/v1/' + route,
      headers: { authorization: 'Bearer ' + token },
      payload,
    });
  const get = (route: 'status' | 'capacity', token: string) =>
    server.inject({
      method: 'GET',
      url: '/included/v1/' + route,
      headers: { authorization: 'Bearer ' + token },
    });
  const cleanup = async () => {
    restoreEnv(old);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    app,
    dir,
    service,
    calls,
    send,
    get,
    cleanup,
    respondWith(next: () => Response | Promise<Response>) {
      responder = next;
    },
  };
}

function simpleStatus(dir: string) {
  const db = new SimpleStore(dir + '/simple.db', { recover: false });
  try {
    return db.status('simple-a');
  } finally {
    db.close();
  }
}

test('a 400 upstream releases the reservation, stays serving and never opens the credit ledger', async () => {
  const state = await scenario();
  const spy = spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(admin(['simple', 'set-cap', 'simple-a', '1.00usd'])).toMatchObject({
      capNanos: '1000000000',
    });
    state.respondWith(() =>
      Response.json(
        {
          error: {
            type: 'invalid_request',
            code: 'sensitive_code',
            message: 'sensitive upstream message',
          },
        },
        { status: 400 },
      ),
    );
    const rejected = await state.send('responses', requestBody());
    expect(rejected.statusCode).toBe(502);
    expect(rejected.json().error.code).toBe('upstream_unconfirmed');
    expect(simpleStatus(state.dir).spentNanos).toBe('0');
    expect(simpleStatus(state.dir).events[0]).toMatchObject({
      action: 'release',
      detail: {
        reason: 'upstream_status',
        status: 400,
        errorType: 'invalid_request',
      },
    });

    state.respondWith(() => successfulStream());
    const settled = await state.send('responses', requestBody());
    expect(settled.statusCode).toBe(200);
    expect(settled.body).toContain('response.completed');
    expect(simpleStatus(state.dir).spentNanos).toBe(String(cost('gpt-6-luna', usage)));
    expect(existsSync(state.dir + '/forbidden-ledger')).toBe(false);
    const line = spy.mock.calls
      .map((call) => String(call[0]))
      .find((entry) => entry.startsWith('simple upstream status 400'));
    expect(line).toBeDefined();
    expect(line).toContain('invalid_request');
    expect(line).not.toContain('sensitive');
    expect(line).not.toContain('sensitive_code');
  } finally {
    spy.mockRestore();
    await state.cleanup();
  }
});

test('a cut stream charges the reservation once and the next call still works', async () => {
  const state = await scenario();
  try {
    const estimate = bound('gpt-6-luna', 1024);
    expect(admin(['simple', 'set-cap', 'simple-a', String(estimate * 2n) + 'nanos'])).toMatchObject(
      { capNanos: String(estimate * 2n) },
    );
    state.respondWith(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                sse([
                  {
                    type: 'response.created',
                    response: {
                      id: 'r-cut',
                      status: 'in_progress',
                      model: 'gpt-6-luna',
                    },
                  },
                ]),
              );
              controller.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    let cutError: unknown;
    try {
      await state.send('responses', requestBody());
    } catch (error) {
      cutError = error;
    }
    expect(cutError).toBeDefined();
    expect(simpleStatus(state.dir).spentNanos).toBe(String(estimate));
    expect(
      simpleStatus(state.dir).events.filter((event) => event.action === 'charge-estimate'),
    ).toHaveLength(1);

    state.respondWith(() => successfulStream());
    const next = await state.send('responses', requestBody());
    expect(next.statusCode).toBe(200);
    expect(simpleStatus(state.dir).spentNanos).toBe(String(estimate + cost('gpt-6-luna', usage)));
    expect(
      simpleStatus(state.dir).events.filter((event) => event.action === 'charge-estimate'),
    ).toHaveLength(1);
  } finally {
    await state.cleanup();
  }
});

test('cap and pause refuse before transport and resume restores service', async () => {
  const state = await scenario();
  try {
    const estimate = bound('gpt-6-luna', 1024);
    expect(admin(['simple', 'set-cap', 'simple-a', String(estimate - 1n) + 'nanos'])).toMatchObject(
      { capNanos: String(estimate - 1n) },
    );
    const capped = await state.send('responses', requestBody());
    expect(capped.statusCode).toBe(429);
    expect(capped.json().error.code).toBe('pool_cap_reached');
    expect(state.calls).toHaveLength(0);

    expect(admin(['simple', 'set-cap', 'simple-a', '1.00usd'])).toMatchObject({
      capNanos: '1000000000',
    });
    expect(admin(['simple', 'pause', 'simple-a'])).toMatchObject({
      paused: true,
    });
    const paused = await state.send('responses', requestBody());
    expect(paused.statusCode).toBe(503);
    expect(paused.json().error.code).toBe('pool_paused');
    expect(state.calls).toHaveLength(0);

    expect(admin(['simple', 'resume', 'simple-a'])).toMatchObject({
      paused: false,
    });
    const resumed = await state.send('responses', requestBody());
    expect(resumed.statusCode).toBe(200);
    expect(state.calls).toHaveLength(1);
  } finally {
    await state.cleanup();
  }
});

test('a tiny simple client limit still admits a request reserved up to the pool cap', async () => {
  const estimate = bound('gpt-6-luna', 1024);
  const state = await scenario({ limitNanos: '1' });
  try {
    expect(admin(['simple', 'set-cap', 'simple-a', String(estimate) + 'nanos'])).toMatchObject({
      capNanos: String(estimate),
    });
    const response = await state.send('responses', requestBody());
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('response.completed');
    expect(state.calls).toHaveLength(1);
  } finally {
    await state.cleanup();
  }
});

test('capacity age-recovers a stale simple reservation before reporting slots', async () => {
  const state = await scenario();
  const time = fakeClock();
  try {
    const estimate = bound('gpt-6-luna', 1024);
    expect(admin(['simple', 'set-cap', 'simple-a', String(estimate * 2n) + 'nanos'])).toMatchObject(
      { capNanos: String(estimate * 2n) },
    );
    let staleId = '';
    const setup = new SimpleStore(state.dir + '/simple.db', { recover: false });
    try {
      const admitted = setup.admit('simple-a', estimate);
      if (!admitted.accepted) throw Error('stale admission refused');
      staleId = admitted.reservation.id;
    } finally {
      setup.close();
    }

    const capacity = async () => {
      const response = await state.service.handle(
        'capacity',
        'simple-token',
        undefined,
        undefined,
        new AbortController().signal,
      );
      expect(response.status).toBe(200);
      return (await response.json()) as {
        resources: {
          resource: string;
          availability: string;
          maxConcurrency: number;
          freeSlots: number;
        }[];
      };
    };
    const slot = (report: Awaited<ReturnType<typeof capacity>>) =>
      report.resources.find((entry) => entry.resource === 'openai-fast');
    expect(slot(await capacity())).toMatchObject({
      availability: 'unavailable',
      maxConcurrency: 1,
      freeSlots: 0,
    });

    time.advance(150001);
    expect(slot(await capacity())).toMatchObject({
      availability: 'available',
      maxConcurrency: 1,
      freeSlots: 1,
    });
    const recovered = simpleStatus(state.dir);
    expect(recovered).toMatchObject({
      spentNanos: String(estimate),
      heldNanos: '0',
      openReservations: 0,
    });
    expect(
      recovered.events.filter(
        (event) =>
          event.action === 'crash-recovered' &&
          typeof event.detail === 'object' &&
          event.detail !== null &&
          'reservationId' in event.detail &&
          event.detail.reservationId === staleId,
      ),
    ).toHaveLength(1);
  } finally {
    time.restore();
    await state.cleanup();
  }
});

test('SIRIUS_SIMPLE_MAX_ACTIVE=2 reports a free slot beside one open turn and refuses a third', async () => {
  const state = await scenario();
  try {
    // cleanup restores the environment captured before this override.
    process.env.SIRIUS_SIMPLE_MAX_ACTIVE = '2';
    const estimate = bound('gpt-6-luna', 1024);
    // Room for three holds, so a refused third turn is the slot rule, not the cap.
    expect(admin(['simple', 'set-cap', 'simple-a', String(estimate * 3n) + 'nanos'])).toMatchObject(
      { capNanos: String(estimate * 3n) },
    );
    state.respondWith(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start() {
              // Never produces bytes, so each admitted turn keeps its reservation open.
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const open = () =>
      state.service.handle(
        'responses',
        'simple-token',
        requestBody(1024, 'concurrent turn ' + crypto.randomUUID()),
        undefined,
        new AbortController().signal,
      );
    const pool = async () => {
      const response = await state.get('status', process.env.SIRIUS_INCLUDED_STATUS_TOKEN!);
      expect(response.statusCode).toBe(200);
      const report = response.json() as { pools: Record<string, unknown>[] };
      return report.pools.find((entry) => entry.poolId === 'simple-a');
    };
    const slot = async () => {
      const response = await state.get('capacity', 'simple-token');
      expect(response.statusCode).toBe(200);
      const report = response.json() as { resources: Record<string, unknown>[] };
      return report.resources.find((entry) => entry.resource === 'openai-fast');
    };

    const first = await open();
    expect(first.status).toBe(200);
    expect(simpleStatus(state.dir)).toMatchObject({
      heldNanos: String(estimate),
      openReservations: 1,
    });
    expect(await pool()).toMatchObject({
      simple: true,
      available: true,
      heldNanos: String(estimate),
      availableModelIds: ['openai-fast'],
    });
    expect(await slot()).toMatchObject({
      availability: 'available',
      maxConcurrency: 2,
      freeSlots: 1,
    });

    const second = await open();
    expect(second.status).toBe(200);
    expect(simpleStatus(state.dir).openReservations).toBe(2);
    expect(await pool()).toMatchObject({
      available: false,
      heldNanos: String(estimate * 2n),
      availableModelIds: [],
    });
    expect(await slot()).toMatchObject({
      availability: 'unavailable',
      maxConcurrency: 2,
      freeSlots: 0,
    });

    const third = await state.send('responses', requestBody(1024, 'third concurrent turn'));
    expect(third.statusCode).toBe(409);
    expect(third.json().error.code).toBe('pool_busy');
    expect(state.calls).toHaveLength(2);

    await first.body!.cancel();
    expect(simpleStatus(state.dir)).toMatchObject({
      spentNanos: String(estimate),
      heldNanos: String(estimate),
      openReservations: 1,
    });
    expect(await slot()).toMatchObject({
      availability: 'available',
      maxConcurrency: 2,
      freeSlots: 1,
    });
    await second.body!.cancel();
    expect(simpleStatus(state.dir)).toMatchObject({
      spentNanos: String(estimate * 2n),
      heldNanos: '0',
      openReservations: 0,
    });
  } finally {
    await state.cleanup();
  }
});

test('raising maxOutput to 16384 applies on reload without a manifest or generation change', async () => {
  const state = await scenario();
  try {
    expect(admin(['simple', 'set-cap', 'simple-a', '2.00usd'])).toMatchObject({
      capNanos: '2000000000',
    });
    const before = loadIncluded();
    writeFileSync(
      state.dir + '/policy',
      JSON.stringify({
        schemaVersion: 1,
        clients: [
          {
            name: 'simple-agent',
            classification: 'project-source',
            tokenHash: digest('simple-token'),
            projects: ['approved-project'],
            aliases: ['openai-fast'],
            limitNanos: '9000000000',
            maxOutput: 16384,
            approvals: [],
            allowFunctions: false,
            agentic: false,
          },
        ],
      }),
    );
    const after = loadIncluded();
    expect(after.manifestHash).toBe(before.manifestHash);
    expect(after.providers[0]?.generation).toBe(before.providers[0]?.generation);
    const res = await state.send('responses', requestBody(16384));
    expect(res.statusCode).toBe(200);
    expect(state.calls[0]?.body.max_output_tokens).toBe(16384);
  } finally {
    await state.cleanup();
  }
});

test('an aborted accepted stream charges the estimate before freeing the only pool slot', async () => {
  const state = await scenario();
  try {
    const estimate = bound('gpt-6-luna', 1024);
    expect(admin(['simple', 'set-cap', 'simple-a', '1.00usd'])).toMatchObject({
      capNanos: '1000000000',
    });
    let hung = true;
    state.respondWith(() =>
      hung
        ? new Response(
            new ReadableStream<Uint8Array>({
              start() {
                // Deliberately never produces bytes; the caller-side abort is the cancellation path.
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          )
        : successfulStream(),
    );
    const abort = new AbortController();
    const first = await state.service.handle(
      'responses',
      'simple-token',
      requestBody(),
      undefined,
      abort.signal,
    );
    expect(first.status).toBe(200);
    const busy = await state.service.handle(
      'responses',
      'simple-token',
      requestBody(1024, 'concurrent probe'),
      undefined,
      new AbortController().signal,
    );
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as { error: { code: string } }).error.code).toBe('pool_busy');
    expect(state.calls).toHaveLength(1);
    abort.abort();
    hung = false;
    const released = await state.service.handle(
      'responses',
      'simple-token',
      requestBody(1024, 'after abort'),
      undefined,
      new AbortController().signal,
    );
    expect(released.status).toBe(200);
    await released.arrayBuffer();
    expect(state.calls).toHaveLength(2);
    expect(simpleStatus(state.dir).spentNanos).toBe(String(estimate + cost('gpt-6-luna', usage)));
  } finally {
    await state.cleanup();
  }
});

test('client cancel after accepted headers before the first chunk charges the estimate', async () => {
  const state = await scenario();
  try {
    const estimate = bound('gpt-6-luna', 1024);
    expect(admin(['simple', 'set-cap', 'simple-a', '1.00usd'])).toMatchObject({
      capNanos: '1000000000',
    });
    let hung = true;
    state.respondWith(() =>
      hung
        ? new Response(
            new ReadableStream<Uint8Array>({
              start() {},
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          )
        : successfulStream(),
    );
    const first = await state.service.handle(
      'responses',
      'simple-token',
      requestBody(),
      undefined,
      new AbortController().signal,
    );
    expect(first.status).toBe(200);
    await first.body!.cancel();
    expect(simpleStatus(state.dir).spentNanos).toBe(String(estimate));
    expect(
      simpleStatus(state.dir).events.filter((event) => event.action === 'charge-estimate'),
    ).toHaveLength(1);
    hung = false;
    const next = await state.service.handle(
      'responses',
      'simple-token',
      requestBody(1024, 'after cancellation'),
      undefined,
      new AbortController().signal,
    );
    expect(next.status).toBe(200);
    await next.arrayBuffer();
    expect(simpleStatus(state.dir).spentNanos).toBe(String(estimate + cost('gpt-6-luna', usage)));
  } finally {
    await state.cleanup();
  }
});

test('client disconnect after stream bytes charges once and releases the slot', async () => {
  const state = await scenario();
  try {
    const estimate = bound('gpt-6-luna', 1024);
    expect(admin(['simple', 'set-cap', 'simple-a', '1.00usd'])).toMatchObject({
      capNanos: '1000000000',
    });
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let hung = true;
    state.respondWith(() =>
      hung
        ? new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                controller = c;
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          )
        : successfulStream(),
    );
    const first = await state.service.handle(
      'responses',
      'simple-token',
      requestBody(),
      undefined,
      new AbortController().signal,
    );
    expect(first.status).toBe(200);
    controller.enqueue(
      sse([
        {
          type: 'response.created',
          response: {
            id: 'r-disconnect',
            status: 'in_progress',
            model: 'gpt-6-luna',
          },
        },
      ]),
    );
    const reader = first.body!.getReader();
    const frame = await reader.read();
    expect(new TextDecoder().decode(frame.value)).toContain('response.created');
    await reader.cancel();
    hung = false;
    const next = await state.service.handle(
      'responses',
      'simple-token',
      requestBody(1024, 'after disconnect'),
      undefined,
      new AbortController().signal,
    );
    expect(next.status).toBe(200);
    await next.arrayBuffer();
    expect(simpleStatus(state.dir).spentNanos).toBe(String(estimate + cost('gpt-6-luna', usage)));
    expect(
      simpleStatus(state.dir).events.filter((event) => event.action === 'charge-estimate'),
    ).toHaveLength(1);
  } finally {
    await state.cleanup();
  }
});

test('settlement writes retry through transient failures and then settle once', async () => {
  const state = await scenario();
  const original = SimpleStore.prototype.settleReservation;
  let calls = 0;
  SimpleStore.prototype.settleReservation = function (
    this: SimpleStore,
    ...args: Parameters<SimpleStore['settleReservation']>
  ) {
    calls += 1;
    if (calls < 3) throw Error('forced transient settlement failure');
    return original.apply(this, args);
  };
  try {
    expect(admin(['simple', 'set-cap', 'simple-a', '1.00usd'])).toMatchObject({
      capNanos: '1000000000',
    });
    state.respondWith(() => successfulStream());
    const response = await state.service.handle(
      'responses',
      'simple-token',
      requestBody(),
      undefined,
      new AbortController().signal,
    );
    expect(response.status).toBe(200);
    const body = await response.arrayBuffer();
    expect(Buffer.from(body).toString()).toContain('response.completed');
    expect(calls).toBe(3);
    expect(simpleStatus(state.dir)).toMatchObject({
      spentNanos: String(cost('gpt-6-luna', usage)),
      heldNanos: '0',
      openReservations: 0,
    });
  } finally {
    SimpleStore.prototype.settleReservation = original;
    await state.cleanup();
  }
});

test('a permanent settlement write failure recovers by age instead of wedging the pool', async () => {
  const state = await scenario();
  const original = SimpleStore.prototype.settleReservation;
  const errors = spyOn(console, 'error').mockImplementation(() => {});
  const time = fakeClock();
  SimpleStore.prototype.settleReservation = function () {
    throw Error('forced permanent settlement failure');
  };
  try {
    const estimate = bound('gpt-6-luna', 1024);
    expect(admin(['simple', 'set-cap', 'simple-a', '1.00usd'])).toMatchObject({
      capNanos: '1000000000',
    });
    state.respondWith(() => successfulStream());
    const response = await state.service.handle(
      'responses',
      'simple-token',
      requestBody(),
      undefined,
      new AbortController().signal,
    );
    expect(response.status).toBe(200);
    let streamError: unknown;
    try {
      await response.arrayBuffer();
    } catch (error) {
      streamError = error;
    }
    expect(streamError).toBeDefined();
    expect(simpleStatus(state.dir)).toMatchObject({
      spentNanos: '0',
      heldNanos: String(estimate),
      openReservations: 1,
    });
    const next = await state.service.handle(
      'responses',
      'simple-token',
      requestBody(1024, 'must stay busy'),
      undefined,
      new AbortController().signal,
    );
    expect(next.status).toBe(409);
    expect(((await next.json()) as { error: { code: string } }).error.code).toBe('pool_busy');
    expect(state.calls).toHaveLength(1);
    expect(
      errors.mock.calls.some((call) => String(call[0]).includes('simple pool write failed')),
    ).toBe(true);

    time.advance(150001);
    SimpleStore.prototype.settleReservation = original;
    const recovered = await state.service.handle(
      'responses',
      'simple-token',
      requestBody(1024, 'after age recovery'),
      undefined,
      new AbortController().signal,
    );
    expect(recovered.status).toBe(200);
    await recovered.arrayBuffer();
    expect(state.calls).toHaveLength(2);
    expect(simpleStatus(state.dir)).toMatchObject({
      spentNanos: String(estimate + cost('gpt-6-luna', usage)),
      heldNanos: '0',
      openReservations: 0,
    });
    expect(
      simpleStatus(state.dir).events.filter((event) => event.action === 'crash-recovered'),
    ).toHaveLength(1);
  } finally {
    SimpleStore.prototype.settleReservation = original;
    time.restore();
    errors.mockRestore();
    await state.cleanup();
  }
});

test('a transport failure charges the estimate as uncertain and frees the slot', async () => {
  const state = await scenario();
  try {
    const estimate = bound('gpt-6-luna', 1024);
    expect(admin(['simple', 'set-cap', 'simple-a', '1.00usd'])).toMatchObject({
      capNanos: '1000000000',
    });
    let fail = true;
    state.respondWith(() => {
      if (fail) throw new TypeError('sensitive socket detail');
      return successfulStream();
    });
    const failed = await state.service.handle(
      'responses',
      'simple-token',
      requestBody(),
      undefined,
      new AbortController().signal,
    );
    expect(failed.status).toBe(503);
    expect(simpleStatus(state.dir).spentNanos).toBe(String(estimate));
    expect(simpleStatus(state.dir).events[0]).toMatchObject({
      action: 'charge-estimate',
      detail: { reason: 'transport_uncertain' },
    });
    fail = false;
    const next = await state.service.handle(
      'responses',
      'simple-token',
      requestBody(1024, 'after transport failure'),
      undefined,
      new AbortController().signal,
    );
    expect(next.status).toBe(200);
    await next.arrayBuffer();
    expect(simpleStatus(state.dir).spentNanos).toBe(String(estimate + cost('gpt-6-luna', usage)));
  } finally {
    await state.cleanup();
  }
});

test('a ledger-backed conservative pool keeps its hold behavior beside a simple pool', async () => {
  const state = await scenario({ mixed: true });
  const db = new Ledger(state.dir + '/ledger', true);
  try {
    expect(admin(['simple', 'set-cap', 'simple-a', '1.00usd'])).toMatchObject({
      capNanos: '1000000000',
    });
    const config = loadIncluded();
    const now = Date.now();
    const provider = config.providers.find((p) => p.mode === 'CONSERVATIVE_INCLUDED_ONLY')!;
    expect(
      db.importGrant({
        credentialHash: digest(process.env[provider.apiKeyRef.slice(1)]!),
        poolId: provider.poolId,
        kind: provider.kind,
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
      db.authorizeConservative(provider.poolId, {
        revision: 1,
        manifestHash: config.manifestHash,
        proof: 'b'.repeat(64),
      }),
    ).toBe(true);
    state.respondWith(() =>
      Response.json({ error: { type: 'invalid_request', message: 'synthetic' } }, { status: 400 }),
    );
    const first = await state.send('messages', scopedAnthropicBody(), 'conservative-token');
    expect(first.statusCode).toBe(502);
    const audit = db.audit(provider.poolId);
    expect('openAttempts' in audit && audit.openAttempts).toBe(1);
    expect('heldNanos' in audit && BigInt(audit.heldNanos!) > 0n).toBe(true);
    const second = await state.send('messages', scopedAnthropicBody(), 'conservative-token');
    expect(second.statusCode).toBe(409);
    expect(simpleStatus(state.dir).spentNanos).toBe('0');
    expect(simpleStatus(state.dir).events.map((event) => event.action)).toEqual(['set-cap']);
  } finally {
    db.close();
    await state.cleanup();
  }
});
