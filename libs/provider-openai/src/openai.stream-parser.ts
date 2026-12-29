import type { UnifiedStreamEvent } from '@sirius/core';
import type { OpenAiChatChunk } from './openai.types.js';
import { mapFinishReason } from './openai.mapper.js';

/**
 * Parse an OpenAI SSE stream into a sequence of UnifiedStreamEvents.
 *
 * OpenAI streams use the standard SSE format:
 *   data: {"id":"...","choices":[{"delta":{"content":"Hi"},"finish_reason":null}]}
 *   ...
 *   data: [DONE]
 */
export async function* parseOpenAiStream(
  response: Response,
  options: { streamErrors?: boolean } = {},
): AsyncIterable<UnifiedStreamEvent> {
  const streamErrors = options.streamErrors === true;
  const body = response.body;
  if (!body) {
    yield { type: 'error', error: 'Response body is null' };
    return;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      // Keep the last (possibly incomplete) line in the buffer
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        yield* processLine(line, streamErrors);
      }
    }

    if (buffer.trim()) {
      yield* processLine(buffer, streamErrors);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function* processLine(line: string, streamErrors = false): Iterable<UnifiedStreamEvent> {
  const trimmed = line.trim();

  // Skip empty lines and comments
  if (!trimmed || trimmed.startsWith(':')) return;

  // Only process data lines
  if (!trimmed.startsWith('data: ')) return;

  const data = trimmed.slice(6); // Remove "data: " prefix

  // End-of-stream sentinel
  if (data === '[DONE]') {
    return;
  }

  let chunk: OpenAiChatChunk;
  try {
    chunk = JSON.parse(data);
  } catch {
    return; // Skip malformed JSON
  }

  // A provider can report a failure (such as exhausted credits) inside the stream.
  const failure = streamErrors
    ? (chunk as { error?: { code?: string } | null }).error
    : undefined;
  if (failure) {
    yield { type: 'error', error: `Upstream stream error: ${String(failure.code ?? 'unknown').slice(0, 80)}` };
    return;
  }

  const usageEvent = toUsageEvent(chunk);

  // include_usage sends usage in a final chunk with `choices: []`, and error
  // payloads have no `choices` key at all.
  const choice = chunk.choices?.[0];
  if (!choice) {
    if (usageEvent) yield usageEvent;
    return;
  }

  const { delta = {}, finish_reason } = choice;
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
    yield { type: 'reasoning_delta', delta: delta.reasoning_content };
  }

  // Content delta
  if (delta.content) {
    yield { type: 'content_delta', delta: delta.content };
  }

  // Tool call deltas
  if (delta.tool_calls) {
    for (const tc of delta.tool_calls) {
      yield {
        type: 'tool_call_delta',
        index: tc.index ?? 0,
        id: tc.id,
        name: tc.function?.name,
        argumentsDelta: tc.function?.arguments,
      };
    }
  }

  // Usage information (some models include it in the final chunk)
  if (usageEvent) yield usageEvent;

  // Finish reason
  if (finish_reason) {
    yield {
      type: 'done',
      finishReason: mapFinishReason(finish_reason),
    };
  }
}

function toUsageEvent(chunk: OpenAiChatChunk): UnifiedStreamEvent | null {
  if (!chunk.usage) return null;
  return {
    type: 'usage',
    usage: {
      cachedTokens: chunk.usage.prompt_tokens_details?.cached_tokens,
      reasoningTokens: chunk.usage.completion_tokens_details?.reasoning_tokens,
      inputTokens: chunk.usage.prompt_tokens,
      outputTokens: chunk.usage.completion_tokens,
      totalTokens: chunk.usage.total_tokens,
    },
  };
}
