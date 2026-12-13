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

// These seats consume only the explicit handoff. Pi's system context may
// contain checkout paths and automatically loaded repository instructions.
export function scopedBody(route: 'responses' | 'messages', raw: unknown, projects: string[]) {
  const body = route === 'responses' ? openai.parse(raw) : anthropic.parse(raw);
  const text = ('input' in body ? body.input[1] : body.messages[0]).content[0].text;
  if (
    !projects.includes(body.project) ||
    /-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\bBearer\s+\S{12,}|(?:password|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s]{8,}/i.test(
      text,
    )
  )
    throw Error('unapproved context');
  const system =
    'Use only the explicit engineering task. Return the requested result as text. No tool access. Never claim to have executed tests or edited files.';
  const { project, ...wire } = body;
  if ('input' in wire) wire.input[0].content = system;
  else wire.system[0].text = system;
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
