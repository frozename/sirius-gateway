import { test, expect } from 'bun:test';
import { createE2eApp } from './e2e-setup';

test('included routes fail closed without config, independently of normal provider credentials', async () => {
  const app = await createE2eApp();
  try {
    const server = app.getHttpAdapter().getInstance();
    const res = await server.inject({
      method: 'POST',
      url: '/included/v1/responses',
      headers: { authorization: 'Bearer ' + crypto.randomUUID() },
      payload: { model: 'openai-fast', input: 'public fixture' },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('included_unavailable');
    expect((await server.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  } finally {
    await app.close();
  }
});
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Ledger } from '@sirius/policy/credits/ledger';
import { loadIncluded, digest } from '../included/config';
import { IncludedService } from '../included/service';

const SECRET_SCAN =
  /-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\bBearer\s+\S{12,}|(?:password|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s]{8,}/i;
const REDACTED_CREDENTIAL = '[REDACTED:credential]';

// audit() returns a union with an unregistered variant; the pools below are
// registered by construction, so narrow once here instead of at each site.
const auditOf = (db: Ledger, pool: string) => {
  const { state, openAttempts, heldNanos, spentNanos } = db.audit(pool);
  if (openAttempts === undefined || heldNanos === undefined || spentNanos === undefined)
    throw Error('unregistered pool ' + pool);
  return { state, openAttempts, heldNanos, spentNanos };
};

test('real Nest ingress binds an approved payload and holds uncertain charges across retries', async () => {
  const app = await createE2eApp();
  const dir = mkdtempSync(tmpdir() + '/sirius-');
  const old = { ...process.env };
  const token = crypto.randomUUID(),
    admin = crypto.randomUUID(),
    upstream = crypto.randomUUID();
  const o = {
    model: 'openai-fast',
    input: 'approved',
    max_output_tokens: 1024,
  };
  const a = {
    model: 'anthropic-fast',
    stream: true,
    max_tokens: 1024,
    messages: [{ role: 'user', content: 'approved' }],
  };
  const cancel = new AbortController();
  const interrupted = { ...a, system: 'cancel before headers' };
  const cancelToken = crypto.randomUUID();
  const unknown = { ...o, input: 'unknown delivery' };
  const denied = { ...o, tools: [{ type: 'web_search' }] };
  const path = dir + '/inventory.yaml';
  const vector = readFileSync(
    resolve(import.meta.dir, '../../../../docs/contracts/managed-inference/v1/disabled.yaml'),
    'utf8',
  );
  const db = new Ledger(dir + '/ledger', true);
  try {
    Object.assign(process.env, {
      LLAMACTL_PROVIDERS_FILE: path,
      SIRIUS_INCLUDED_ENABLE: '1',
      SIRIUS_INCLUDED_POLICY: dir + '/policy',
      SIRIUS_INCLUDED_DB: dir + '/ledger',
      SIRIUS_INCLUDED_O: upstream,
      SIRIUS_INCLUDED_A: crypto.randomUUID(),
      SIRIUS_INCLUDED_STATUS_TOKEN: admin,
    });
    writeFileSync(path, vector);
    writeFileSync(
      dir + '/policy',
      JSON.stringify({
        schemaVersion: 1,
        clients: [
          {
            name: 'cancel',
            classification: 'public',
            tokenHash: digest(cancelToken),
            aliases: [a.model],
            limitNanos: '9000000000',
            maxOutput: 1024,
            approvals: [
              {
                resource: a.model,
                digest: digest(JSON.stringify(interrupted)),
              },
            ],
          },
          {
            name: 'review',
            classification: 'public',
            tokenHash: digest(token),
            aliases: [o.model, a.model],
            limitNanos: '9000000000',
            maxOutput: 1024,
            approvals: [o, a, unknown, denied].map((v) => ({
              resource: v.model,
              digest: digest(JSON.stringify(v)),
            })),
          },
        ],
      }),
    );
    const server = app.getHttpAdapter().getInstance();
    const send = (route: string, payload?: unknown, auth = token) =>
      server.inject({
        method: payload ? 'POST' : 'GET',
        url: '/included/v1/' + route,
        headers: { authorization: 'Bearer ' + auth },
        payload,
      });
    const calls: string[] = [];
    Object.assign(app.get(IncludedService), {
      send: async (url: string, init: RequestInit) => {
        calls.push(url);
        const body = JSON.parse(String(init.body));
        if (body.input === 'unknown delivery') throw Error('disconnect');
        if (url.endsWith('responses')) {
          expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + upstream);
          expect(body.model).toBe('gpt-6-luna');
          expect(body.store).toBe(false);
          return Response.json({
            id: 'r',
            status: 'completed',
            model: body.model,
            usage: {
              input_tokens: 1000,
              output_tokens: 100,
              input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
            },
          });
        }
        if (body.system === 'cancel before headers') cancel.abort();
        const events = [
          {
            type: 'message_start',
            message: {
              id: 'a',
              model: body.model,
              usage: {
                input_tokens: 10,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                output_tokens: 1,
              },
            },
          },
          {
            type: 'content_block_delta',
            delta: { type: 'signature_delta', signature: 'opaque' },
          },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 20 },
          },
          { type: 'message_stop' },
        ];
        const bytes = new TextEncoder().encode(
          events.map((e) => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join(''),
        );
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(bytes.slice(0, 9));
              c.enqueue(bytes.slice(9));
              c.close();
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
    });
    expect((await send('responses', o)).statusCode).toBe(503);
    expect(loadIncluded().providers).toHaveLength(2);
    writeFileSync(path, vector.replaceAll('DISABLED', 'STRICT_INCLUDED_ONLY'));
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
          limitNanos: '9000000000',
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
    expect((await send('status')).statusCode).toBe(401);
    expect((await send('responses', o, admin)).statusCode).toBe(401);
    expect((await send('capacity')).body).not.toContain('Nanos');
    expect((await send('responses', { ...o, input: 'other' })).statusCode).toBe(403);
    expect((await send('responses', denied)).statusCode).toBe(422);
    expect((await send('messages', o)).statusCode).toBe(422);
    expect(calls.length).toBe(0);
    expect((await send('responses', o)).statusCode).toBe(200);
    expect((await send('responses', o)).statusCode).toBe(409);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/included/v1/responses',
          headers: {
            authorization: 'Bearer ' + token,
            'idempotency-key': 'another',
          },
          payload: o,
        })
      ).statusCode,
    ).toBe(409);
    expect(db.status('review-a').spentNanos).toBe('150000');
    const pending = (await send('capacity')).json().resources;
    expect(pending.find((r: any) => r.resource === o.model).freeSlots).toBe(0);
    expect(pending.find((r: any) => r.resource === a.model).freeSlots).toBe(1);
    expect((await send('messages', a)).body).toContain('signature_delta');
    expect(db.status('review-b').spentNanos).toBe('11000');
    expect(
      (await send('capacity')).json().resources.find((r: any) => r.resource === a.model).freeSlots,
    ).toBe(0);
    const interruptedResult = await app
      .get(IncludedService)
      .handle('messages', cancelToken, interrupted, undefined, cancel.signal);
    expect(interruptedResult.status).toBe(503);
    expect(db.status('review-b').heldNanos).toBe('627560000');
    expect((await send('responses', unknown)).statusCode).toBe(503);
    expect(db.status('review-a').heldNanos).toBe('263268000');
    expect((await send('responses', unknown)).statusCode).toBe(409);
    expect((await send('status', undefined, admin)).json().pools[0].heldNanos).toBe('263268000');
    expect(calls).toEqual([
      'https://api.openai.com/v1/responses',
      'https://api.anthropic.com/v1/messages',
      'https://api.anthropic.com/v1/messages',
      'https://api.openai.com/v1/responses',
    ]);
  } finally {
    db.close();
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env, old);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import { bound, cost } from '@sirius/policy/credits/pricing';
import { fake } from '../../../../docs/contracts/managed-inference/v1/offline/events';

