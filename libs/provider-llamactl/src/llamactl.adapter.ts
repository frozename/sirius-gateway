import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { nova } from '@sirius/core';
import type {
  UnifiedAiRequest as SiriusReq,
  UnifiedAiResponse as SiriusRes,
  UnifiedContent as SiriusContent,
  UnifiedStreamEvent as SiriusStreamEvent,
  UnifiedEmbeddingRequest as SiriusEmbReq,
  UnifiedEmbeddingResponse as SiriusEmbRes,
  UnifiedTool as SiriusTool,
  UnifiedResponseFormat as SiriusResponseFormat,
  ModelInfo as SiriusModelInfo,
  ProviderHealth as SiriusHealth,
  AiProvider,
  UsageObservationCarrier,
} from '@sirius/core';

/**
 * Sirius adapter wrapping ONE llamactl agent node. An llamactl node's
 * `/v1` surface is OpenAI-compatible, so under the hood this delegates
 * to `nova.createOpenAICompatProvider` and translates nova's
 * wire-compat response shape into sirius's legacy `UnifiedAiResponse`
 * on the boundary — non-invasive, keeps the existing
 * `GatewayService` + controllers unchanged while sirius migrates
 * off its legacy types.
 *
 * One adapter per llamactl node; the module registers N instances
 * named `llamactl-<nodeName>` so each node shows up in sirius's
 * provider catalog independently.
 */
@Injectable()
export class LlamactlAdapter implements AiProvider {
  readonly name: string;
  private readonly nova: nova.AiProvider;
  /**
   * Per-call usage observations keyed by nova attempt id. nova's
   * `onUsageObservation` fires inside the awaited upstream call; the
   * call site then takes (and deletes) its own entry so concurrent
   * calls and policy retries never cross-attribute counts.
   */
  private readonly observations = new Map<string, nova.UsageObservationV1>();

  constructor(opts: {
    nodeName: string;
    baseUrl: string;
    apiKey: string;
    displayName?: string;
  }) {
    this.name = `llamactl-${opts.nodeName}`;
    this.nova = nova.createOpenAICompatProvider({
      name: this.name,
      displayName: opts.displayName ?? `llamactl node ${opts.nodeName}`,
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      onUsageObservation: (snapshot) => {
        // Stream attempts carry no attempt_id — nothing to key them
        // by, so they are dropped rather than misattributed.
        if (snapshot.attempt_id) {
          this.observations.set(snapshot.attempt_id, snapshot.observation);
        }
      },
    });
  }

  async createResponse(
    request: SiriusReq,
    context?: nova.ProviderExecutionContext,
  ): Promise<SiriusRes & UsageObservationCarrier> {
    const novaReq = siriusRequestToNova(request);
    const attemptId = context?.attemptId ?? randomUUID();
    try {
      const novaRes = await this.nova.createResponse(
        novaReq,
        executionContext(context, request.requestId, attemptId),
      );
      const res = novaResponseToSirius(novaRes, this.name);
      const observation = this.observations.get(attemptId);
      return observation
        ? { ...res, metadata: { usageObservation: observation } }
        : res;
    } finally {
      this.observations.delete(attemptId);
    }
  }

  async *streamResponse(
    request: SiriusReq,
    signal?: AbortSignal,
  ): AsyncIterable<SiriusStreamEvent> {
    const novaReq = siriusRequestToNova(request);
    const stream = this.nova.streamResponse?.(novaReq, signal);
    if (!stream) {
      yield {
        type: 'error',
        error: `${this.name}: upstream does not support streaming`,
        code: 'stream_unsupported',
      };
      return;
    }
    const translate = novaStreamTranslator();
    let errorYielded = false;
    try {
      for await (const ev of stream) {
        if (ev.type === 'error') {
          errorYielded = true;
          yield novaStreamErrorToSirius(ev);
          return;
        }
        if (ev.type === 'done') {
          // Truncation must surface as an error, never as a successful
          // finish — only an upstream-signalled completion maps to
          // sirius `done`.
          if (ev.completion === 'upstream') {
            yield { type: 'done', finishReason: ev.finish_reason ?? 'stop' };
          } else if (!errorYielded) {
            yield upstreamEof();
          }
          return;
        }
        for (const translated of translate(ev)) yield translated;
      }
      // The iterable ended with no terminal event — same truncation
      // signature as an `eof` completion.
      if (!errorYielded) yield upstreamEof();
    } catch (err) {
      // A mid-stream transport failure arrives here as a throw; it
      // must become an error EVENT — the policy retries thrown errors
      // and a retry would re-emit the partial output upstream of it.
      if (!errorYielded) {
        yield {
          type: 'error',
          error: err instanceof Error ? err.message : String(err),
          code: 'upstream_eof',
        };
      }
    }
  }

