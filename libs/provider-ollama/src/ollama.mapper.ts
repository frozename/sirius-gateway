import type {
  UnifiedAiRequest,
  UnifiedAiResponse,
  UnifiedContent,
  UnifiedEmbeddingRequest,
  UnifiedEmbeddingResponse,
  UnifiedFinishReason,
  UnifiedMessage,
} from '@sirius/core';
import { UnsupportedRequestError } from '@sirius/core';

import type {
  OllamaChatRequest,
  OllamaChatResponse,
  OllamaEmbedRequest,
  OllamaEmbedResponse,
  OllamaMessage,
} from './ollama.types.js';

// ── Unified -> Ollama ───────────────────────────────────────────────

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Ollama wants tool call arguments as an object, while unified tool calls
 * carry the client's JSON string. Empty, malformed or non-object strings
 * become {} so a bad client value cannot throw inside the retry loop (#21).
 */
function parseToolArguments(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isJsonObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const UNSUPPORTED_IMAGE_URL_MESSAGE =
  'The Ollama provider takes images inline only, as a data URL ' +
  '(data:<mime>;base64,<payload>) or a raw base64 payload; it does not fetch image URLs.';

/**
 * Percent-decodes a non-base64 data URL body to its bytes (RFC 2397).
 * Chunks are joined with Buffer.concat: spreading a long literal run into
 * push() overflows the call stack on bodies well under the request limit.
 */
function percentDecodeToBytes(body: string): Buffer {
  const chunks: Uint8Array[] = [];
  let literalStart = 0;
  const flushLiteral = (end: number) => {
    if (end > literalStart) chunks.push(Buffer.from(body.slice(literalStart, end), 'utf8'));
  };
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '%' || !/^[0-9a-f]{2}$/i.test(body.slice(i + 1, i + 3))) continue;
    flushLiteral(i);
    chunks.push(Uint8Array.of(Number.parseInt(body.slice(i + 1, i + 3), 16)));
    i += 2;
    literalStart = i + 1;
  }
  flushLiteral(body.length);
  return Buffer.concat(chunks);
}

/** Characters a raw base64 payload may hold (standard and URL-safe alphabets, CR/LF). */
const RAW_BASE64 = /^[A-Za-z0-9+/=_\r\n-]*$/;

/**
 * /api/chat takes raw base64 in `images` and never fetches a URL. Base64
 * data URLs lose their prefix (#86); other data URLs are encoded locally;
 * any other URL is refused here, before an upstream call (#87). Remote
 * images are refused rather than fetched: a gateway-side fetch of a
 * caller-chosen URL would need SSRF guards this repo does not have.
 * Surrounding whitespace is ignored. A value with no scheme passes through
 * as raw base64 only if every character could be base64, so a
 * protocol-relative URL (//host/path) is refused too.
 */
function toOllamaImage(rawImageUrl: string): string {
  const imageUrl = rawImageUrl.trim();
  const base64 = /^data:[^,]*;base64,/i.exec(imageUrl);
  if (base64) return imageUrl.slice(base64[0].length);

  if (/^data:/i.test(imageUrl)) {
    const comma = imageUrl.indexOf(',');
    if (comma === -1) {
      throw new UnsupportedRequestError(UNSUPPORTED_IMAGE_URL_MESSAGE, 'unsupported_image_url');
    }
    return percentDecodeToBytes(imageUrl.slice(comma + 1)).toString('base64');
  }

  if (!RAW_BASE64.test(imageUrl)) {
    throw new UnsupportedRequestError(UNSUPPORTED_IMAGE_URL_MESSAGE, 'unsupported_image_url');
  }

  return imageUrl;
}

