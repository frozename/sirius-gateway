import { test, expect, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
    models:
      - upstreamModelId: gpt-6-luna
        publicModelIds: [openai-fast]
        protocol: responses
        priceVersion: gpt-6-luna-global-standard-20261212
`;

type Send = (url: string, init: RequestInit) => Promise<Response>;

// One strict pool with a fresh grant, one public client approved for `body`,
// and the upstream replaced by `send`. The ledger stays readable through
// `attempts` until the scenario returns.
async function scenario(
  body: Record<string, unknown>,
  send: (ledger: string) => Send,
  check: (response: Response, attempts: () => { paid: string | null }[]) => Promise<void>,
  signal = new AbortController().signal,
) {
  const dir = mkdtempSync(tmpdir() + '/sirius-settle-stream-');
  const old = { ...process.env };
  const token = crypto.randomUUID();
  let db: Ledger | undefined;
  try {
    writeFileSync(dir + '/inventory.yaml', inventory);
    writeFileSync(
      dir + '/policy',
      JSON.stringify({
        schemaVersion: 1,
        clients: [
          {
            name: 'review',
            classification: 'public',
            tokenHash: digest(token),
            aliases: ['openai-fast'],
            limitNanos: '9000000000',
            maxOutput: 1024,
            approvals: [{ resource: body.model, digest: digest(JSON.stringify(body)) }],
          },
        ],
      }),
    );
    Object.assign(process.env, {
      LLAMACTL_PROVIDERS_FILE: dir + '/inventory.yaml',
      SIRIUS_INCLUDED_ENABLE: '1',
      SIRIUS_INCLUDED_POLICY: dir + '/policy',
      SIRIUS_INCLUDED_DB: dir + '/ledger',
      SIRIUS_INCLUDED_O: crypto.randomUUID(),
    });
    db = new Ledger(dir + '/ledger', true);
    const config = loadIncluded();
    const now = Date.now();
    expect(
      db.importGrant({
        credentialHash: digest(process.env.SIRIUS_INCLUDED_O!),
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
    const service = new IncludedService();
    (service as unknown as { send: Send }).send = send(dir + '/ledger');
    const response = await service.handle('responses', token, body, undefined, signal);
    const attempts = () => {
      const raw = new Database(dir + '/ledger', { readonly: true });
      try {
        return raw.query<{ paid: string | null }, []>('SELECT paid FROM attempts').all();
      } finally {
        raw.close();
      }
    };
    await check(response, attempts);
    return db.audit('review-a').state;
  } finally {
    db?.close();
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env, old);
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a non-streamed answer whose settlement is refused is withheld, not forwarded', async () => {
  const body = { model: 'openai-fast', input: 'approved settle refusal', max_output_tokens: 1024 };
  const state = await scenario(
    body,
    (ledger) => async (_url, init) => {
      // Another writer settles the same attempt first with a different proof,
      // so the gateway's own settlement conflicts and the ledger refuses it.
      const raw = new Database(ledger);
      try {
        raw.run("UPDATE attempts SET paid='0',proof=? WHERE paid IS NULL", ['c'.repeat(64)]);
      } finally {
        raw.close();
      }
      const sent = JSON.parse(String(init.body));
      return Response.json({
        id: 'r',
        status: 'completed',
        model: sent.model,
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'upstream answer' }] }],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        },
      });
    },
    async (response, attempts) => {
      expect(response.status).toBe(503);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({ error: { code: 'included_unavailable' } });
      expect(text).not.toContain('upstream answer');
      expect(attempts()).toEqual([{ paid: '0' }]);
    },
  );
  // The conflicting settlement stops the pool.
  expect(state).toBe('suspended');
});

const streamBody = (label: string) => ({
  model: 'openai-fast',
  input: 'approved stream ' + label,
  max_output_tokens: 1024,
  stream: true,
});
// One non-terminal frame, then the upstream goes quiet until its reader is
// cancelled; every cancellation it sees is recorded.
const quietUpstream = (cancelled: unknown[]) => () => async () => {
  let pulls = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        if (pulls === 1)
          controller.enqueue(
            new TextEncoder().encode(
              'data: ' +
                JSON.stringify({
                  type: 'response.created',
                  response: { id: 'r', status: 'in_progress', model: 'gpt-6-luna' },
                }) +
                '\n\n',
            ),
          );
        return new Promise<void>(() => {});
      },
      cancel(reason) {
        cancelled.push(reason);
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
};

test('a client cancelling a managed stream cancels the upstream and leaves the charge held', async () => {
  const cancelled: unknown[] = [];
  await scenario(streamBody('cancel'), quietUpstream(cancelled), async (response, attempts) => {
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('response.created');
    expect(cancelled).toHaveLength(0);
    await reader.cancel();
    expect(cancelled).toHaveLength(1);
    // The upstream may already have produced tokens, so the attempt keeps
    // its worst-case hold instead of settling.
    expect(attempts()).toEqual([{ paid: null }]);
  });
});

test('aborting the request mid-stream cancels the upstream and errors the client stream', async () => {
  const cancelled: unknown[] = [];
  const abort = new AbortController();
  await scenario(
    streamBody('abort'),
    quietUpstream(cancelled),
    async (response, attempts) => {
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain('response.created');
      expect(cancelled).toHaveLength(0);
      abort.abort();
      expect(cancelled).toHaveLength(1);
      await expect(reader.read()).rejects.toThrow('incomplete managed stream');
      expect(attempts()).toEqual([{ paid: null }]);
    },
    abort.signal,
  );
});

test('the production upstream seam is the global fetch with the request unchanged', async () => {
  const answer = new Response('fixture');
  const spy = spyOn(globalThis, 'fetch').mockImplementation(
    (async () => answer) as unknown as typeof fetch,
  );
  try {
    const service = new IncludedService();
    const init: RequestInit = { method: 'POST', body: '{}', redirect: 'error' };
    const send = (service as unknown as { send: Send }).send.bind(service);
    expect(await send('https://api.openai.com/v1/responses', init)).toBe(answer);
    expect(spy.mock.calls).toHaveLength(1);
    expect(spy.mock.calls[0]![0]).toBe('https://api.openai.com/v1/responses');
    expect(spy.mock.calls[0]![1]).toBe(init);
  } finally {
    spy.mockRestore();
  }
});