  async createEmbeddings(
    request: SiriusEmbReq,
    context?: nova.ProviderExecutionContext,
  ): Promise<SiriusEmbRes & UsageObservationCarrier> {
    if (!this.nova.createEmbeddings) {
      throw new Error(`${this.name}: embeddings not supported`);
    }
    const novaReq: nova.UnifiedEmbeddingRequest = {
      model: request.model,
      input: request.input,
      ...(request.dimensions !== undefined ? { dimensions: request.dimensions } : {}),
      ...(request.user !== undefined ? { user: request.user } : {}),
    };
    const attemptId = context?.attemptId ?? randomUUID();
    try {
      const res = await this.nova.createEmbeddings(
        novaReq,
        executionContext(context, request.requestId, attemptId),
      );
      const observation = this.observations.get(attemptId);
      const started = Date.now();
      const embeddings: number[][] = res.data.map((row) =>
        Array.isArray(row.embedding) ? (row.embedding as number[]) : [],
      );
      return {
        id: `emb-${started}`,
        model: res.model,
        provider: this.name,
        embeddings,
        usage: {
          inputTokens: res.usage?.prompt_tokens ?? 0,
          outputTokens: 0,
          totalTokens: res.usage?.total_tokens ?? 0,
        },
        latencyMs: res.latencyMs ?? 0,
        ...(observation ? { metadata: { usageObservation: observation } } : {}),
      };
    } finally {
      this.observations.delete(attemptId);
    }
  }

  async listModels(): Promise<SiriusModelInfo[]> {
    if (!this.nova.listModels) return [];
    const models = await this.nova.listModels();
    return models.map((m) => ({
      id: m.id,
      provider: this.name,
      ...(m.created !== undefined ? { created: m.created } : {}),
      ...(m.owned_by !== undefined ? { ownedBy: m.owned_by } : {}),
    }));
  }

  async healthCheck(): Promise<SiriusHealth> {
    if (!this.nova.healthCheck) {
      return {
        provider: this.name,
        status: 'healthy',
        lastChecked: new Date(),
      };
    }
    const h = await this.nova.healthCheck();
    return {
      provider: this.name,
      // sirius enum lacks `unknown`; treat it as degraded until we
      // know for sure. `unhealthy` maps to sirius's `down`.
      status:
        h.state === 'healthy'
          ? 'healthy'
          : h.state === 'degraded'
            ? 'degraded'
            : h.state === 'unhealthy'
              ? 'down'
              : 'degraded',
      ...(h.latencyMs != null ? { latencyMs: h.latencyMs } : {}),
      lastChecked: new Date(h.lastChecked),
      ...(h.error ? { error: h.error } : {}),
    };
  }
}

// ---- sirius ↔ nova translators ---------------------------------------

/**
 * Forward the caller's execution context into the nova call, filling
 * in the per-attempt identity sirius owns: `attemptId` identifies this
 * call within a retried logical request (and keys the observation
 * map); `requestId` falls back to the sirius request's own id.
 */
function executionContext(
  context: nova.ProviderExecutionContext | undefined,
  requestId: string | undefined,
  attemptId: string,
): nova.ProviderExecutionContext {
  const rid = context?.requestId ?? requestId;
  return {
    ...(context?.signal ? { signal: context.signal } : {}),
    ...(context?.deadline !== undefined ? { deadline: context.deadline } : {}),
    ...(rid ? { requestId: rid } : {}),
    attemptId,
  };
}

function upstreamEof(): SiriusStreamEvent {
  return {
    type: 'error',
    error: 'upstream stream ended without a completion signal',
    code: 'upstream_eof',
  };
}

function siriusRequestToNova(req: SiriusReq): nova.UnifiedAiRequest {
  return {
    model: req.model,
    messages: req.messages.map((m) => ({
      role: (m.role === 'tool' ? 'tool' : m.role) as nova.Role,
      content: typeof m.content === 'string' ? m.content : translateContent(m.content),
      ...(m.name !== undefined ? { name: m.name } : {}),
      ...(m.toolCallId !== undefined ? { tool_call_id: m.toolCallId } : {}),
      ...(m.toolCalls
        ? {
            tool_calls: m.toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function' as const,
              function: tc.function,
            })),
          }
        : {}),
    })),
    stream: req.stream,
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.topP !== undefined ? { top_p: req.topP } : {}),
    ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
    ...(req.stop !== undefined ? { stop: req.stop } : {}),
    ...(req.user !== undefined ? { user: req.user } : {}),
    ...(req.tools?.length ? { tools: req.tools.map(toolToNova) } : {}),
    ...(req.toolChoice !== undefined ? { tool_choice: req.toolChoice } : {}),
    ...(req.responseFormat
      ? { response_format: responseFormatToNova(req.responseFormat) }
      : {}),
  };
}

