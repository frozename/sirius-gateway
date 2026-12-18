import { agenticBody, scopedBody, UnapprovedContext } from './scoped';
import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Ledger, effectiveSlots, identifier } from '@sirius/policy/credits/ledger';
import { bound } from '@sirius/policy/credits/pricing';
import { approvedBody, digest, equalHash, ledgerPath, loadIncluded, type Provider } from './config';
import { Observation, prepare } from './native';
import { assertSimpleDatabaseLocation, SimpleStore, simplePath } from './simple';
import { createHash } from 'node:crypto';

function refuse(status = 503, code = 'included_unavailable') {
  return Response.json({ error: { code } }, { status });
}
function secret(p: Provider) {
  return process.env[p.apiKeyRef.slice(1)]?.trim();
}

async function bounded(response: Response) {
  if (!response.body) throw Error('empty response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 8388608) throw Error('response too large');
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function logUpstreamError(response: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (size < 4096) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = 4096 - size;
        chunks.push(value.slice(0, remaining));
        size += Math.min(value.length, remaining);
        if (value.length >= remaining) break;
      }
    } catch {
      // A partial error body is still bounded and never fatal to the refusal path.
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  let type: unknown, code: unknown;
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString());
    if (parsed && typeof parsed === 'object' && 'error' in parsed) {
      const error = (parsed as { error: unknown }).error;
      if (error && typeof error === 'object') {
        type = (error as { type?: unknown }).type;
        code = (error as { code?: unknown }).code;
      }
    }
  } catch {
    // Non-JSON and truncated upstream error bodies carry no loggable detail.
  }
  const detail = [
    ['error.type', type],
    ['error.code', code],
  ]
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([key, value]) => key + '=' + JSON.stringify(value.slice(0, 64)));
  console.error(
    'included upstream status ' + response.status + (detail.length ? ' ' + detail.join(' ') : ''),
  );
}

async function simpleUpstreamErrorType(response: Response) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (size < 4096) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = 4096 - size;
        chunks.push(value.slice(0, remaining));
        size += Math.min(value.length, remaining);
        if (value.length >= remaining) break;
      }
    } catch {
      // Partial error bodies are bounded and never fatal to the refusal path.
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString());
    if (parsed && typeof parsed === 'object' && 'error' in parsed) {
      const error = (parsed as { error: unknown }).error;
      if (error && typeof error === 'object') {
        const type = (error as { type?: unknown }).type;
        if (typeof type === 'string') return type.slice(0, 64);
      }
    }
  } catch {
    // Non-JSON and truncated upstream error bodies have no loggable type.
  }
  return undefined;
}

function errorName(error: unknown) {
  if (error && typeof error === 'object' && 'name' in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && name) return name.slice(0, 64);
  }
  return 'Error';
}

interface SimpleReservation {
  id: string;
  pool: string;
  estimate: bigint;
  finished: boolean;
  completion?: Promise<boolean>;
}

type SimpleOutcome =
  | { type: 'settle'; actual: bigint }
  | { type: 'release'; reason: string; status?: number; errorType?: string }
  | { type: 'unknown'; reason: string };

const simpleWriteBackoff = [250, 350, 500, 900];

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

@Injectable()
export class IncludedService implements OnModuleDestroy, OnModuleInit {
  // Production destinations are fixed. Only loopback test harnesses override this seam.
  protected send(url: string, init: RequestInit) {
    return fetch(url, init);
  }

  constructor() {
    assertSimpleDatabaseLocation();
  }

  onModuleInit() {
    if (
      process.env.SIRIUS_INCLUDED_ENABLE === '1' &&
      process.env.SIRIUS_SIMPLE_DB &&
      process.env.LLAMACTL_PROVIDERS_FILE &&
      process.env.SIRIUS_INCLUDED_POLICY &&
      loadIncluded().providers.some((p) => p.mode === 'SIMPLE_CAP')
    )
      this.getSimpleStore();
  }