test('project-source agentic seats settle a streamed tool loop; plain seats stay single-turn', async () => {
  const app = await createE2eApp();
  const dir = mkdtempSync(tmpdir() + '/sirius-');
  const old = { ...process.env };
  const agentA = crypto.randomUUID(),
    agentO = crypto.randomUUID(),
    plain = crypto.randomUUID(),
    admin = crypto.randomUUID(),
    upstream = crypto.randomUUID();
  const path = dir + '/inventory.yaml';
  const vector = readFileSync(
    resolve(import.meta.dir, '../../../../docs/contracts/managed-inference/v1/disabled.yaml'),
    'utf8',
  );
  const fixture = (name: string) =>
    Bun.file(
      resolve(
        import.meta.dir,
        '../../../../docs/contracts/managed-inference/v1/offline/fixtures/' + name,
      ),
    ).json();
  const [m1, m2, m3, o1, o2, o3] = await Promise.all([
    fixture('agentic-messages-turn1.json'),
    fixture('agentic-messages-turn2.json'),
    fixture('agentic-messages-turn3.json'),
    fixture('agentic-responses-turn1.json'),
    fixture('agentic-responses-turn2.json'),
    fixture('agentic-responses-turn3.json'),
  ]);
  const db = new Ledger(dir + '/ledger', true);
  const policy = (clients: unknown[]) =>
    writeFileSync(dir + '/policy', JSON.stringify({ schemaVersion: 1, clients }));
  const client = (name: string, token: string, alias: string, extra = {}) => ({
    name,
    classification: 'project-source',
    tokenHash: digest(token),
    projects: ['approved-project'],
    aliases: [alias],
    limitNanos: '9000000000',
    maxOutput: 4096,
    approvals: [],
    ...extra,
  });
  try {
    Object.assign(process.env, {
      LLAMACTL_PROVIDERS_FILE: path,
      SIRIUS_INCLUDED_ENABLE: '1',
      SIRIUS_INCLUDED_POLICY: dir + '/policy',
      SIRIUS_INCLUDED_DB: dir + '/ledger',
      SIRIUS_INCLUDED_O: upstream,
      SIRIUS_INCLUDED_A: crypto.randomUUID(),
      SIRIUS_INCLUDED_STATUS_TOKEN: admin,
    });
    writeFileSync(path, vector.replaceAll('DISABLED', 'CONSERVATIVE_INCLUDED_ONLY'));
    policy([
      client('agent-a', agentA, 'anthropic-fast', {
        agentic: true,
        allowFunctions: true,
      }),
      client('agent-o', agentO, 'openai-fast', {
        agentic: true,
        allowFunctions: true,
      }),
      client('plain', plain, 'anthropic-fast'),
    ]);
    const server = app.getHttpAdapter().getInstance();
    const send = (route: string, payload?: unknown, auth?: string) =>
      server.inject({
        method: payload ? 'POST' : 'GET',
        url: '/included/v1/' + route,
        headers: { authorization: 'Bearer ' + (auth ?? agentA) },
        payload,
      });
    Object.assign(app.get(IncludedService), {
      send: async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        expect(body.model).toMatch(/^(gpt-6-luna|claude-haiku-5-5)$/);
        expect(JSON.stringify(body)).not.toContain('approved-project');
        if (url.endsWith('messages'))
          expect(new Headers(init.headers).get('x-api-key')).toBe(process.env.SIRIUS_INCLUDED_A!);
        else expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + upstream);
        return fake(body);
      },
    });
    const config = loadIncluded();
    const now = Date.now();
    for (const p of config.providers) {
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
        db.authorizeConservative(p.poolId, {
          revision: 1,
          manifestHash: config.manifestHash,
          proof: 'b'.repeat(64),
        }),
      ).toBe(true);
    }
    expect((await send('responses', o1, plain)).statusCode).toBe(403);
    expect((await send('messages', m1, plain)).statusCode).toBe(403);
    for (const [route, body, marker, token] of [
      ['messages', m1, 'tool_use', agentA],
      ['messages', m2, 'end_turn', agentA],
      ['messages', m3, 'end_turn', agentA],
      ['responses', o1, 'function_call', agentO],
      ['responses', o2, 'response.completed', agentO],
      ['responses', o3, 'response.completed', agentO],
    ] as const) {
      const res = await send(route, body, token);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain(marker);
    }
    expect((await send('messages', m1)).statusCode).toBe(409);
    expect((await send('responses', o1, agentO)).statusCode).toBe(409);
    const claudeUsage = {
      input_tokens: 100,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 20,
    };
    const gptUsage = {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens: 20,
    };
    expect(db.status('review-b').spentNanos).toBe(
      String(3n * cost('claude-haiku-5-5', claudeUsage)),
    );
    expect(db.status('review-a').spentNanos).toBe(String(3n * cost('gpt-6-luna', gptUsage)));
    expect(db.status('review-b').heldNanos).toBe('0');
    expect(db.status('review-a').heldNanos).toBe('0');

    const svc = app.get(IncludedService);
    const enc = new TextEncoder();
    const sse = (events: unknown[]) =>
      enc.encode(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''));
    for (const route of ['messages', 'responses'] as const) {
      const o = route === 'responses';
      const again = structuredClone(o ? o1 : m1);
      if (o) again.input[1].content[0].text += ' again';
      else again.messages[0].content[0].text += ' again';
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      Object.assign(svc, {
        send: () =>
          Promise.resolve(
            new Response(
              new ReadableStream({
                start(c) {
                  ctrl = c;
                },
              }),
              { headers: { 'content-type': 'text/event-stream' } },
            ),
          ),
      });
      const pool = o ? 'review-a' : 'review-b';
      const before = auditOf(db, pool);
      const res = await svc.handle(
        route,
        o ? agentO : agentA,
        again,
        undefined,
        new AbortController().signal,
      );
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const id = o ? 'o' : 'm';
      ctrl.enqueue(
        sse(
          o
            ? [
                {
                  type: 'response.created',
                  response: {
                    id: 'r_' + id,
                    status: 'in_progress',
                    model: 'gpt-6-luna',
                  },
                },
                {
                  type: 'response.output_item.added',
                  output_index: 0,
                  item: {
                    type: 'function_call',
                    id: 'fc_' + id,
                    call_id: 'call_' + id,
                    name: 'read',
                    arguments: '{"path":"fixture.txt"}',
                  },
                },
              ]
            : [
                {
                  type: 'message_start',
                  message: {
                    id: 'a_' + id,
                    model: 'claude-haiku-5-5',
                    usage: { ...claudeUsage, output_tokens: 1 },
                  },
                },
                {
                  type: 'content_block_start',
                  index: 0,
                  content_block: {
                    type: 'tool_use',
                    id: 'toolu_' + id,
                    name: 'read',
                    input: {},
                  },
                },
              ],
        ),
      );
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain(o ? 'function_call' : 'tool_use');
      // Contract: tool-call frames stream before settlement, exactly as text
      // frames do. The client already holds the frame while the ledger still
      // shows the attempt open at the worst-case cap: settlement has not run.
      const inflight = auditOf(db, pool);
      expect(inflight.openAttempts).toBe(1);
      expect(inflight.heldNanos).toBe(String(bound(o ? 'gpt-6-luna' : 'claude-haiku-5-5', 4096)));
      ctrl.enqueue(
        sse(
          o
            ? [
                {
                  type: 'response.completed',
                  response: {
                    id: 'r_' + id,
                    model: 'gpt-6-luna',
                    status: 'completed',
                    usage: gptUsage,
                  },
                },
              ]
            : [
                {
                  type: 'message_delta',
                  delta: { stop_reason: 'tool_use' },
                  usage: { output_tokens: 20 },
                },
                { type: 'message_stop' },
              ],
        ),
      );
      const pendingRead = reader.read();
      const pending = await Promise.race([
        pendingRead.then((v) => v.value),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 200)),
      ]);
      expect(pending).toBeNull();
      ctrl.close();
      const flushed = new TextDecoder().decode((await pendingRead).value);
      expect(flushed).toContain(o ? 'response.completed' : 'message_stop');
      // The withheld terminal chunk was released only after settlement was
      // recorded: the hold converted to spend.
      const settled = auditOf(db, pool);
      expect(settled.openAttempts).toBe(0);
      expect(settled.heldNanos).toBe('0');
      expect(settled.spentNanos).toBe(
        String(
          BigInt(before.spentNanos) +
            cost(o ? 'gpt-6-luna' : 'claude-haiku-5-5', o ? gptUsage : claudeUsage),
        ),
      );
      const capacity = (await send('capacity', undefined, o ? agentO : agentA)).json().resources;
      expect(capacity).toHaveLength(1);
      expect(capacity[0].freeSlots).toBe(1);
    }
    expect(db.status('review-a').heldNanos).toBe('0');
    expect(db.status('review-b').heldNanos).toBe('0');

    policy([
      client('agent-a', agentA, 'anthropic-fast', {
        agentic: false,
        allowFunctions: true,
      }),
    ]);
    expect(() => loadIncluded()).toThrow();
    expect((await send('messages', m1)).statusCode).toBe(503);
    policy([
      client('agent-a', agentA, 'anthropic-fast', {
        agentic: true,
        allowFunctions: false,
      }),
    ]);
    expect(() => loadIncluded()).toThrow();
    expect((await send('messages', m1)).statusCode).toBe(503);
    policy([
      {
        name: 'pub-agent',
        classification: 'public',
        tokenHash: digest(agentA),
        aliases: ['anthropic-fast'],
        limitNanos: '9000000000',
        maxOutput: 4096,
        approvals: [{ resource: 'anthropic-fast', digest: digest('pub') }],
        agentic: true,
        allowFunctions: true,
      },
    ]);
    expect(() => loadIncluded()).toThrow();
    expect((await send('messages', m1)).statusCode).toBe(503);
  } finally {
    db.close();
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env, old);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agentic secret-shaped tool results are redacted before upstream transport', async () => {
  const app = await createE2eApp();
  const dir = mkdtempSync(tmpdir() + '/sirius-');
  const old = { ...process.env };
  const agentA = crypto.randomUUID(),
    agentO = crypto.randomUUID(),
    plain = crypto.randomUUID();
  const path = dir + '/inventory.yaml';
  const vector = readFileSync(
    resolve(import.meta.dir, '../../../../docs/contracts/managed-inference/v1/disabled.yaml'),
    'utf8',
  );
  const fixture = (name: string) =>
    Bun.file(
      resolve(
        import.meta.dir,
        '../../../../docs/contracts/managed-inference/v1/offline/fixtures/' + name,
      ),
    ).json();
  const [m2, o2] = await Promise.all([
    fixture('agentic-messages-turn2.json'),
    fixture('agentic-responses-turn2.json'),
  ]);
  const db = new Ledger(dir + '/ledger', true);
  try {
    Object.assign(process.env, {
      LLAMACTL_PROVIDERS_FILE: path,
      SIRIUS_INCLUDED_ENABLE: '1',
      SIRIUS_INCLUDED_POLICY: dir + '/policy',
      SIRIUS_INCLUDED_DB: dir + '/ledger',
      SIRIUS_INCLUDED_O: crypto.randomUUID(),
      SIRIUS_INCLUDED_A: crypto.randomUUID(),
      SIRIUS_INCLUDED_STATUS_TOKEN: crypto.randomUUID(),
    });
    writeFileSync(path, vector.replaceAll('DISABLED', 'CONSERVATIVE_INCLUDED_ONLY'));
    writeFileSync(
      dir + '/policy',
      JSON.stringify({
        schemaVersion: 1,
        clients: [
          {
            name: 'agent-a',
            classification: 'project-source',
            tokenHash: digest(agentA),
            projects: ['approved-project'],
            aliases: ['anthropic-fast'],
            limitNanos: '9000000000',
            maxOutput: 4096,
            approvals: [],
            agentic: true,
            allowFunctions: true,
          },
          {
            name: 'agent-o',
            classification: 'project-source',
            tokenHash: digest(agentO),
            projects: ['approved-project'],
            aliases: ['openai-fast'],
            limitNanos: '9000000000',
            maxOutput: 4096,
            approvals: [],
            agentic: true,
            allowFunctions: true,
          },
          {
            name: 'plain',
            classification: 'project-source',
            tokenHash: digest(plain),
            projects: ['approved-project'],
            aliases: ['anthropic-fast'],
            limitNanos: '9000000000',
            maxOutput: 4096,
            approvals: [],
          },
        ],
      }),
    );
    const server = app.getHttpAdapter().getInstance();
    const send = (route: string, payload: unknown, auth: string) =>
      server.inject({
        method: 'POST',
        url: '/included/v1/' + route,
        headers: { authorization: 'Bearer ' + auth },
        payload,
      });
    const calls: unknown[] = [];
    Object.assign(app.get(IncludedService), {
      send: async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        calls.push(body);
        return fake(body);
      },
    });
    const config = loadIncluded();
    const now = Date.now();
    for (const p of config.providers) {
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
        db.authorizeConservative(p.poolId, {
          revision: 1,
          manifestHash: config.manifestHash,
          proof: 'b'.repeat(64),
        }),
      ).toBe(true);
    }
    const leakyMessages = structuredClone(m2);
    leakyMessages.messages.at(-1).content[0].content = 'api_key = "ak123456789"';
    const leakyResponses = structuredClone(o2);
    leakyResponses.input.at(-1).output = 'api_key = "ak123456789"';
    for (const [route, body, auth] of [
      ['messages', leakyMessages, agentA],
      ['responses', leakyResponses, agentO],
    ] as const) {
      const res = await send(route, body, auth);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('APPROVED');
    }
    expect(calls).toHaveLength(2);
    for (const wire of calls) {
      const bytes = JSON.stringify(wire);
      expect(bytes).toContain(REDACTED_CREDENTIAL);
      expect(SECRET_SCAN.test(bytes)).toBe(false);
    }
    for (const pool of ['review-a', 'review-b']) {
      const audit = auditOf(db, pool);
      expect(audit.openAttempts).toBe(0);
      expect(audit.heldNanos).toBe('0');
    }
    const plainSecret = {
      project: 'approved-project',
      model: 'anthropic-fast',
      stream: true,
      max_tokens: 4096,
      system: [{ type: 'text', text: 'ambient' }],
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Read fixture\napi_key = "ak123456789"' }],
        },
      ],
    };
    const refused = await send('messages', plainSecret, plain);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe('unapproved_input');
    expect(calls).toHaveLength(2);
  } finally {
    db.close();
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env, old);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agentic admission refuses upstream-400 shapes before any reservation', async () => {
  const app = await createE2eApp();
  const dir = mkdtempSync(tmpdir() + '/sirius-');
  const old = { ...process.env };
  const agentA = crypto.randomUUID(),
    agentO = crypto.randomUUID();
  const path = dir + '/inventory.yaml';
  const vector = readFileSync(
    resolve(import.meta.dir, '../../../../docs/contracts/managed-inference/v1/disabled.yaml'),
    'utf8',
  );
  const fixture = (name: string) =>
    Bun.file(
      resolve(
        import.meta.dir,
        '../../../../docs/contracts/managed-inference/v1/offline/fixtures/' + name,
      ),
    ).json();
  const [m1, m2, o1, o2] = await Promise.all([
    fixture('agentic-messages-turn1.json'),
    fixture('agentic-messages-turn2.json'),
    fixture('agentic-responses-turn1.json'),
    fixture('agentic-responses-turn2.json'),
  ]);
  const db = new Ledger(dir + '/ledger', true);
  try {
    Object.assign(process.env, {
      LLAMACTL_PROVIDERS_FILE: path,
      SIRIUS_INCLUDED_ENABLE: '1',
      SIRIUS_INCLUDED_POLICY: dir + '/policy',
      SIRIUS_INCLUDED_DB: dir + '/ledger',
      SIRIUS_INCLUDED_O: crypto.randomUUID(),
      SIRIUS_INCLUDED_A: crypto.randomUUID(),
      SIRIUS_INCLUDED_STATUS_TOKEN: crypto.randomUUID(),
    });
    writeFileSync(path, vector.replaceAll('DISABLED', 'CONSERVATIVE_INCLUDED_ONLY'));
    writeFileSync(
      dir + '/policy',
      JSON.stringify({
        schemaVersion: 1,
        clients: [
          {
            name: 'agent-a',
            classification: 'project-source',
            tokenHash: digest(agentA),
            projects: ['approved-project'],
            aliases: ['anthropic-fast'],
            limitNanos: '9000000000',
            maxOutput: 4096,
            approvals: [],
            agentic: true,
            allowFunctions: true,
          },
          {
            name: 'agent-o',
            classification: 'project-source',
            tokenHash: digest(agentO),
            projects: ['approved-project'],
            aliases: ['openai-fast'],
            limitNanos: '9000000000',
            maxOutput: 4096,
            approvals: [],
            agentic: true,
            allowFunctions: true,
          },
        ],
      }),
    );
    const server = app.getHttpAdapter().getInstance();
    const send = (route: string, payload: unknown, auth: string) =>
      server.inject({
        method: 'POST',
        url: '/included/v1/' + route,
        headers: { authorization: 'Bearer ' + auth },
        payload,
      });
    const calls: string[] = [];
    Object.assign(app.get(IncludedService), {
      send: async (url: string, init: RequestInit) => {
        calls.push(url);
        return fake(JSON.parse(String(init.body)));
      },
    });
    const config = loadIncluded();
    const now = Date.now();
    for (const p of config.providers) {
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
        db.authorizeConservative(p.poolId, {
          revision: 1,
          manifestHash: config.manifestHash,
          proof: 'b'.repeat(64),
        }),
      ).toBe(true);
    }
    // Every body below is otherwise schema-valid; only the new admission
    // checks refuse it. All are refused before the ledger sees them.
    const breakpoints = structuredClone(m1);
    breakpoints.tools[0].cache_control = { type: 'ephemeral' };
    breakpoints.tools[1].cache_control = { type: 'ephemeral' };
    const noToolsLoop = structuredClone(m2);
    delete noToolsLoop.tools;
    const noToolsChoice = structuredClone(m1);
    delete noToolsChoice.tools;
    noToolsChoice.tool_choice = { type: 'auto' };
    const undeclaredCall = structuredClone(m2);
    undeclaredCall.messages[1].content[0].name = 'undeclared';
    const blankText = structuredClone(m1);
    blankText.messages[0].content[0].text = ' ';
    const badSchema = structuredClone(m1);
    badSchema.tools[0].input_schema = {
      type: 'object',
      properties: { path: 'string' },
    };
    const oNoToolsLoop = structuredClone(o2);
    delete oNoToolsLoop.tools;
    const oNoToolsChoice = structuredClone(o1);
    delete oNoToolsChoice.tools;
    oNoToolsChoice.tool_choice = 'auto';
    const oUndeclared = structuredClone(o2);
    oUndeclared.input.find((i: { type?: string }) => i.type === 'function_call').name =
      'undeclared';
    const oNoParams = structuredClone(o1);
    delete oNoParams.tools[0].parameters;
    const oBadSchema = structuredClone(o1);
    oBadSchema.tools[0].parameters = { type: 'object', required: 'path' };
    const credential = 'sk-' + 'a'.repeat(20);
    const credentialToolA = structuredClone(m1);
    credentialToolA.tools[0].name = credential;
    const credentialToolO = structuredClone(o1);
    credentialToolO.tools[0].name = credential;
    const invalidCredentialToolA = structuredClone(m1);
    invalidCredentialToolA.tools[0].name = 'Bearer ' + 'x'.repeat(24);
    const withThinking = (block: Record<string, string>) => {
      const body = structuredClone(m2);
      body.messages[1].content.unshift(block);
      return body;
    };
    const credentialSignature = withThinking({
      type: 'thinking',
      thinking: '',
      signature: credential,
    });
    const credentialOpaque = withThinking({ type: 'redacted_thinking', data: credential });
    const credentialThinkingText = withThinking({
      type: 'thinking',
      thinking: 'plan ' + 'Bearer ' + 'x'.repeat(24),
      signature: 'valid-replay',
    });
    const begin = '-----BEGIN ' + 'TEST PRIVATE KEY' + '-----';
    const missingArmor = structuredClone(m1);
    missingArmor.messages[0].content[0].text += '\n' + begin + '\ncGF5bG9hZA';
    for (const [route, body, auth, status, code] of [
      ['messages', breakpoints, agentA, 422, 'unsupported_request'],
      ['messages', noToolsLoop, agentA, 422, 'unsupported_request'],
      ['messages', noToolsChoice, agentA, 422, 'unsupported_request'],
      ['messages', undeclaredCall, agentA, 422, 'unsupported_request'],
      ['messages', blankText, agentA, 422, 'unsupported_request'],
      ['messages', badSchema, agentA, 422, 'unsupported_request'],
      ['responses', oNoToolsLoop, agentO, 422, 'unsupported_request'],
      ['responses', oNoToolsChoice, agentO, 422, 'unsupported_request'],
      ['responses', oUndeclared, agentO, 422, 'unsupported_request'],
      ['responses', oNoParams, agentO, 422, 'unsupported_request'],
      ['responses', oBadSchema, agentO, 422, 'unsupported_request'],
      ['messages', credentialToolA, agentA, 403, 'unapproved_input'],
      ['responses', credentialToolO, agentO, 403, 'unapproved_input'],
      ['messages', invalidCredentialToolA, agentA, 403, 'unapproved_input'],
      ['messages', credentialSignature, agentA, 403, 'unapproved_input'],
      ['messages', credentialOpaque, agentA, 403, 'unapproved_input'],
      ['messages', credentialThinkingText, agentA, 403, 'unapproved_input'],
      ['messages', missingArmor, agentA, 403, 'unapproved_input'],
    ] as const) {
      const res = await send(route, body, auth);
      expect(res.statusCode).toBe(status);
      expect(res.json().error.code).toBe(code);
    }
    expect(calls).toHaveLength(0);
    for (const pool of ['review-a', 'review-b']) {
      const audit = auditOf(db, pool);
      expect(audit.openAttempts).toBe(0);
      expect(audit.heldNanos).toBe('0');
      expect(audit.spentNanos).toBe('0');
    }
    // The untampered fixtures still pass admission end to end.
    expect((await send('messages', m2, agentA)).statusCode).toBe(200);
    expect((await send('responses', o2, agentO)).statusCode).toBe(200);
    expect(calls).toHaveLength(2);
  } finally {
    db.close();
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env, old);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pi session UUID does not change approval or leave the gateway', async () => {
  const { approvedBody } = await import('../included/config');
  const input = { model: 'openai-fast', input: 'yes' };
  expect(approvedBody({ ...input, prompt_cache_key: crypto.randomUUID() })).toEqual(input);
  expect(() => approvedBody({ ...input, prompt_cache_key: 'unknown' })).toThrow();
  expect(approvedBody({ ...input, input: 'no' })).not.toEqual(input);
});