function toolToNova(tool: SiriusTool): nova.Tool {
  const fn = tool.function;
  return {
    type: 'function',
    function: {
      name: fn.name,
      ...(fn.description !== undefined ? { description: fn.description } : {}),
      ...(fn.parameters !== undefined ? { parameters: fn.parameters } : {}),
      ...(fn.strict !== undefined ? { strict: fn.strict } : {}),
    },
  };
}

function responseFormatToNova(format: SiriusResponseFormat): nova.ResponseFormat {
  if (format.type === 'json_schema' && format.jsonSchema) {
    const { name, schema, strict } = format.jsonSchema;
    return {
      type: 'json_schema',
      json_schema: { name, schema, ...(strict !== undefined ? { strict } : {}) },
    };
  }
  // A json_schema format without a schema goes on as its bare type, as the
  // OpenAI adapter sends it, so the upstream rejects it rather than the
  // reply quietly falling back to free text.
  return { type: format.type } as nova.ResponseFormat;
}

function translateContent(
  parts: Array<{ type: string; text?: string; imageUrl?: string; detail?: 'auto' | 'low' | 'high' }>,
): nova.ContentBlock[] {
  return parts.map((p) => {
    if (p.type === 'text') {
      return { type: 'text', text: p.text ?? '' };
    }
    // image_url — sirius uses flat, nova uses nested OpenAI shape.
    return {
      type: 'image_url',
      image_url: {
        url: p.imageUrl ?? '',
        ...(p.detail ? { detail: p.detail } : {}),
      },
    };
  });
}

function novaResponseToSirius(res: nova.UnifiedAiResponse, providerName: string): SiriusRes {
  const choice = res.choices[0];
  return {
    id: res.id,
    model: res.model,
    provider: providerName,
    content: novaMessageToContent(choice?.message),
    finishReason: (choice?.finish_reason ?? 'stop') as SiriusRes['finishReason'],
    usage: {
      inputTokens: res.usage?.prompt_tokens ?? 0,
      outputTokens: res.usage?.completion_tokens ?? 0,
      totalTokens: res.usage?.total_tokens ?? 0,
    },
    latencyMs: res.latencyMs ?? 0,
  };
}

/**
 * The reply text, when there is any, then one tool_call item per call in
 * reply order: the content the OpenAI adapter builds from the same wire
 * message.
 */
function novaMessageToContent(message: nova.ChatMessage | undefined): SiriusContent[] {
  const content: SiriusContent[] = [];
  const text =
    typeof message?.content === 'string'
      ? message.content
      : (message?.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join('');
  if (text) content.push({ type: 'text', text });
  for (const tc of message?.tool_calls ?? []) {
    content.push({
      type: 'tool_call',
      toolCall: {
        id: tc.id,
        type: 'function',
        function: { name: tc.function.name, arguments: tc.function.arguments },
      },
    });
  }
  return content;
}

function novaStreamErrorToSirius(
  ev: Extract<nova.UnifiedStreamEvent, { type: 'error' }>,
): SiriusStreamEvent {
  return {
    type: 'error',
    error: ev.error.message,
    ...(ev.error.code ? { code: ev.error.code } : {}),
  };
}

/**
 * Translator for one stream's content and tool-call events. sirius groups
 * streamed tool calls by index, so the index must name one call for the
 * whole stream: an indexed delta keeps its index, and a complete call
 * without one (a whole call inside a chunk, or a nova `tool_call` event)
 * takes the next index no earlier call has used. Only the first choice is
 * read, as for content.
 */
function novaStreamTranslator(): (
  ev: Extract<nova.UnifiedStreamEvent, { type: 'chunk' | 'tool_call' }>,
) => SiriusStreamEvent[] {
  let nextIndex = 0;
  const toolCallDelta = (
    index: number | null | undefined,
    id: string | undefined,
    name: string | undefined,
    args: string | undefined,
  ): SiriusStreamEvent => {
    const slot = index ?? nextIndex;
    nextIndex = Math.max(nextIndex, slot + 1);
    return {
      type: 'tool_call_delta',
      index: slot,
      ...(id !== undefined ? { id } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(args !== undefined ? { argumentsDelta: args } : {}),
    };
  };
  return (ev) => {
    if (ev.type === 'tool_call') {
      if ((ev.choiceIndex ?? 0) !== 0) return [];
      const { id, function: fn } = ev.toolCall;
      return [toolCallDelta(undefined, id, fn.name, fn.arguments)];
    }
    const delta = ev.chunk.choices[0]?.delta;
    const out: SiriusStreamEvent[] = [];
    if (typeof delta?.content === 'string' && delta.content.length > 0) {
      out.push({ type: 'content_delta', delta: delta.content });
    }
    for (const tc of delta?.tool_calls ?? []) {
      const index = 'index' in tc ? tc.index : undefined;
      out.push(toolCallDelta(index, tc.id, tc.function?.name, tc.function?.arguments));
    }
    return out;
  };
}