  onModuleDestroy() {
    this.simpleStore?.close();
    this.simpleStore = undefined;
    this.simpleStorePath = undefined;
  }

  private simpleActive = new Map<string, SimpleReservation>();
  private simpleStore: SimpleStore | undefined;
  private simpleStorePath: string | undefined;

  private getSimpleStore() {
    const path = simplePath();
    if (this.simpleStore && this.simpleStorePath === path) return this.simpleStore;
    const next = new SimpleStore(path);
    this.simpleStore?.close();
    this.simpleStore = next;
    this.simpleStorePath = path;
    this.simpleActive.clear();
    return next;
  }

  private simpleState(store: SimpleStore, pool: string) {
    const state = store.status(pool);
    const open = state.openReservations > 0 || this.simpleActive.has(pool);
    const remaining = BigInt(state.remainingNanos);
    return {
      available: !state.paused && !open && remaining > 0n,
      usableNanos: String(remaining > 0n ? remaining : 0n),
      heldNanos: state.heldNanos,
      spentNanos: state.spentNanos,
      externalNanos: '0',
      marginNanos: '0',
      grantNanos: state.capNanos,
      expiresAt: 0,
      evidenceUntil: 0,
      capNanos: state.capNanos,
      paused: state.paused,
      simple: true,
    };
  }

  private beginSimple(store: SimpleStore, pool: string, estimate: bigint) {
    if (this.simpleActive.has(pool)) {
      store.record(pool, 'busy-refused', { reservedNanos: String(estimate) });
      return refuse(409, 'pool_busy');
    }
    const admitted = store.admit(pool, estimate);
    if (!admitted.accepted) {
      if (admitted.reason === 'paused') return refuse(503, 'pool_paused');
      if (admitted.reason === 'busy') return refuse(409, 'pool_busy');
      return refuse(429, 'pool_cap_reached');
    }
    const reservation: SimpleReservation = {
      id: admitted.reservation.id,
      pool,
      estimate,
      finished: false,
    };
    this.simpleActive.set(pool, reservation);
    return reservation;
  }

  private finishSimple(store: SimpleStore, reservation: SimpleReservation, outcome: SimpleOutcome) {
    if (!reservation.completion)
      reservation.completion = this.completeSimple(store, reservation, outcome);
    return reservation.completion;
  }

