import { OpenAiCompatService, type OpenAiChatCompletionRequest } from '@sirius/compat-openai';
import { acceptsBearer } from '@sirius/auth';
import { GatewayService } from './gateway.service';
import { onlyModel, type ModelInfo } from '@sirius/core';

/** True when SIRIUS_ONLY_MODEL is set or SIRIUS_LOCAL_SERVER is '1'. */
export function localServerEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return onlyModel(env) !== undefined || env.SIRIUS_LOCAL_SERVER === '1';
}

/** Refuses to boot the local server under the private profile, which has its own listener. */
export function assertLocalServerAllowed(privateProfile: boolean, env: Record<string, string | undefined> = process.env): void {
  if (privateProfile && localServerEnabled(env)) throw new Error('The local server cannot run with the private profile');
}

// The local server: bearer keys from SIRIUS_API_KEYS, 127.0.0.1 only,
// refuses browser origins, and native stream cancellation (Bun's node:http
// compatibility socket can miss a client close while streaming, so the native
// signal drives both the provider request and its SSE iterator).
// With SIRIUS_ONLY_MODEL it serves that one model; otherwise every model the providers list.
export function serveLocal(gateway:GatewayService, compat:OpenAiCompatService, port:number, maxRequestBodySize:number, discover?:(models:ModelInfo[])=>Promise<unknown>) {
  const only = onlyModel();
  const keys = process.env.SIRIUS_API_KEYS;
  if (!keys?.trim()) throw new Error('Missing local server configuration');
  // Model ids seen in the last listing, so a chat request is checked without asking the upstream.
  // It only grows: a failed listing must not refuse models that were working.
  // With an owner set, the only model enters it only once a listing (which
  // gateway.listModels filters by owner) reports it; without one it is seeded up front.
  const offered = new Set<string>(only && only.ownedBy === undefined ? [only.model] : []);
  let relisted = 0;
  const list = async () => {
    const models = await gateway.listModels();
    for (const m of models) if (!only || m.id === only.model) offered.add(m.id);
    // A hosted provider can be unreachable at boot. Register its models once it answers.
    if (models.length) await discover?.(models);
    return models;
  };
  return Bun.serve({
    hostname:'127.0.0.1', port, idleTimeout:0, maxRequestBodySize,
    async fetch(req) {
      const path=new URL(req.url).pathname;
      const fail=(code:number)=>Response.json(compat.formatError(code,'Request unavailable'),{status:code});
      if (!acceptsBearer(req.headers.get('authorization') ?? undefined,keys)) return fail(401);
      if (req.headers.has('origin')) return fail(403);
      try {
        if (req.method==='GET' && (path==='/v1/models'||path.startsWith('/v1/models/'))) {
          const formatted=compat.formatModelList(await list());
          if (path==='/v1/models') return Response.json(formatted);
          const id=decodeURIComponent(path.slice('/v1/models/'.length));
          const found=formatted.data.find((m)=>m.id===id);
          return found ? Response.json(found) : fail(404);
        }
        if (req.method!=='POST'||path!=='/v1/chat/completions') return fail(404);
        const body=await req.json().catch(()=>null) as OpenAiChatCompletionRequest | null;
        if (!body || !Array.isArray(body.messages)) return fail(400);
        if (typeof body.model!=='string') return fail(400);
        const relist = !only || (only.ownedBy !== undefined && body.model === only.model);
        if (relist && !offered.has(body.model) && Date.now()-relisted>10_000) {
          relisted=Date.now();
          await list().catch(()=>undefined);
        }
        if (!offered.has(body.model)) return fail(404);
        const model=body.model;
        const id=crypto.randomUUID();
        const request=compat.parseChatCompletionRequest(body,id);
        const controller=new AbortController();
        const signal=AbortSignal.any([controller.signal,req.signal]);
        if (!request.stream) {
          const response=await gateway.createResponse(request,{signal});
          return Response.json(compat.formatChatCompletionResponse(response),{headers:{'X-Request-Id':id}});
        }
        const iterator=gateway.streamResponse(request,{signal})[Symbol.asyncIterator]();
        const encoder=new TextEncoder();
        const responseId='chatcmpl-'+id;
        let started=false;
        const stream=new ReadableStream<Uint8Array>({
          async pull(out) {
            try {
              while(!signal.aborted){
                const event=await iterator.next();
                if(event.done){
                  out.enqueue(encoder.encode(compat.formatSSEDone()));
                  out.close();
                  return;
                }
                if(event.value.type==='error') throw Error('Inference failed');
                const chunk=compat.formatStreamChunk(event.value,responseId,model);
                if(!chunk)continue;
                if(!started){
                  out.enqueue(encoder.encode(compat.formatSSE(compat.formatFirstStreamChunk(responseId,model))));
                  started=true;
                }
                out.enqueue(encoder.encode(compat.formatSSE(chunk)));
                return;
              }
            } catch {
              controller.abort();
              out.error(new Error('Generation interrupted'));
              await iterator.return?.();
            }
          },
          async cancel(){controller.abort();await iterator.return?.()}
        });
        return new Response(stream,{headers:{'Content-Type':'text/event-stream','Cache-Control':'no-cache','X-Request-Id':id}});
      } catch {return fail(503)}
    }
  });
}
