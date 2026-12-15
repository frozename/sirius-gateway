import { z } from 'zod';

const cache = z
  .strictObject({ type: z.literal('ephemeral'), ttl: z.literal('5m').optional() })
  .optional();
const block = (type: 'input_text' | 'text') =>
  z.strictObject({
    type: z.literal(type),
    text: z.string().min(1).max(96000),
    cache_control: cache,
  });
const user = (type: 'input_text' | 'text') =>
  z.strictObject({ role: z.literal('user'), content: z.tuple([block(type)]) });
const common = { model: z.string(), project: z.string(), stream: z.literal(true) };
const openai = z.strictObject({
  ...common,
  store: z.literal(false),
  max_output_tokens: z.int().positive(),
  input: z.tuple([
    z.strictObject({ role: z.literal('system'), content: z.string() }),
    user('input_text'),
  ]),
});
const anthropic = z.strictObject({
  ...common,
  max_tokens: z.int().positive(),
  system: z.tuple([block('text')]),
  messages: z.tuple([user('text')]),
});

const SECRET =
  /-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\bBearer\s+\S{12,}|(?:password|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s]{8,}/i;

// These seats consume only the explicit handoff. Pi's system context may
// contain checkout paths and automatically loaded repository instructions.
export function scopedBody(route: 'responses' | 'messages', raw: unknown, projects: string[]) {
  const body = route === 'responses' ? openai.parse(raw) : anthropic.parse(raw);
  const text = ('input' in body ? body.input[1] : body.messages[0]).content[0].text;
  if (!projects.includes(body.project) || SECRET.test(text)) throw Error('unapproved context');
  const system =
    'Use only the explicit engineering task. Return the requested result as text. No tool access. Never claim to have executed tests or edited files.';
  const { project, ...wire } = body;
  if ('input' in wire) wire.input[0].content = system;
  else wire.system[0].text = system;
  return { project, wire };
}

const toolText = (type: 'input_text' | 'output_text') =>
  z.strictObject({ type: z.literal(type), text: z.string().min(1).max(96000) });
const toolName = z.string().min(1).max(128);
const callId = z.string().min(1).max(128);
const aBlock = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('text'),
    text: z.string().min(1).max(96000),
    cache_control: cache,
  }),
  z.strictObject({
    type: z.literal('tool_use'),
    id: callId,
    name: toolName,
    input: z.record(z.string(), z.unknown()),
    cache_control: cache,
  }),
  z.strictObject({
    type: z.literal('tool_result'),
    tool_use_id: callId,
    content: z.union([
      z.string().max(96000),
      z
        .array(z.strictObject({ type: z.literal('text'), text: z.string().max(96000) }))
        .min(1)
        .max(32),
    ]),
    is_error: z.boolean().optional(),
    cache_control: cache,
  }),
]);
const anthropicAgentic = z
  .strictObject({
    ...common,
    max_tokens: z.int().positive(),
    system: z.tuple([block('text')]),
    messages: z
      .array(
        z.strictObject({
          role: z.enum(['user', 'assistant']),
          content: z.array(aBlock).min(1).max(32),
        }),
      )
      .min(1)
      .max(256),
    tools: z
      .array(
        z.strictObject({
          name: toolName,
          description: z.string().max(8192).optional(),
          eager_input_streaming: z.boolean().optional(),
          input_schema: z.object({}).passthrough(),
          cache_control: cache,
        }),
      )
      .min(1)
      .max(32)
      .optional(),
    tool_choice: z.strictObject({ type: z.enum(['auto', 'none']) }).optional(),
  })
  .superRefine((body, ctx) => {
    const list = body.messages;
    if (list[0]!.role !== 'user' || list.at(-1)!.role !== 'user')
      ctx.addIssue({ code: 'custom', message: 'user boundary' });
    const ids = new Set<string>();
    for (const [i, msg] of list.entries()) {
      for (const b of msg.content)
        if (b.type === 'tool_use' && !ids.add(b.id))
          ctx.addIssue({ code: 'custom', message: 'duplicate call' });
      if (i > 0 && msg.role === list[i - 1]!.role)
        ctx.addIssue({ code: 'custom', message: 'alternating roles' });
      const calls = msg.role === 'assistant' ? msg.content.filter((b) => b.type === 'tool_use') : [];
      const results = msg.role === 'user' ? msg.content.filter((b) => b.type === 'tool_result') : [];
      if (
        msg.content.some(
          (b) =>
            (b.type === 'tool_use' && msg.role !== 'assistant') ||
            (b.type === 'tool_result' && msg.role !== 'user'),
        )
      )
        ctx.addIssue({ code: 'custom', message: 'misplaced block' });
      for (const b of calls) {
        const next = list[i + 1];
        if (
          b.type === 'tool_use' &&
          (!next ||
            next.role !== 'user' ||
            !next.content.some((r) => r.type === 'tool_result' && r.tool_use_id === b.id))
        )
          ctx.addIssue({ code: 'custom', message: 'unanswered call' });
      }
      for (const b of results) {
        const prev = list[i - 1];
        if (
          b.type === 'tool_result' &&
          (!prev ||
            prev.role !== 'assistant' ||
            !prev.content.some((u) => u.type === 'tool_use' && u.id === b.tool_use_id))
        )
          ctx.addIssue({ code: 'custom', message: 'orphan result' });
      }
    }
  });