  private async completeSimple(
    store: SimpleStore,
    reservation: SimpleReservation,
    outcome: SimpleOutcome,
  ) {
    const label =
      outcome.type === 'settle'
        ? 'settle'
        : outcome.type === 'unknown'
          ? 'charge-estimate'
          : 'release';
    const write = () => {
      if (outcome.type === 'settle') {
        store.settleReservation(reservation.id, outcome.actual, 'settle', {
          reservedNanos: String(reservation.estimate),
          actualNanos: String(outcome.actual),
        });
      } else if (outcome.type === 'unknown') {
        store.settleReservation(reservation.id, reservation.estimate, 'charge-estimate', {
          reservedNanos: String(reservation.estimate),
          reason: outcome.reason,
        });
      } else {
        store.releaseReservation(reservation.id, {
          reason: outcome.reason,
          ...(outcome.status === undefined ? {} : { status: outcome.status }),
          ...(outcome.errorType === undefined ? {} : { errorType: outcome.errorType }),
        });
      }
    };
    let failure: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) await delay(simpleWriteBackoff[attempt - 1]!);
      try {
        write();
        reservation.finished = true;
        if (this.simpleActive.get(reservation.pool) === reservation)
          this.simpleActive.delete(reservation.pool);
        if (outcome.type === 'unknown')
          console.error(
            'simple pool unknown outcome pool=' +
              JSON.stringify(reservation.pool) +
              ' reason=' +
              JSON.stringify(outcome.reason),
          );
        return true;
      } catch (error) {
        failure = error;
      }
    }
    console.error(
      'simple pool write failed pool=' +
        JSON.stringify(reservation.pool) +
        ' reservation=' +
        JSON.stringify(reservation.id) +
        ' action=' +
        JSON.stringify(label) +
        ' error=' +
        JSON.stringify(errorName(failure)) +
        (outcome.type === 'unknown' ? ' reason=' + JSON.stringify(outcome.reason) : ''),
    );
    return false;
  }

  private async forwardSimple(options: {
    store: SimpleStore;
    pool: string;
    estimate: bigint;
    url: string;
    headers: Record<string, string>;
    wire: string;
    stream: boolean;
    model: string;
    max: number;
    signal: AbortSignal;
    transferred: () => void;
  }): Promise<Response> {
    const admitted = this.beginSimple(options.store, options.pool, options.estimate);
    if (admitted instanceof Response) return admitted;
    const reservation = admitted;
    const finish = (outcome: SimpleOutcome) =>
      this.finishSimple(options.store, reservation, outcome);
    const abort = AbortSignal.any([options.signal, AbortSignal.timeout(90000)]);
    let response: Response;
    try {
      response = await this.send(options.url, {
        method: 'POST',
        headers: options.headers,
        body: options.wire,
        signal: abort,
        redirect: 'error',
      });
    } catch (error) {
      const type = errorName(error);
      console.error('simple upstream transport error type=' + JSON.stringify(type));
      await finish({
        type: 'release',
        reason: 'transport_error',
        errorType: type,
      });
      return refuse();
    }
    if (response.status < 200 || response.status >= 300) {
      const type = await simpleUpstreamErrorType(response);
      console.error(
        'simple upstream status ' +
          response.status +
          (type ? ' error.type=' + JSON.stringify(type) : ''),
      );
      await finish({
        type: 'release',
        reason: 'upstream_status',
        status: response.status,
        ...(type === undefined ? {} : { errorType: type }),
      });
      return response.status === 429
        ? refuse(429, 'provider_limited')
        : refuse(502, 'upstream_unconfirmed');
    }
    if (!response.body) {
      await finish({ type: 'unknown', reason: 'missing_body' });
      return refuse();
    }
    const type = response.headers.get('content-type')?.split(';')[0]?.trim();
    const meter = new Observation(options.model, options.max);
    if (!options.stream) {
      if (type !== 'application/json') {
        await response.body.cancel().catch(() => {});
        await finish({ type: 'unknown', reason: 'invalid_content_type' });
        return refuse(502);
      }
      try {
        const bytes = await bounded(response);
        meter.json(JSON.parse(bytes.toString()));
        const actual = meter.finish();
        if (!(await finish({ type: 'settle', actual }))) return refuse();
        return new Response(bytes, {
          headers: { 'content-type': 'application/json' },
        });
      } catch {
        await finish({ type: 'unknown', reason: 'missing_usage' });
        return refuse();
      }
    }
    if (type !== 'text/event-stream') {
      await response.body.cancel().catch(() => {});
      await finish({ type: 'unknown', reason: 'invalid_content_type' });
      return refuse(502);
    }
    const reader = response.body.getReader();
    let size = 0,
      closed = false;
    let closing: Promise<void> | undefined;
    const terminal: Uint8Array[] = [];
    const close = () => {
      if (closing) return closing;
      closed = true;
      abort.removeEventListener('abort', onAbort);
      closing = (async () => {
        if (!reservation.finished) {
          let outcome: SimpleOutcome = {
            type: 'unknown',
            reason: size > 0 ? 'stream_cut' : 'stream_closed',
          };
          if (meter.terminal) {
            try {
              outcome = { type: 'settle', actual: meter.settledCost() };
            } catch {
              // Terminal usage that cannot be priced is not terminal usage.
            }
          }
          await finish(outcome);
        }
      })();
      return closing;
    };
    const onAbort = () => {
      void reader.cancel().catch(() => {});
      void close();
    };
    abort.addEventListener('abort', onAbort, { once: true });
    if (abort.aborted) onAbort();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (closed) throw Error('aborted');
            if (done) {
              let actual: bigint;
              try {
                actual = meter.finish();
              } catch {
                await finish({ type: 'unknown', reason: 'missing_usage' });
                throw Error('incomplete usage');
              }
              if (!(await finish({ type: 'settle', actual }))) throw Error('settlement');
              for (const bytes of terminal) controller.enqueue(bytes);
              controller.close();
              await close();
              return;
            }
            size += value.length;
            if (size > 16777216) throw Error('response too large');
            meter.feed(value);
            if (meter.terminal) {
              terminal.push(value);
              continue;
            }
            controller.enqueue(value);
            return;
          }
        } catch {
          const finishing = close();
          await reader.cancel().catch(() => {});
          await finishing;
          controller.error(Error('incomplete managed stream'));
        }
      },
      async cancel() {
        const finishing = close();
        await reader.cancel().catch(() => {});
        await finishing;
      },
    });
    options.transferred();
    return new Response(stream, {
      headers: { 'content-type': 'text/event-stream' },
    });
  }

  async handle(
    route: 'capacity' | 'status' | 'responses' | 'messages',
    token: string,
    body: unknown,
    key: string | undefined,
    signal: AbortSignal,
  ): Promise<Response> {
    if (process.env.SIRIUS_INCLUDED_ENABLE !== '1') return refuse();
    let ledger: Ledger | undefined;
    let transferred = false;
    const getLedger = () => {
      if (!ledger) ledger = new Ledger(ledgerPath());
      return ledger;
    };
    const getSimple = () => this.getSimpleStore();
    try {
      const { providers, clients, manifestHash } = loadIncluded();
      const statusToken = process.env.SIRIUS_INCLUDED_STATUS_TOKEN?.trim();
      const client = clients.find((c) => equalHash(token, c.tokenHash));
      const admin = statusToken && equalHash(token, digest(statusToken));
      if (!token || (admin && client) || (route === 'status' ? !admin : !client))
        return refuse(401, 'unauthorized');
      if (!providers.some((p) => p.mode === 'SIMPLE_CAP')) getLedger();
      if (route === 'status' || route === 'capacity') {
        const pools = providers.map((p) => {
          const stateFor = (c?: (typeof clients)[number]) => {
            const quota = c
              ? {
                  consumer: c.name,
                  conservative: c.classification === 'project-source',
                  background: c.background === true,
                  limit: BigInt(c.limitNanos),
                  maxActive: p.maxActive,
                  conservativeConcurrency: p.conservativeConcurrency,
                }
              : undefined;
            return p.mode === 'SIMPLE_CAP'
              ? this.simpleState(getSimple(), p.poolId)
              : getLedger().status(
                  p.poolId,
                  p.generation,
                  manifestHash,
                  p.kind,
                  digest(secret(p) ?? ''),
                  quota,
                );
          };
          const state = stateFor(client);
          const available = state.available && p.mode !== 'DISABLED' && !!secret(p);
          const availableModelIds = available
            ? p.models.flatMap((m) =>
                m.publicModelIds.filter((resource) =>
                  (client ? [client] : clients).some((c) => {
                    if (
                      !c.aliases.includes(resource) ||
                      (c.classification === 'public' &&
                        !c.approvals.some(
                          (a) => a.resource === resource && getLedger().unused(c.name, a.digest),
                        ))
                    )
                      return false;
                    const scoped = client ? state : stateFor(c);
                    return (
                      scoped.available &&
                      BigInt(scoped.usableNanos) >= bound(m.upstreamModelId, c.maxOutput)
                    );
                  }),
                ),
              )
            : [];
          return {
            ...state,
            ...(p.mode === 'CONSERVATIVE_INCLUDED_ONLY' ? { conservative: true } : {}),
            availableModelIds,
            available,
            usableNanos: available ? state.usableNanos : '0',
            kind: p.kind,
            generation: p.generation,
            poolId: p.poolId,
            modelIds: p.models.flatMap((m) => m.publicModelIds),
          };
        });
        if (route === 'status') return Response.json({ schemaVersion: 1, pools });
        const resources = providers.flatMap((p, i) => {
          const report = p.mode === 'SIMPLE_CAP' ? undefined : getLedger().audit(p.poolId);
          const open =
            p.mode === 'SIMPLE_CAP'
              ? this.simpleActive.has(p.poolId) || getSimple().openReservations(p.poolId).length
                ? 1
                : 0
              : (report && 'openAttempts' in report ? report.openAttempts : 0) || 0;
          // Report the same slot count admission will enforce.
          const slots =
            p.mode === 'SIMPLE_CAP'
              ? 1
              : effectiveSlots(p, client!.classification === 'project-source');
          return p.models.flatMap((m) =>
            m.publicModelIds
              .filter((id) => client!.aliases.includes(id))
              .map((resource) => {
                const state = pools[i]!;
                const available = state.availableModelIds.includes(resource);
                // usableNanos is already net of open holds and spent debits, so
                // whole holds fundable from it also cap the pool and client limit.
                const hold = bound(m.upstreamModelId, client!.maxOutput);
                return {
                  resource,
                  protocol: m.protocol,
                  group: digest(p.poolId).slice(0, 16),
                  availability: available ? 'available' : 'unavailable',
                  maxConcurrency: slots,
                  freeSlots: available
                    ? Math.min(Math.max(0, slots - open), Number(BigInt(state.usableNanos) / hold))
                    : 0,
                  eligibleForBackgroundWork: available && client!.background === true,
                };
              }),
          );
        });
        return Response.json({
          schemaVersion: 1,
          validUntil: Date.now() + 30000,
          resources,
        });
      }
      if (
        !client ||
        !body ||
        typeof body !== 'object' ||
        !('model' in body) ||
        typeof body.model !== 'string' ||
        !client.aliases.includes(body.model)
      )
        return refuse(403, 'scope');
      const provider = providers.find((p) =>
        p.models.some((m) => m.publicModelIds.includes(body.model as string)),
      );
      const scoped = client.classification === 'project-source';
      const simple = provider?.mode === 'SIMPLE_CAP';
      if (
        !provider ||
        (simple && !scoped) ||
        (!simple &&
          provider.mode !== (scoped ? 'CONSERVATIVE_INCLUDED_ONLY' : 'STRICT_INCLUDED_ONLY'))
      )
        return refuse();
      const binding = provider.models.find((m) => m.publicModelIds.includes(body.model as string))!;
      if (binding.protocol !== route) return refuse(422, 'unsupported_protocol');
      const model = binding.upstreamModelId;
      const normalized = approvedBody(body);
      let approved;
      try {
        approved = scoped
          ? client.agentic
            ? agenticBody(route, normalized, client.projects!)
            : scopedBody(route, normalized, client.projects!)
          : undefined;
      } catch (e) {
        // For an opted-in seat, policy refusals stay 403 while a body the
        // upstream would 400 is unsupported: still refused before reserve,
        // just with the code the request shape earned.
        if (client.agentic && !(e instanceof UnapprovedContext))
          return refuse(422, 'unsupported_request');
        return refuse(403, 'unapproved_input');
      }
      const requestHash = digest(JSON.stringify(approved ?? normalized));
      if (
        !scoped &&
        !client.approvals.some((a) => a.resource === body.model && a.digest === requestHash)
      )
        return refuse(403, 'unapproved_input');
      if (key !== undefined && !identifier.safeParse(key).success)
        return refuse(422, 'invalid_request_id');
      let payload;
      try {
        payload = prepare(model, approved?.wire ?? normalized, client);
      } catch {
        return refuse(422, 'unsupported_request');
      }
      const apiKey = secret(provider);
      if (!apiKey || apiKey === token || apiKey === statusToken || signal.aborted) return refuse();
      const o = provider.kind === 'openai';
      const url = o
        ? 'https://api.openai.com/v1/responses'
        : 'https://api.anthropic.com/v1/messages';
      const headers: Record<string, string> = {
        'content-type': 'application/json',
      };
      if (o) headers.authorization = 'Bearer ' + apiKey;
      else {
        headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = '2023-06-01';
      }
      if (provider.mode === 'SIMPLE_CAP')
        return await this.forwardSimple({
          store: getSimple(),
          pool: provider.poolId,
          estimate: bound(model, payload.max),
          url,
          headers,
          wire: payload.wire,
          stream: payload.stream,
          model,
          max: payload.max,
          signal,
          transferred: () => {
            transferred = true;
          },
        });
      const id = getLedger().reserve(
        {
          kind: provider.kind,
          credentialHash: digest(apiKey),
          poolId: provider.poolId,
          generation: provider.generation,
          manifestHash,
          model,
          key: requestHash,
          ...(approved ? { project: approved.project } : {}),
          consumer: client.name,
          conservative: client.classification === 'project-source',
          digest: digest(payload.wire),
          cap: bound(model, payload.max),
          limit: BigInt(client.limitNanos),
          background: client.background === true,
        },
        {
          maxActive: provider.maxActive,
          conservativeConcurrency: provider.conservativeConcurrency,
        },
      );
      if (!id) return refuse(409, 'admission_refused');
      const abort = AbortSignal.any([signal, AbortSignal.timeout(90000)]);
      const response = await this.send(url, {
        method: 'POST',
        headers,
        body: payload.wire,
        signal: abort,
        redirect: 'error',
      });
      if (abort.aborted) {
        await response.body?.cancel();
        return refuse();
      }
      if (response.status !== 200) {
        await logUpstreamError(response);
        return response.status === 429
          ? refuse(429, 'provider_limited')
          : refuse(502, 'upstream_unconfirmed');
      }
      if (!response.body) return refuse(502, 'upstream_unconfirmed');
      const type = response.headers.get('content-type')?.split(';')[0]?.trim();
      const meter = new Observation(model, payload.max);
      const db = getLedger();
      const proof = createHash('sha256');
      if (!payload.stream) {
        if (type !== 'application/json') {
          await response.body.cancel();
          return refuse(502);
        }
        const bytes = await bounded(response);
        meter.json(JSON.parse(bytes.toString()));
        if (!db.settle(id, meter.finish(), proof.update(bytes).digest('hex'))) return refuse();
        return new Response(bytes, {
          headers: { 'content-type': 'application/json' },
        });
      }
      if (type !== 'text/event-stream') {
        await response.body.cancel();
        return refuse(502);
      }
      const reader = response.body.getReader();
      let size = 0,
        closed = false;
      const terminal: Uint8Array[] = [];
      const close = () => {
        if (closed) return;
        closed = true;
        abort.removeEventListener('abort', onAbort);
        db.close();
      };
      const onAbort = () => {
        void reader.cancel().catch(() => {});
        close();
      };
      abort.addEventListener('abort', onAbort, { once: true });
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (closed) throw Error('aborted');
              if (done) {
                if (!db.settle(id, meter.finish(), proof.digest('hex'))) throw Error('settlement');
                for (const bytes of terminal) controller.enqueue(bytes);
                controller.close();
                close();
                return;
              }
              size += value.length;
              if (size > 16777216) throw Error('response too large');
              meter.feed(value);
              proof.update(value);
              if (meter.terminal) {
                terminal.push(value);
                continue;
              }
              controller.enqueue(value);
              return;
            }
          } catch {
            close();
            await reader.cancel().catch(() => {});
            controller.error(Error('incomplete managed stream'));
          }
        },
        async cancel() {
          close();
          await reader.cancel().catch(() => {});
        },
      });
      transferred = true;
      return new Response(stream, {
        headers: { 'content-type': 'text/event-stream' },
      });
    } catch {
      return refuse();
    } finally {
      if (!transferred) ledger?.close();
    }
  }
}
