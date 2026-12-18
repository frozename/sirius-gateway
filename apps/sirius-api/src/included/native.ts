import { segmentScoped, WIRE_CAP_BYTES } from './scoped';
import { z } from 'zod';
import { cost } from '@sirius/policy/credits/pricing';
import type { Client } from './config';

const text = z.string().min(1);
const effort = z.enum(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
const common = { model: text, stream: z.boolean().optional() };
const responses = z.strictObject({
  ...common,
  input: z.union([text, z.array(z.unknown()).min(1)]),
  instructions: text.optional(),
  store: z.literal(false).default(false),
  max_output_tokens: z.int().min(16).optional(),
  reasoning: z
    .strictObject({ effort, summary: z.enum(['auto', 'concise', 'detailed']).optional() })
    .optional(),
  include: z.array(z.literal('reasoning.encrypted_content')).optional(),
  tools: z.array(z.object({ type: z.literal('function'), name: text }).passthrough()).optional(),
  parallel_tool_calls: z.boolean().optional(),
  tool_choice: z.enum(['auto', 'none', 'required']).optional(),
  text: z
    .object({
      format: z
        .object({ type: z.enum(['text', 'json_schema']) })
        .passthrough()
        .optional(),
    })
    .passthrough()
    .optional(),
  prompt_cache_key: text.optional(),
  service_tier: z.literal('default').optional(),
});
const messages = z.strictObject({
  ...common,
  messages: z
    .array(
      z
        .object({
          role: z.enum(['user', 'assistant']),
          content: z.union([text, z.array(z.unknown())]),
        })
        .strict(),
    )
    .min(1),
  system: z.union([text, z.array(z.unknown())]).optional(),
  max_tokens: z.int().positive(),
  thinking: z.strictObject({ type: z.enum(['adaptive', 'disabled']) }).optional(),
  output_config: z
    .object({
      effort: effort.optional(),
      format: z
        .object({ type: z.literal('json_schema') })
        .passthrough()
        .optional(),
    })
    .strict()
    .optional(),
  tools: z
    .array(
      z
        .object({
          name: text,
          input_schema: z.object({}).passthrough(),
          type: z.literal('custom').optional(),
        })
        .passthrough(),
    )
    .optional(),
  tool_choice: z
    .object({ type: z.enum(['auto', 'none', 'any', 'tool']) })
    .passthrough()
    .optional(),
  cache_control: z
    .strictObject({ type: z.literal('ephemeral'), ttl: z.literal('5m').optional() })
    .optional(),
});
function validBlocks(raw: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (!raw || typeof raw !== 'object') return true;
  const item = raw as Record<string, unknown>;
  if (
    typeof item.type === 'string' &&
    /image|audio|video|file|document|reference|computer|web_search|mcp|container|server_tool/.test(
      item.type,
    )
  )
    return false;
  if (
    item.cache_control &&
    !z
      .strictObject({ type: z.literal('ephemeral'), ttl: z.literal('5m').optional() })
      .safeParse(item.cache_control).success
  )
    return false;
  return Object.values(raw).every((v) => validBlocks(v, depth + 1));
}

export function prepare(model: string, body: unknown, client: Client) {
  if (!validBlocks(body)) throw Error('unsupported content');
  const openai = model.startsWith('gpt-');
  const parsed = openai ? responses.parse(body) : messages.parse(body);
  if (parsed.tools?.length && !client.allowFunctions) throw Error('functions unavailable');
  const max =
    'max_tokens' in parsed ? parsed.max_tokens : (parsed.max_output_tokens ?? client.maxOutput);
  if (max > client.maxOutput) throw Error('output limit');
  if (model === 'gpt-6.2-sol' && 'reasoning' in parsed && parsed.reasoning?.effort === 'none')
    throw Error('unsupported effort');
  const wire = { ...parsed, model, ...(openai ? { max_output_tokens: max } : {}) };
  const serialized = JSON.stringify(
    client.classification === 'project-source' && !client.agentic
      ? segmentScoped(model, wire)
      : wire,
  );
  // The upstream model id replaces the public alias, so the final wire can be
  // larger than the cap agentic admission measured before substitution;
  // enforce the cap here, on the exact bytes, before the ledger reserves.
  if (client.agentic && Buffer.byteLength(serialized, 'utf8') > WIRE_CAP_BYTES)
    throw Error('wire cap');
  return {
    wire: serialized,
    max,
    stream: parsed.stream === true,
  };
}

type Obj = Record<string, unknown>;
function record(value: unknown): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error('invalid upstream shape');
  return value as Obj;
}

export class Observation {
  private usage: Obj | undefined;
  private finished = false;
  private updated = false;
  private decoder = new TextDecoder('utf-8', { fatal: true });
  private tail = '';
  constructor(
    private model: string,
    private max: number,
  ) {}
  private validate(body: Obj) {
    if (
      body.model !== this.model ||
      typeof body.id !== 'string' ||
      !body.id ||
      (body.service_tier !== undefined &&
        body.service_tier !== 'default' &&
        body.service_tier !== 'standard')
    )
      throw Error('upstream mismatch');
    this.usage = record(body.usage);
  }
  json(raw: unknown) {
    const body = record(raw);
    this.validate(body);
    this.finished = this.model.startsWith('gpt-')
      ? body.status === 'completed' || body.status === 'incomplete'
      : typeof body.stop_reason === 'string';
  }
  private frame(raw: string) {
    const data = raw
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n');
    if (!data || data === '[DONE]') return;
    const e = record(JSON.parse(data));
    if (this.finished || e.type === 'error' || e.type === 'response.failed')
      throw Error('invalid stream');
    if (this.model.startsWith('gpt-')) {
      if (e.type === 'response.completed' || e.type === 'response.incomplete') {
        this.json(e.response);
        if (!this.finished) throw Error('invalid finish');
      }
    } else if (e.type === 'message_start') {
      if (this.usage) throw Error('duplicate start');
      this.validate(record(e.message));
    } else if (e.type === 'message_delta') {
      const u = record(e.usage);
      if (
        !this.usage ||
        typeof u.output_tokens !== 'number' ||
        u.output_tokens < Number(this.usage.output_tokens)
      )
        throw Error('invalid delta');
      for (const field of [
        'input_tokens',
        'cache_read_input_tokens',
        'cache_creation_input_tokens',
      ]) {
        if (field in u && u[field] !== this.usage[field]) throw Error('contradictory input usage');
      }
      if (this.updated) throw Error('duplicate stop');
      this.usage = { ...this.usage, ...u };
      this.updated = typeof record(e.delta).stop_reason === 'string';
    } else if (e.type === 'message_stop') {
      if (!this.updated) throw Error('missing usage');
      this.finished = true;
    }
  }
  get terminal() {
    return this.finished;
  }
  feed(bytes: Uint8Array) {
    this.tail += this.decoder.decode(bytes, { stream: true });
    const frames = this.tail.split(/\r?\n\r?\n/);
    this.tail = frames.pop()!;
    if (this.tail.length > 1048576) throw Error('frame too large');
    for (const frame of frames) this.frame(frame);
  }
  settledCost() {
    if (!this.finished || !this.usage || Number(this.usage.output_tokens) > this.max)
      throw Error('incomplete usage');
    return cost(this.model, this.usage);
  }
  finish() {
    if ((this.tail + this.decoder.decode()).trim()) throw Error('incomplete usage');
    return this.settledCost();
  }
}
