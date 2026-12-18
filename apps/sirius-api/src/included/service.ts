import { agenticBody, credentialShaped, scopedBody, UnapprovedContext } from './scoped';
import { Injectable } from '@nestjs/common';
import { Ledger, effectiveSlots, identifier } from '@sirius/policy/credits/ledger';
import { bound } from '@sirius/policy/credits/pricing';
import { approvedBody, digest, equalHash, ledgerPath, loadIncluded, type Provider } from './config';
import { Observation, prepare } from './native';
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
  const safeDetail = (value: unknown) =>
    typeof value === 'string' && /^[a-z0-9_.-]{1,48}$/.test(value) && !credentialShaped(value)
      ? value
      : 'other';
  const detail: string[] = [];
  for (const [key, value] of [
    ['error.type', type],
    ['error.code', code],
  ] as const)
    if (value !== undefined) detail.push(key + '=' + JSON.stringify(safeDetail(value)));
  console.error(
    'included upstream status ' + response.status + (detail.length ? ' ' + detail.join(' ') : ''),
  );
}

@Injectable()
export class IncludedService {
  // Production destinations are fixed. Only loopback test harnesses override this seam.
  protected send(url: string, init: RequestInit) {
    return fetch(url, init);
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
    try {
      const { providers, clients, manifestHash } = loadIncluded();
      const statusToken = process.env.SIRIUS_INCLUDED_STATUS_TOKEN?.trim();
      const client = clients.find((c) => equalHash(token, c.tokenHash));
      const admin = statusToken && equalHash(token, digest(statusToken));
      if (!token || (admin && client) || (route === 'status' ? !admin : !client))
        return refuse(401, 'unauthorized');
      ledger = new Ledger(ledgerPath());
      if (route === 'status' || route === 'capacity') {
        const pools = providers.map((p) => {
          const state = ledger!.status(
            p.poolId,
            p.generation,
            manifestHash,
            p.kind,
            digest(secret(p) ?? ''),
            client
              ? {
                  consumer: client.name,
                  conservative: client.classification === 'project-source',
                  background: client.background === true,
                  limit: BigInt(client.limitNanos),
                  maxActive: p.maxActive,
                  conservativeConcurrency: p.conservativeConcurrency,
                }
              : undefined,
          );
          const available = state.available && p.mode !== 'DISABLED' && !!secret(p);
          const availableModelIds = available
            ? p.models.flatMap((m) =>
                m.publicModelIds.filter((resource) =>
                  (client ? [client] : clients).some((c) => {
                    if (
                      !c.aliases.includes(resource) ||
                      (c.classification === 'public' &&
                        !c.approvals.some(
                          (a) => a.resource === resource && ledger!.unused(c.name, a.digest),
                        ))
                    )
                      return false;
                    const scoped = client
                      ? state
                      : ledger!.status(
                          p.poolId,
                          p.generation,
                          manifestHash,
                          p.kind,
                          digest(secret(p) ?? ''),
                          {
                            consumer: c.name,
                            conservative: c.classification === 'project-source',
                            background: c.background === true,
                            limit: BigInt(c.limitNanos),
                            maxActive: p.maxActive,
                            conservativeConcurrency: p.conservativeConcurrency,
                          },
                        );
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
          const report = ledger!.audit(p.poolId);
          const open = ('openAttempts' in report ? report.openAttempts : 0) ?? 0;
          // Report the same effective slot count the ledger admits against.
          const slots = effectiveSlots(p, client!.classification === 'project-source');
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
                    ? Math.min(
                        Math.max(0, slots - open),
                        Number(BigInt(state.usableNanos) / hold),
                      )
                    : 0,
                  eligibleForBackgroundWork: available && client!.background === true,
                };
              }),
          );
        });
        return Response.json({ schemaVersion: 1, validUntil: Date.now() + 30000, resources });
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
      if (
        !provider ||
        provider.mode !== (scoped ? 'CONSERVATIVE_INCLUDED_ONLY' : 'STRICT_INCLUDED_ONLY')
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
      const id = ledger.reserve({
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
      }, {
        maxActive: provider.maxActive,
        conservativeConcurrency: provider.conservativeConcurrency,
      });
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
      const db = ledger;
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