test('a delta cannot replace input or cache usage with smaller counters', async () => {
  const { Observation } = await import('../included/native');
  for (const field of ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
    const meter = new Observation('claude-haiku-5-5', 1024);
    const events = [
      {
        type: 'message_start',
        message: {
          id: 'demo',
          model: 'claude-haiku-5-5',
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 10,
            cache_read_input_tokens: 10,
            output_tokens: 0,
          },
        },
      },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { [field]: 0, output_tokens: 1 },
      },
    ];
    expect(() =>
      meter.feed(
        new TextEncoder().encode(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('')),
      ),
    ).toThrow();
  }
});

test('agentic seats complete Pi edit loops that replay reasoning or thinking', async () => {
  const app = await createE2eApp();
  const dir = mkdtempSync(tmpdir() + '/sirius-');
  const old = { ...process.env };
  const agentA = crypto.randomUUID(),
    agentO = crypto.randomUUID();
  const path = dir + '/inventory.yaml';
  const vector = readFileSync(
    resolve(import.meta.dir, '../../../../docs/contracts/managed-inference/v1/disabled.yaml'),
    'utf8',
  );
  const fixture = (name: string) =>
    Bun.file(
      resolve(
        import.meta.dir,
        '../../../../docs/contracts/managed-inference/v1/offline/fixtures/' + name,
      ),
    ).json();
  const turns = (route: string) =>
    Promise.all([1, 2, 3, 4].map((n) => fixture(`agentic-${route}-edit-turn${n}.json`)));
  const [m, o] = await Promise.all([turns('messages'), turns('responses')]);
  const db = new Ledger(dir + '/ledger', true);
  const client = (name: string, token: string, alias: string) => ({
    name,
    classification: 'project-source',
    tokenHash: digest(token),
    projects: ['approved-project'],
    aliases: [alias],
    limitNanos: '9000000000',
    maxOutput: 4096,
    approvals: [],
    agentic: true,
    allowFunctions: true,
  });
  try {
    Object.assign(process.env, {
      LLAMACTL_PROVIDERS_FILE: path,
      SIRIUS_INCLUDED_ENABLE: '1',
      SIRIUS_INCLUDED_POLICY: dir + '/policy',
      SIRIUS_INCLUDED_DB: dir + '/ledger',
      SIRIUS_INCLUDED_O: crypto.randomUUID(),
      SIRIUS_INCLUDED_A: crypto.randomUUID(),
      SIRIUS_INCLUDED_STATUS_TOKEN: crypto.randomUUID(),
    });
    writeFileSync(path, vector.replaceAll('DISABLED', 'CONSERVATIVE_INCLUDED_ONLY'));
    writeFileSync(
      dir + '/policy',
      JSON.stringify({
        schemaVersion: 1,
        clients: [
          client('agent-a', agentA, 'anthropic-fast'),
          client('agent-o', agentO, 'openai-fast'),
        ],
      }),
    );
    const server = app.getHttpAdapter().getInstance();
    const send = (route: string, payload: unknown, auth: string) =>
      server.inject({
        method: 'POST',
        url: '/included/v1/' + route,
        headers: { authorization: 'Bearer ' + auth },
        payload,
      });
    const forwarded: string[] = [];
    Object.assign(app.get(IncludedService), {
      send: async (_url: string, init: RequestInit) => {
        forwarded.push(String(init.body));
        return fake(JSON.parse(String(init.body)));
      },
    });
    const config = loadIncluded();
    const now = Date.now();
    for (const p of config.providers) {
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
        db.authorizeConservative(p.poolId, {
          revision: 1,
          manifestHash: config.manifestHash,
          proof: 'b'.repeat(64),
        }),
      ).toBe(true);
    }
    // A secret-shaped tool result is redacted and settles. Shape violations
    // still refuse before transport: a reasoning item outside the replayed
    // shape and an unknown item both stay 422.
    const secret = structuredClone(o[3]);
    secret.input.at(-1).output = 'Successfully replaced\nBearer ' + 'x'.repeat(24);
    const redacted = await send('responses', secret, agentO);
    expect(redacted.statusCode).toBe(200);
    expect(redacted.body).toContain('APPROVED');
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toContain(REDACTED_CREDENTIAL);
    expect(SECRET_SCAN.test(forwarded[0]!)).toBe(false);
    forwarded.length = 0;
    const tampered = structuredClone(o[3]);
    tampered.input.find((i: { type?: string }) => i.type === 'reasoning').note = 'unknown';
    const unknownItem = structuredClone(o[3]);
    unknownItem.input.splice(2, 0, {
      type: 'item_reference',
      id: 'rs_' + 'c'.repeat(50),
    });
    for (const body of [tampered, unknownItem]) {
      const res = await send('responses', body, agentO);
      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('unsupported_request');
    }
    expect(forwarded).toHaveLength(0);
    for (const [route, bodies, token] of [
      ['messages', m, agentA],
      ['responses', o, agentO],
    ] as const) {
      for (const [i, body] of bodies.entries()) {
        const res = await send(route, body, token);
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain(
          i === 0 ? (route === 'messages' ? 'tool_use' : 'function_call') : 'APPROVED',
        );
      }
    }
    expect(forwarded).toHaveLength(8);
    // The messages turn that replayed thinking reached the upstream with the
    // signed block byte-identical in position, both edit calls and results
    // intact, and no thinking field forced onto the request.
    const messagesReplay = JSON.parse(forwarded[m.length - 1]!);
    expect(messagesReplay.thinking).toBeUndefined();
    const replayedThinking = m[3].messages[5].content[0];
    expect(JSON.stringify(messagesReplay.messages[5].content[0])).toBe(
      JSON.stringify(replayedThinking),
    );
    expect(messagesReplay.messages[5].content.map((b: { type?: string }) => b.type)).toEqual([
      'thinking',
      'tool_use',
      'tool_use',
    ]);
    // The responses turn that replayed reasoning reached the upstream with
    // its calls and outputs intact and the opaque reasoning dropped.
    const last = JSON.parse(forwarded.at(-1)!);
    expect(forwarded.at(-1)).not.toContain('encrypted_content');
    expect(last.input.map((i: { type?: string; role?: string }) => i.type ?? i.role)).toEqual([
      'system',
      'user',
      'function_call',
      'function_call_output',
      'function_call',
      'function_call_output',
      'function_call',
      'function_call_output',
    ]);
    expect(forwarded.at(-1)).toContain('Successfully replaced 1 block(s)');
    for (const pool of ['review-a', 'review-b']) {
      const audit = auditOf(db, pool);
      expect(audit.openAttempts).toBe(0);
      expect(audit.heldNanos).toBe('0');
    }
  } finally {
    db.close();
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env, old);
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
