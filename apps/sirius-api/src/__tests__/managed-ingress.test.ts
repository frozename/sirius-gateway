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

test('real Nest ingress binds an approved payload and holds uncertain charges across retries', async () => {
  const app = await createE2eApp();
  const dir = mkdtempSync(tmpdir() + '/sirius-');
  const old = { ...process.env };
  const token = crypto.randomUUID(),
    admin = crypto.randomUUID(),
    upstream = crypto.randomUUID();
  const o = { model: 'openai-fast', input: 'approved', max_output_tokens: 1024 };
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
            approvals: [{ resource: a.model, digest: digest(JSON.stringify(interrupted)) }],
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
          { type: 'content_block_delta', delta: { type: 'signature_delta', signature: 'opaque' } },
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
          headers: { authorization: 'Bearer ' + token, 'idempotency-key': 'another' },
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
