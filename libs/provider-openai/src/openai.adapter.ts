import { Injectable, Logger } from '@nestjs/common';
import type {
  AiProvider,
  ModelInfo,
  ProviderHealth,
  UnifiedAiRequest,
  UnifiedAiResponse,
  UnifiedEmbeddingRequest,
  UnifiedEmbeddingResponse,
  UnifiedStreamEvent,
} from '@sirius/core';
import { onlyModel } from '@sirius/core';
import type { ProviderExecutionContext } from '@nova/contracts';

import {
  fromOpenAiEmbeddingResponse,
  fromOpenAiResponse,
  toOpenAiEmbeddingRequest,
  toOpenAiRequest,
} from './openai.mapper.js';
import { parseOpenAiStream } from './openai.stream-parser.js';
import type {
  OpenAiChatResponse,
  OpenAiEmbeddingResponse,
  OpenAiModelList,
} from './openai.types.js';

/** A model a provider entry serves, with what it can do. */
export interface ServedModel {
  id: string;
  /** Tool calls, JSON mode, seed and reasoning replay. */
  tools: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface OpenAiAdapterOptions {
  /** Provider name; defaults to 'openai'. */
  name?: string;
  /** When set, only these models are listed, and the stream reports upstream error frames. */
  models?: readonly ServedModel[];
}

@Injectable()
export class OpenAiAdapter implements AiProvider {
  readonly name: string;
  private readonly logger = new Logger(OpenAiAdapter.name);
  private readonly served?: ReadonlyMap<string, ServedModel>;

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string = 'https://api.openai.com',
    options: OpenAiAdapterOptions = {},
  ) {
    this.name = options.name ?? 'openai';
    if (options.models) this.served = new Map(options.models.map((m) => [m.id, m]));
  }

  private agentic(model: string): boolean {
    if (this.served?.get(model)?.tools === true) return true;
    const only = onlyModel();
    return only !== undefined && only.provider === this.name && only.model === model;
  }

  /** True when a listed model is the only model and this provider serves it. */
  private isOnlyModel(m: ModelInfo): boolean {
    const only = onlyModel();
    return (
      only !== undefined &&
      only.provider === this.name &&
      only.model === m.id &&
      (only.ownedBy === undefined || m.ownedBy === only.ownedBy)
    );
  }

  private get localSplash(): boolean {
    if (process.env.SIRIUS_QWEN_SPLASH !== '1') return false;
    const url = new URL(this.baseUrl);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1';
  }

  /** Returns true if an API key has been configured. */
  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  // ── Chat completion (non-streaming) ─────────────────────────────

  async createResponse(
    request: UnifiedAiRequest,
    context?: ProviderExecutionContext,
  ): Promise<UnifiedAiResponse> {
    const agentic = this.agentic(request.model);
    const openAiRequest = toOpenAiRequest({ ...request, stream: false }, this.localSplash, agentic);
    const start = Date.now();

    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(openAiRequest),
      ...(this.localSplash ? { redirect: 'error' as const } : {}),
      signal: context?.signal,
    });

    if (!res.ok) {
      const error = await res
        .json()
        .catch(() => ({ error: { message: res.statusText } }));
      throw new Error(
        `OpenAI API error ${res.status}: ${(error as Record<string, Record<string, string>>)?.error?.message ?? res.statusText}`,
      );
    }

    const raw = (await res.json()) as OpenAiChatResponse;
    return fromOpenAiResponse(raw, this.name, Date.now() - start, agentic);
  }

  // ── Chat completion (streaming) ─────────────────────────────────

  async *streamResponse(
    request: UnifiedAiRequest,
    signal?: AbortSignal,
  ): AsyncIterable<UnifiedStreamEvent> {
    const openAiRequest = toOpenAiRequest(
      { ...request, stream: true },
      this.localSplash,
      this.agentic(request.model),
    );

    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(openAiRequest),
      ...(this.localSplash ? { redirect: 'error' as const } : {}),
      signal,
    });

    if (!res.ok) {
      const error = await res
        .json()
        .catch(() => ({ error: { message: res.statusText } }));
      yield {
        type: 'error',
        error: `OpenAI API error ${res.status}: ${(error as Record<string, Record<string, string>>)?.error?.message ?? res.statusText}`,
      };
      return;
    }

    yield* parseOpenAiStream(res, { streamErrors: this.served !== undefined });
  }

  // ── Embeddings ──────────────────────────────────────────────────

  async createEmbeddings(
    request: UnifiedEmbeddingRequest,
    context?: ProviderExecutionContext,
  ): Promise<UnifiedEmbeddingResponse> {
    const embeddingRequest = toOpenAiEmbeddingRequest(request);
    const start = Date.now();

    const res = await fetch(`${this.baseUrl}/v1/embeddings`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(embeddingRequest),
      signal: context?.signal,
    });

    if (!res.ok) {
      const error = await res
        .json()
        .catch(() => ({ error: { message: res.statusText } }));
      throw new Error(
        `OpenAI Embeddings API error ${res.status}: ${(error as Record<string, Record<string, string>>)?.error?.message ?? res.statusText}`,
      );
    }

    const raw = (await res.json()) as OpenAiEmbeddingResponse;
    return fromOpenAiEmbeddingResponse(raw, this.name, Date.now() - start);
  }

  // ── Models ──────────────────────────────────────────────────────

  async listModels(): Promise<ModelInfo[]> {
    const res = await fetch(`${this.baseUrl}/v1/models`, {
      method: 'GET',
      headers: this.headers(),
      // A hung listing must not hold up the gateway; chat requests have their own limits.
      ...(this.served ? { signal: AbortSignal.timeout(10_000) } : {}),
    });

    if (!res.ok) {
      const error = await res
        .json()
        .catch(() => ({ error: { message: res.statusText } }));
      throw new Error(
        `OpenAI Models API error ${res.status}: ${(error as Record<string, Record<string, string>>)?.error?.message ?? res.statusText}`,
      );
    }

    const raw = (await res.json()) as OpenAiModelList;
    const listed = raw.data.map((m): ModelInfo => ({
      id: m.id,
      provider: this.name,
      created: m.created,
      ownedBy: m.owned_by,
      ...(m.max_model_len && Number.isSafeInteger(m.max_model_len) && m.max_model_len > 0
        ? { contextWindow: m.max_model_len }
        : {}),
    }));
    const marked = listed.map((m) => (this.isOnlyModel(m) ? { ...m, agentic: true } : m));
    const served = this.served;
    if (!served) return marked;
    // Only the configured models, and only while the upstream still offers them.
    return marked.flatMap((m) => {
      const s = served.get(m.id);
      if (!s) return [];
      return [{
        ...m,
        exactId: true,
        ...(s.tools ? { agentic: true } : {}),
        ...(s.contextWindow ? { contextWindow: s.contextWindow } : {}),
        ...(s.maxOutputTokens ? { maxOutputTokens: s.maxOutputTokens } : {}),
      }];
    });
  }

  // ── Health ──────────────────────────────────────────────────────

  async healthCheck(): Promise<ProviderHealth> {
    const start = Date.now();
    try {
      await this.listModels();
      return {
        provider: this.name,
        status: 'healthy',
        latencyMs: Date.now() - start,
        lastChecked: new Date(),
      };
    } catch (err) {
      this.logger.error('OpenAI health-check failed', err);
      return {
        provider: this.name,
        status: 'down',
        latencyMs: Date.now() - start,
        lastChecked: new Date(),
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
  }
}