function mapMessage(msg: UnifiedMessage): OllamaMessage {
  const content =
    typeof msg.content === 'string'
      ? msg.content
      : msg.content
          .filter((p) => p.type === 'text')
          .map((p) => p.text ?? '')
          .join('');

  const result: OllamaMessage = {
    role: msg.role,
    content,
  };

  // Pass images if present in multi-part content
  if (typeof msg.content !== 'string') {
    const images = msg.content
      .filter((p) => p.type === 'image_url' && p.imageUrl)
      .map((p) => toOllamaImage(p.imageUrl!));
    if (images.length > 0) result.images = images;
  }

  // Assistant turns that called tools must carry those calls, or the next
  // tool result answers a call the model cannot see (#21).
  if (msg.role === 'assistant' && msg.toolCalls?.length) {
    result.tool_calls = msg.toolCalls.map((tc) => ({
      function: {
        name: tc.function.name,
        arguments: parseToolArguments(tc.function.arguments),
      },
    }));
  }

  return result;
}

export function toOllamaRequest(unified: UnifiedAiRequest): OllamaChatRequest {
  const req: OllamaChatRequest = {
    model: unified.model,
    messages: unified.messages.map(mapMessage),
    stream: unified.stream,
  };

  // Map generation options
  const options: OllamaChatRequest['options'] = {};
  if (unified.temperature !== undefined) options.temperature = unified.temperature;
  if (unified.topP !== undefined) options.top_p = unified.topP;
  if (unified.maxTokens !== undefined) options.num_predict = unified.maxTokens;
  if (unified.stop) options.stop = unified.stop;

  if (Object.keys(options).length > 0) req.options = options;

  if (unified.tools?.length) {
    req.tools = unified.tools.map((t) => ({
      type: 'function' as const,
      function: {
        name: t.function.name,
        description: t.function.description ?? '',
        parameters: t.function.parameters ?? {},
      },
    }));
  }

  return req;
}

// ── Ollama -> Unified ───────────────────────────────────────────────

/**
 * Ollama's final /api/chat message says why generation ended in
 * `done_reason`. Tool calls win; only 'length' is surfaced, and any other
 * or missing value (older Ollama builds omit it) stays 'stop' (#14).
 */
export function mapOllamaFinishReason(
  hasToolCalls: boolean,
  doneReason: string | undefined,
): UnifiedFinishReason {
  if (hasToolCalls) return 'tool_calls';
  if (doneReason === 'length') return 'length';
  return 'stop';
}

export function fromOllamaResponse(
  raw: OllamaChatResponse,
  provider: string,
  latencyMs: number,
): UnifiedAiResponse {
  const content: UnifiedContent[] = [];

  if (raw.message.content) {
    content.push({ type: 'text', text: raw.message.content });
  }

  if (raw.message.tool_calls) {
    for (const tc of raw.message.tool_calls) {
      content.push({
        type: 'tool_call',
        toolCall: {
          id: `tc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          type: 'function',
          function: {
            name: tc.function.name,
            arguments: JSON.stringify(tc.function.arguments),
          },
        },
      });
    }
  }

  const finishReason = mapOllamaFinishReason(
    Boolean(raw.message.tool_calls?.length),
    raw.done_reason,
  );

  return {
    id: `ollama-${Date.now()}`,
    model: raw.model,
    provider,
    content,
    finishReason,
    usage: {
      inputTokens: raw.prompt_eval_count ?? 0,
      outputTokens: raw.eval_count ?? 0,
      totalTokens: (raw.prompt_eval_count ?? 0) + (raw.eval_count ?? 0),
    },
    latencyMs,
  };
}

// ── Embeddings ──────────────────────────────────────────────────────

export function toOllamaEmbedRequest(
  unified: UnifiedEmbeddingRequest,
): OllamaEmbedRequest {
  return {
    model: unified.model,
    input: unified.input,
  };
}

export function fromOllamaEmbedResponse(
  raw: OllamaEmbedResponse,
  provider: string,
  latencyMs: number,
): UnifiedEmbeddingResponse {
  return {
    id: `ollama-emb-${Date.now()}`,
    model: raw.model,
    provider,
    embeddings: raw.embeddings,
    usage: {
      inputTokens: raw.prompt_eval_count ?? 0,
      outputTokens: 0,
      totalTokens: raw.prompt_eval_count ?? 0,
    },
    latencyMs,
  };
}
