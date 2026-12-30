import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { IS_PUBLIC_KEY } from '@sirius/auth';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { IncludedController } from './controller';
import type { IncludedService } from './service';

/**
 * Pins how IncludedController hands a request to IncludedService and the
 * service's Response back to Fastify: the route names, the bearer token and
 * idempotency key it extracts, the abort signal tied to an unfinished
 * connection close, and the status, headers and body it sends. The
 * controller is built directly over a recording service and a recording
 * reply; no Nest container boots and no socket opens.
 */

type Route = Parameters<IncludedService['handle']>[0];
type Call = {
  route: Route;
  token: string;
  body: unknown;
  key: string | undefined;
  signal: AbortSignal;
};

class Raw extends EventEmitter {
  writableFinished = false;
}

function harness(answer: (call: Call, raw: Raw) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const raw = new Raw();
  const sent: { status?: number; headers: Record<string, string>; body: unknown[] } = {
    headers: {},
    body: [],
  };
  const reply = {
    raw,
    status(code: number) {
      sent.status = code;
      return reply;
    },
    header(name: string, value: string) {
      sent.headers[name] = value;
      return reply;
    },
    send(...args: unknown[]) {
      sent.body = args;
      return reply;
    },
  };
  const service = {
    handle: async (
      route: Route,
      token: string,
      body: unknown,
      key: string | undefined,
      signal: AbortSignal,
    ) => {
      const call = { route, token, body, key, signal };
      calls.push(call);
      return answer(call, raw);
    },
  };
  const controller = new IncludedController(service as unknown as IncludedService);
  const request = (headers: Record<string, string | string[]>, body?: unknown) =>
    ({ headers, body }) as unknown as FastifyRequest;
  return { controller, calls, raw, sent, reply: reply as unknown as FastifyReply, request };
}

const ok = () =>
  new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });

async function text(stream: unknown) {
  expect(stream).toBeInstanceOf(Readable);
  const chunks: Buffer[] = [];
  for await (const chunk of stream as Readable) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

describe('IncludedController routing metadata', () => {
  it('is public under included/v1 so the operator bearer gate never admits it', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, IncludedController)).toBe(true);
    expect(Reflect.getMetadata(PATH_METADATA, IncludedController)).toBe('included/v1');
  });

  it('serves status and capacity on GET and responses and messages on POST', () => {
    const proto = IncludedController.prototype;
    const routes = (['status', 'capacity', 'responses', 'messages'] as const).map((name) => [
      name,
      Reflect.getMetadata(PATH_METADATA, proto[name]),
      Reflect.getMetadata(METHOD_METADATA, proto[name]),
    ]);

    expect(routes).toEqual([
      ['status', 'status', RequestMethod.GET],
      ['capacity', 'capacity', RequestMethod.GET],
      ['responses', 'responses', RequestMethod.POST],
      ['messages', 'messages', RequestMethod.POST],
    ]);
  });
});

describe('IncludedController dispatch', () => {
  it('passes each handler its own route name and the request body', async () => {
    const h = harness(ok);
    const body = { model: 'm', input: 'x' };

    await h.controller.status(h.request({}), h.reply);
    await h.controller.capacity(h.request({}), h.reply);
    await h.controller.responses(h.request({}, body), h.reply);
    await h.controller.messages(h.request({}, body), h.reply);

    expect(h.calls.map((c) => c.route)).toEqual(['status', 'capacity', 'responses', 'messages']);
    expect(h.calls[2]!.body).toBe(body);
    expect(h.calls[0]!.body).toBeUndefined();
  });

  it('extracts the token only from a case-sensitive "Bearer " prefix', async () => {
    const h = harness(ok);
    const cases: Record<string, string>[] = [
      { authorization: 'Bearer scoped-token' },
      { authorization: 'Bearer ' },
      { authorization: 'bearer scoped-token' },
      { authorization: 'Basic c2NvcGVk' },
      { authorization: 'Bearerscoped-token' },
      {},
    ];

    for (const headers of cases) await h.controller.responses(h.request(headers), h.reply);

    expect(h.calls.map((c) => c.token)).toEqual(['scoped-token', '', '', '', '', '']);
  });

  it('forwards a single idempotency key and drops a repeated or missing one', async () => {
    const h = harness(ok);

    await h.controller.responses(h.request({ 'idempotency-key': 'k-1' }), h.reply);
    await h.controller.responses(h.request({ 'idempotency-key': ['k-1', 'k-2'] }), h.reply);
    await h.controller.responses(h.request({}), h.reply);

    expect(h.calls.map((c) => c.key)).toEqual(['k-1', undefined, undefined]);
  });
});

describe('IncludedController connection close', () => {
  it('aborts the service signal when the connection closes before the reply finished', async () => {
    let abortedDuring: boolean | undefined;
    const h = harness((call, raw) => {
      raw.emit('close');
      abortedDuring = call.signal.aborted;
      return ok();
    });

    await h.controller.responses(h.request({}), h.reply);

    expect(abortedDuring).toBe(true);
  });

  it('does not abort when the connection closes after the reply finished', async () => {
    let abortedDuring: boolean | undefined;
    const h = harness((call, raw) => {
      raw.writableFinished = true;
      raw.emit('close');
      abortedDuring = call.signal.aborted;
      return ok();
    });

    await h.controller.responses(h.request({}), h.reply);

    expect(abortedDuring).toBe(false);
    expect(h.calls[0]!.signal.aborted).toBe(false);
  });

  it('listens for one close only, and hands each request its own signal', async () => {
    const h = harness(ok);

    await h.controller.status(h.request({}), h.reply);
    expect(h.raw.listenerCount('close')).toBe(1);
    h.raw.emit('close');
    expect(h.raw.listenerCount('close')).toBe(0);
    expect(h.calls[0]!.signal.aborted).toBe(true);

    await h.controller.status(h.request({}), h.reply);
    expect(h.calls[1]!.signal).not.toBe(h.calls[0]!.signal);
    expect(h.calls[1]!.signal.aborted).toBe(false);
  });
});

describe('IncludedController reply', () => {
  it('copies the status, marks the reply no-store and streams the body', async () => {
    const h = harness(
      () =>
        new Response('event: done\n\n', {
          status: 201,
          headers: { 'content-type': 'text/event-stream', 'x-upstream': 'dropped' },
        }),
    );

    await h.controller.responses(h.request({}), h.reply);

    expect(h.sent.status).toBe(201);
    expect(h.sent.headers).toEqual({
      'cache-control': 'no-store',
      'content-type': 'text/event-stream',
    });
    expect(h.sent.body).toHaveLength(1);
    expect(await text(h.sent.body[0])).toBe('event: done\n\n');
  });

  it('defaults the content type to JSON when the service sets none', async () => {
    const h = harness(() => {
      const res = new Response(new Uint8Array([123, 125]), { status: 429 });
      res.headers.delete('content-type');
      return res;
    });

    await h.controller.capacity(h.request({}), h.reply);

    expect(h.sent.status).toBe(429);
    expect(h.sent.headers['content-type']).toBe('application/json');
    expect(await text(h.sent.body[0])).toBe('{}');
  });

  it('sends an empty reply when the service returns no body', async () => {
    const h = harness(() => new Response(null, { status: 204 }));

    await h.controller.status(h.request({}), h.reply);

    expect(h.sent.status).toBe(204);
    expect(h.sent.headers['cache-control']).toBe('no-store');
    expect(h.sent.body).toEqual([]);
  });
});