const oItem = z.union([
  z.strictObject({
    role: z.literal('user'),
    content: z.array(toolText('input_text')).min(1).max(32),
  }),
  z.strictObject({
    type: z.literal('message'),
    role: z.literal('assistant'),
    content: z
      .array(
        z.strictObject({
          type: z.literal('output_text'),
          text: z.string().max(96000),
          annotations: z.array(z.unknown()).max(16).optional(),
        }),
      )
      .min(1)
      .max(32),
    id: z.string().min(1).max(128).optional(),
    status: z.literal('completed').optional(),
    phase: z.string().max(64).optional(),
  }),
  z.strictObject({
    type: z.literal('function_call'),
    id: z.string().min(1).max(128).optional(),
    call_id: callId,
    name: toolName,
    arguments: z.string().max(96000),
  }),
  z.strictObject({
    type: z.literal('function_call_output'),
    call_id: callId,
    output: z.union([z.string().max(96000), z.array(toolText('input_text')).min(1).max(32)]),
  }),
]);
const openaiAgentic = z
  .strictObject({
    ...common,
    store: z.literal(false),
    max_output_tokens: z.int().positive(),
    input: z
      .array(
        z.union([
          z.strictObject({ role: z.literal('system'), content: z.string().min(1).max(96000) }),
          oItem,
        ]),
      )
      .min(2)
      .max(512),
    tools: z
      .array(
        z.strictObject({
          type: z.literal('function'),
          name: toolName,
          description: z.string().max(8192).optional(),
          parameters: z.object({}).passthrough().optional(),
        }),
      )
      .min(1)
      .max(32)
      .optional(),
    tool_choice: z.enum(['auto', 'none']).optional(),
  })
  .superRefine((body, ctx) => {
    const first = body.input[0];
    if (!first || !('role' in first) || first.role !== 'system' || typeof first.content !== 'string')
      ctx.addIssue({ code: 'custom', message: 'leading system item' });
    const seen = new Set<string>();
    const answered = new Set<string>();
    for (const [i, item] of body.input.entries()) {
      if (i > 0 && 'role' in item && item.role === 'system')
        ctx.addIssue({ code: 'custom', message: 'extra system item' });
      if (!('type' in item)) continue;
      if (item.type === 'function_call') {
        if (!seen.add(item.call_id)) ctx.addIssue({ code: 'custom', message: 'duplicate call' });
      } else if (item.type === 'function_call_output') {
        if (!seen.has(item.call_id)) ctx.addIssue({ code: 'custom', message: 'orphan output' });
        else answered.add(item.call_id);
      }
    }
    for (const id of seen)
      if (!answered.has(id)) ctx.addIssue({ code: 'custom', message: 'unanswered call' });
  });

// Same ambient-prompt rationale as scopedBody: the harness system text carries
// checkout paths and repository instructions, so the gateway replaces it.
function leaked(value: unknown): boolean {
  if (typeof value === 'string') return SECRET.test(value);
  if (Array.isArray(value)) return value.some(leaked);
  if (value !== null && typeof value === 'object')
    return Object.values(value).some(leaked);
  return false;
}
export function agenticBody(route: 'responses' | 'messages', raw: unknown, projects: string[]) {
  const body = route === 'responses' ? openaiAgentic.parse(raw) : anthropicAgentic.parse(raw);
  if (!projects.includes(body.project)) throw Error('unapproved context');
  const system =
    'Use only the explicit engineering task. Client-side function tools are available; use them when the task requires file or repository access. Never claim to have used a tool, run a command or edited a file without a tool result confirming it.';
  const { project, ...wire } = body;
  if ('input' in wire) wire.input[0] = { role: 'system', content: system };
  else wire.system[0].text = system;
  if (JSON.stringify(wire).length > 786432 || leaked(wire)) throw Error('unapproved context');
  return { project, wire };
}

// Only the two qualified short-TTL profiles may generate cache directives.
// Validate the original single-block handoff before expanding it for transport.
export function segmentScoped(model: string, raw: unknown) {
  if (model !== 'gpt-6-luna' && model !== 'claude-haiku-5-5') return raw;
  const body =
    model === 'gpt-6-luna'
      ? openai.omit({ project: true }).parse(raw)
      : anthropic.omit({ project: true }).parse(raw);
  const text = ('input' in body ? body.input[1] : body.messages[0]).content[0].text;
  if (!text.startsWith('Scoped context v1\n')) return raw;
  const boundaries = [
    ...text.matchAll(/\n\[(Current instructions|Final instructions|All files read)\]\n/g),
  ];
  const boundary = boundaries[0];
  if (!boundary || boundaries.length !== 1) throw Error('invalid instruction boundary');
  const separator = '\n[Context record]\n';
  const [header, ...records] = text.slice(0, boundary.index).split(separator);
  if (!header || records.length > 5 || records.some((record) => !record))
    throw Error('invalid context records');
  // Avoid a new write when a read-only job already has all its source, even if it may ask a follow-up.
  const count = Math.min(4, records.length - (boundary[1] === 'Current instructions' ? 0 : 1));
  const parts = records.map((record, i) => (i === 0 ? header : '') + separator + record);
  parts.push(records.length ? text.slice(boundary.index) : text);
  if ('input' in body)
    return {
      ...body,
      prompt_cache_options: { mode: 'explicit', ttl: '30m' },
      input: [
        body.input[0],
        {
          role: 'user',
          content: parts.map((text, i) => ({
            type: 'input_text',
            text,
            ...(i < count ? { prompt_cache_breakpoint: { mode: 'explicit' } } : {}),
          })),
        },
      ],
    };
  return {
    ...body,
    system: [{ type: 'text', text: body.system[0].text }],
    messages: [
      {
        role: 'user',
        content: parts.map((text, i) => ({
          type: 'text',
          text,
          ...(i < count ? { cache_control: { type: 'ephemeral', ttl: '5m' } } : {}),
        })),
      },
    ],
  };
}
