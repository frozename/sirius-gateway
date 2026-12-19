import { z } from 'zod';

const cache = z
  .strictObject({
    type: z.literal('ephemeral'),
    ttl: z.literal('5m').optional(),
  })
  .optional();
const block = (type: 'input_text' | 'text') =>
  z.strictObject({
    type: z.literal(type),
    text: z.string().min(1).max(96000),
    cache_control: cache,
  });
const user = (type: 'input_text' | 'text') =>
  z.strictObject({ role: z.literal('user'), content: z.tuple([block(type)]) });
const common = {
  model: z.string(),
  project: z.string(),
  stream: z.literal(true),
};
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
  /\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\bBearer\s+\S{12,}|(?:password|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s]{8,}/i;

// Policy refusals (wrong project, non-agentic secret-shaped material, or an
// unredactable or oversize agentic wire) stay 403; every other agenticBody
// failure is a shape the upstream would 400 and maps to 422 so the caller can
// tell "not yours to send" from "cannot be served".
export class UnapprovedContext extends Error {
  constructor() {
    super('unapproved context');
  }
}

// These seats consume only the explicit handoff. Pi's system context may
// contain checkout paths and automatically loaded repository instructions.
export function scopedBody(route: 'responses' | 'messages', raw: unknown, projects: string[]) {
  const body = route === 'responses' ? openai.parse(raw) : anthropic.parse(raw);
  const text = ('input' in body ? body.input[1] : body.messages[0]).content[0].text;
  if (!projects.includes(body.project) || credentialShaped(text)) throw new UnapprovedContext();
  const system =
    'Use only the explicit engineering task. Return the requested result as text. No tool access. Never claim to have executed tests or edited files.';
  const { project, ...wire } = body;
  if ('input' in wire) wire.input[0].content = system;
  else wire.system[0].text = system;
  return { project, wire };
}

const toolText = (type: 'input_text' | 'output_text') =>
  z.strictObject({ type: z.literal(type), text: z.string().min(1).max(96000) });
// Tool names, call ids and item ids are echoed back upstream. Each field is
// constrained to the grammar its provider documents and everything else is
// refused, so a schema-valid body does not earn a post-reservation 400 (a
// durable hold on the pool). Residual risk, stated truthfully: provider
// semantics this schema does not encode (for example a required property
// absent from properties) can still 400 upstream after admission.
const JSON_SCHEMA_TYPES = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
]);
// A hand-written structural and value check for the tool schema objects both
// providers type as a free-form JSON Schema. Keywords are an allowlist: an
// unknown keyword is refused rather than forwarded, every subschema-bearing
// keyword is validated recursively, and each keyword's value is checked
// against the shape the 2020-12 metaschema admits (const and default take
// any value). An array-typed schema must carry items: OpenAI answers a bare
// {type:'array'} with 400 after the reservation.
const JSON_SCHEMA_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'items',
  'prefixItems',
  'enum',
  'const',
  'description',
  'title',
  'default',
  'examples',
  'anyOf',
  'oneOf',
  'allOf',
  'not',
  'additionalProperties',
  'patternProperties',
  '$defs',
  'definitions',
  '$ref',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
  'nullable',
  'if',
  'then',
  'else',
]);
function validSchema(node: unknown, depth = 0, root: unknown = node): boolean {
  if (depth > MAX_SECRET_SCAN_CONTAINER_DEPTH) return false;
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  const s = node as Record<string, unknown>;
  if (!Object.keys(s).every((k) => JSON_SCHEMA_KEYWORDS.has(k))) return false;
  if ('type' in s) {
    const t = s.type;
    const types = Array.isArray(t) ? t : [t];
    if (
      types.length === 0 ||
      !types.every((v) => typeof v === 'string' && JSON_SCHEMA_TYPES.has(v)) ||
      new Set(types).size !== types.length
    )
      return false;
    if (types.includes('array') && !validSchema(s.items, depth + 1, root)) return false;
  }
  // The keyword values are checked too, not only the keyword names: each
  // keyword carries only shapes the 2020-12 metaschema and both providers
  // accept, so a value-shaped 400 never survives past admission.
  const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  const count = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
  for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'] as const)
    if (key in s && !finite(s[key])) return false;
  if ('multipleOf' in s && !(finite(s.multipleOf) && (s.multipleOf as number) > 0)) return false;
  for (const key of [
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
  ] as const)
    if (key in s && !count(s[key])) return false;
  for (const key of ['description', 'title', 'format'] as const)
    if (key in s && typeof s[key] !== 'string') return false;
  for (const key of ['uniqueItems', 'nullable'] as const)
    if (key in s && typeof s[key] !== 'boolean') return false;
  if ('enum' in s && (!Array.isArray(s.enum) || s.enum.length === 0)) return false;
  if ('examples' in s && !Array.isArray(s.examples)) return false;
  if ('required' in s) {
    if (!Array.isArray(s.required) || !s.required.every((v) => typeof v === 'string'))
      return false;
    if (new Set(s.required).size !== s.required.length) return false;
  }
  if ('pattern' in s) {
    if (typeof s.pattern !== 'string') return false;
    // Both providers compile patterns as unicode regular expressions; a
    // pattern that fails to compile there is refused here.
    try {
      new RegExp(s.pattern, 'u');
    } catch {
      return false;
    }
  }
  // $ref stays local and resolvable: #/$defs/<name> or #/definitions/<name>
  // naming a definition the root schema actually declares. Remote refs and
  // pointers elsewhere are refused rather than fetched or forwarded.
  if ('$ref' in s) {
    if (typeof s.$ref !== 'string') return false;
    const m = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(s.$ref);
    if (!m) return false;
    if (!root || typeof root !== 'object' || Array.isArray(root)) return false;
    const defs = (root as Record<string, unknown>)[m[1]!];
    if (!defs || typeof defs !== 'object' || Array.isArray(defs)) return false;
    if (!Object.hasOwn(defs, m[2]!)) return false;
  }
  // A map of name -> schema; the map keys are arbitrary names, the values
  // are schemas.
  const schemaMap = (v: unknown) =>
    !!v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    Object.values(v).every((sub) => validSchema(sub, depth + 1, root));
  // anyOf, oneOf, allOf and prefixItems carry a non-empty list of schemas:
  // the metaschema's schema array has a minimum of one item.
  const schemaList = (v: unknown) =>
    Array.isArray(v) && v.length > 0 && v.every((sub) => validSchema(sub, depth + 1, root));
  if ('properties' in s && !schemaMap(s.properties)) return false;
  if ('items' in s && !validSchema(s.items, depth + 1, root)) return false;
  if ('prefixItems' in s && !schemaList(s.prefixItems)) return false;
  if ('not' in s && !validSchema(s.not, depth + 1, root)) return false;
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const)
    if (key in s && !schemaList(s[key])) return false;
  for (const key of ['if', 'then', 'else'] as const)
    if (key in s && !validSchema(s[key], depth + 1, root)) return false;
  // additionalProperties is a boolean or a schema; any other shape is
  // refused rather than forwarded.
  if (
    'additionalProperties' in s &&
    typeof s.additionalProperties !== 'boolean' &&
    !validSchema(s.additionalProperties, depth + 1, root)
  )
    return false;
  if ('patternProperties' in s && !schemaMap(s.patternProperties)) return false;
  for (const key of ['$defs', 'definitions'] as const)
    if (key in s && !schemaMap(s[key])) return false;
  return true;
}
const token = '[A-Za-z0-9_-]';
// These fields are opaque upstream echo values rather than redactable message
// content. Scan them inside the grammar so a credential-shaped value that
// also violates the grammar is still a policy refusal, not a shape refusal.
// An oversize value is already a shape refusal; enforcing that ceiling before
// scanning keeps the ceiling a real bound on validation work.
function refuseCredentialShaped(limit: number) {
  return (value: string) => {
    if (value.length > limit) return;
    if (credentialShaped(value)) throw new UnapprovedContext();
  };
}
// Anthropic documents custom tool names as 1-128 characters of letters,
// digits, underscores and hyphens (SDK tool documentation).
const anthropicToolName = z
  .string()
  .regex(new RegExp('^' + token + '{1,128}$'))
  .superRefine(refuseCredentialShaped(128));
// pi-ai normalizes tool ids to this grammar and cites Anthropic's documented
// 64-character maximum; both bounds come from that cited requirement.
const anthropicId = z
  .string()
  .regex(new RegExp('^' + token + '{1,64}$'))
  .superRefine(refuseCredentialShaped(64));
// Chosen fail-closed assumption (unconfirmed upstream): the OpenAI Responses
// SDK publishes no charset or length bound for function tool names or for
// opaque call ids, so the 64-character id ceiling and token charset apply to
// both.
const openaiToken = z
  .string()
  .regex(new RegExp('^' + token + '{1,64}$'))
  .superRefine(refuseCredentialShaped(64));
// pi-ai drops replayed item ids that do not match the item kind -
// function_call ids are fc_* and message ids msg_* - so the prefixes are
// confirmed by the client; the 64-character total ceiling stays an assumption.
const openaiCallItemId = z
  .string()
  .regex(new RegExp('^fc_' + token + '{1,61}$'))
  .superRefine(refuseCredentialShaped(64));
const openaiMessageItemId = z
  .string()
  .regex(new RegExp('^msg_' + token + '{1,61}$'))
  .superRefine(refuseCredentialShaped(64));
// Reasoning item ids are rs_* in deployed-client traffic; the same 64-character
// ceiling applies.
const openaiReasoningItemId = z
  .string()
  .regex(new RegExp('^rs_' + token + '{1,61}$'))
  .superRefine(refuseCredentialShaped(64));
// The OpenAI upstream returns a reasoning output item even when Pi's thinking
// level is off, and Pi replays that item verbatim (store false, so it is
// stateless) ahead of the assistant output it preceded. Only that replayed
// shape is admitted: rs_ id, summary_text parts, optional reasoning_text parts
// and optional encrypted_content; anything else in or around it is refused.
// Decision: the gateway cannot inspect encrypted_content, so it can never
// prove the item carries only approved context (a client could replay one
// minted for another transcript). agenticBody therefore drops every reasoning
// item before forwarding, and the upstream reasons afresh; store false keeps
// that a valid request. The bound below only limits parsing work.
const MAX_ENCRYPTED_REASONING = 131072;
const reasoningPart = (type: 'summary_text' | 'reasoning_text') =>
  z.strictObject({ type: z.literal(type), text: z.string().max(96000) });
const reasoningItem = z.strictObject({
  type: z.literal('reasoning'),
  id: openaiReasoningItemId,
  summary: z.array(reasoningPart('summary_text')).max(32),
  content: z.array(reasoningPart('reasoning_text')).max(32).optional(),
  encrypted_content: z.string().min(1).max(MAX_ENCRYPTED_REASONING).optional(),
});
// JSON.parse silently collapses repeated object keys, so a first copy of a
// key can hide underneath a later safe copy in the decoded scan. The input is
// already known to be valid JSON here; this walker only tracks decoded object
// keys, including unicode-escaped spellings. Nesting beyond the redaction
// depth cap is left to the redactor, which already fails closed there.
function duplicateJsonKeys(source: string): boolean {
  let index = 0;
  const at = () => source[index] ?? '';
  const whitespace = () => {
    while (at() === ' ' || at() === '\t' || at() === '\n' || at() === '\r') index++;
  };
  const stringEnd = (start: number) => {
    let end = start + 1;
    while (end < source.length) {
      const ch = source[end];
      if (ch === '\\') end += 2;
      else if (ch === '"') return end + 1;
      else end++;
    }
    return end;
  };
  const scanValue = (depth: number): boolean => {
    if (depth > MAX_SECRET_SCAN_CONTAINER_DEPTH) return false;
    whitespace();
    if (at() === '"') {
      index = stringEnd(index);
      return false;
    }
    if (at() === '{') {
      index++;
      whitespace();
      const keys = new Set<string>();
      let duplicate = false;
      if (at() === '}') {
        index++;
        return false;
      }
      for (;;) {
        whitespace();
        const end = stringEnd(index);
        const key = JSON.parse(source.slice(index, end)) as string;
        if (keys.has(key)) duplicate = true;
        else keys.add(key);
        index = end;
        whitespace();
        index++;
        if (scanValue(depth + 1)) duplicate = true;
        whitespace();
        if (at() === '}') {
          index++;
          break;
        }
        index++;
      }
      return duplicate;
    }
    if (at() === '[') {
      index++;
      whitespace();
      let duplicate = false;
      if (at() === ']') {
        index++;
        return false;
      }
      for (;;) {
        if (scanValue(depth + 1)) duplicate = true;
        whitespace();
        if (at() === ']') {
          index++;
          break;
        }
        index++;
      }
      return duplicate;
    }
    while (index < source.length && at() !== ',' && at() !== ']' && at() !== '}') index++;
    return false;
  };
  return scanValue(0);
}
// Pi replays arguments as JSON.stringify of the parsed tool input, so a
// replayed call always carries a non-empty JSON object; an empty string,
// a scalar or an array never appears in captured Pi traffic and is refused
// rather than guessed at. The length bound is applied before parsing so a
// pathological string never reaches JSON.parse.
const MAX_FUNCTION_ARGUMENTS = 96000;
const jsonArguments = z
  .string()
  .max(MAX_FUNCTION_ARGUMENTS)
  .refine((value) => {
    if (value.length > MAX_FUNCTION_ARGUMENTS) return false;
    try {
      const parsed: unknown = JSON.parse(value);
      return (
        typeof parsed === 'object' &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        !duplicateJsonKeys(value)
      );
    } catch {
      return false;
    }
  }, 'arguments must be a JSON object');
// Anthropic can return thinking blocks even when the request never enabled
// thinking, and Pi replays them verbatim ahead of the assistant tool_use
// blocks. Only that replayed shape is admitted. The thinking text, signature
// and redacted data are bounded to limit parsing work and scan-checked without
// mutation: changing signed text breaks replay verification, and the opaque
// values cannot be redacted without corrupting them. A credential-shaped
// match is therefore a policy refusal; clean blocks are forwarded untouched.
const MAX_THINKING_OPAQUE = 131072;
const MAX_LEADING_THINKING = 8;
const thinkingBlock = z.strictObject({
  type: z.literal('thinking'),
  thinking: z.string().max(96000),
  signature: z.string().max(MAX_THINKING_OPAQUE),
});
const redactedThinkingBlock = z.strictObject({
  type: z.literal('redacted_thinking'),
  data: z.string().min(1).max(MAX_THINKING_OPAQUE),
});
const aBlock = z.discriminatedUnion('type', [
  thinkingBlock,
  redactedThinkingBlock,
  z.strictObject({
    type: z.literal('text'),
    text: z.string().min(1).max(96000),
    cache_control: cache,
  }),
  z.strictObject({
    type: z.literal('tool_use'),
    id: anthropicId,
    name: anthropicToolName,
    input: z.record(z.string(), z.unknown()),
    cache_control: cache,
  }),
  z.strictObject({
    type: z.literal('tool_result'),
    tool_use_id: anthropicId,
    content: z.union([
      z.string().max(96000),
      z
        .array(
          z.strictObject({
            type: z.literal('text'),
            text: z.string().max(96000),
          }),
        )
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
          name: anthropicToolName,
          description: z.string().max(8192).optional(),
          eager_input_streaming: z.boolean().optional(),
          // Pi and the captured fixtures always send an object-rooted schema;
          // anything else is refused instead of forwarded.
          input_schema: z.object({ type: z.literal('object') }).passthrough(),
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
    const names = new Set<string>();
    for (const tool of body.tools ?? []) {
      if (names.has(tool.name)) ctx.addIssue({ code: 'custom', message: 'duplicate tool' });
      else names.add(tool.name);
      if (!validSchema(tool.input_schema))
        ctx.addIssue({ code: 'custom', message: 'invalid tool schema' });
    }
    // Anthropic caps a request at four cache breakpoints across system, tools
    // and message blocks; the optional field on each block makes the count
    // exact. Blocks using tools are only admissible against a non-empty
    // declared set, and a tool_choice is refused outright by the field schema
    // unless it is auto or none.
    let breakpoints = body.system.filter((b) => b.cache_control).length;
    for (const tool of body.tools ?? []) if (tool.cache_control) breakpoints++;
    if (
      (body.tool_choice !== undefined ||
        list.some((m) => m.content.some((b) => b.type !== 'text'))) &&
      names.size === 0
    )
      ctx.addIssue({ code: 'custom', message: 'tools required' });
    // Anthropic rejects empty or whitespace-only text anywhere, including a
    // tool_result's content in either form.
    const blank = (s: string) => s.trim().length === 0;
    if (body.system.some((b) => blank(b.text)))
      ctx.addIssue({ code: 'custom', message: 'blank text' });
    const ids = new Set<string>();
    const resultIds = new Set<string>();
    for (const [i, msg] of list.entries()) {
      // Anthropic replays thinking only as a contiguous prefix at the start
      // of an assistant turn. Ordinary text may appear anywhere after that
      // prefix, but at least one of the tool calls whose reasoning it carries
      // must follow; a thinking block anywhere else is not a shape Pi can
      // prove it replayed.
      let leadingThinking = 0;
      while (
        leadingThinking < msg.content.length &&
        (msg.content[leadingThinking]!.type === 'thinking' ||
          msg.content[leadingThinking]!.type === 'redacted_thinking')
      )
        leadingThinking++;
      const afterThinking = msg.content.slice(leadingThinking);
      const replayedThinking =
        msg.role === 'assistant' &&
        leadingThinking > 0 &&
        leadingThinking <= MAX_LEADING_THINKING &&
        afterThinking.some((b) => b.type === 'tool_use') &&
        afterThinking.every((b) => b.type === 'text' || b.type === 'tool_use');
      for (const [position, b] of msg.content.entries())
        if (
          (b.type === 'thinking' || b.type === 'redacted_thinking') &&
          (position >= leadingThinking || !replayedThinking)
        )
          ctx.addIssue({ code: 'custom', message: 'thinking placement' });
      // Exactly one call and one result per id: duplicates are refused here,
      // not forwarded. (Set.add returns the set, so dedupe with has/add.)
      for (const b of msg.content) {
        if ('cache_control' in b && b.cache_control) breakpoints++;
        if (b.type === 'text' && blank(b.text))
          ctx.addIssue({ code: 'custom', message: 'blank text' });
        if (b.type === 'tool_use') {
          if (!names.has(b.name)) ctx.addIssue({ code: 'custom', message: 'undeclared call' });
          if (ids.has(b.id)) ctx.addIssue({ code: 'custom', message: 'duplicate call' });
          else ids.add(b.id);
        }
        if (b.type === 'tool_result') {
          if (
            typeof b.content === 'string' ? blank(b.content) : b.content.some((c) => blank(c.text))
          )
            ctx.addIssue({ code: 'custom', message: 'blank text' });
          if (resultIds.has(b.tool_use_id))
            ctx.addIssue({ code: 'custom', message: 'duplicate result' });
          else resultIds.add(b.tool_use_id);
        }
      }
      if (i > 0 && msg.role === list[i - 1]!.role)
        ctx.addIssue({ code: 'custom', message: 'alternating roles' });
      if (msg.role === 'user') {
        // The follow-up to an assistant tool_use turn must open with its
        // tool_result blocks: any text block ahead of a result is refused
        // (Pi never emits that shape).
        const firstText = msg.content.findIndex((b) => b.type === 'text');
        if (
          firstText !== -1 &&
          msg.content.some((b, j) => b.type === 'tool_result' && j > firstText)
        )
          ctx.addIssue({ code: 'custom', message: 'result order' });
      }
      const calls =
        msg.role === 'assistant' ? msg.content.filter((b) => b.type === 'tool_use') : [];
      const results =
        msg.role === 'user' ? msg.content.filter((b) => b.type === 'tool_result') : [];
      if (
        msg.content.some(
          (b) =>
            (b.type === 'tool_use' && msg.role !== 'assistant') ||
            (b.type === 'tool_result' && msg.role !== 'user') ||
            ((b.type === 'thinking' || b.type === 'redacted_thinking') &&
              msg.role !== 'assistant'),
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
    if (breakpoints > 4) ctx.addIssue({ code: 'custom', message: 'cache breakpoint limit' });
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
    id: openaiMessageItemId.optional(),
    status: z.literal('completed').optional(),
    phase: z.enum(['commentary', 'final_answer']).optional(),
  }),
  z.strictObject({
    type: z.literal('function_call'),
    id: openaiCallItemId.optional(),
    // Documented optional upstream field on replayed input items; only the
    // completed state is accepted here.
    status: z.literal('completed').optional(),
    call_id: openaiToken,
    name: openaiToken,
    arguments: jsonArguments,
  }),
  z.strictObject({
    type: z.literal('function_call_output'),
    call_id: openaiToken,
    output: z.union([z.string().max(96000), z.array(toolText('input_text')).min(1).max(32)]),
  }),
  reasoningItem,
]);
const openaiAgentic = z
  .strictObject({
    ...common,
    store: z.literal(false),
    max_output_tokens: z.int().positive(),
    input: z
      .array(
        z.union([
          z.strictObject({
            role: z.literal('system'),
            content: z.string().min(1).max(96000),
          }),
          oItem,
        ]),
      )
      .min(2)
      .max(512),
    tools: z
      .array(
        z.strictObject({
          type: z.literal('function'),
          name: openaiToken,
          description: z.string().max(8192).optional(),
          // Pi and the captured fixtures always send an object-rooted schema;
          // anything else is refused instead of forwarded, including a
          // function tool with no parameters object at all.
          parameters: z.object({ type: z.literal('object') }).passthrough(),
        }),
      )
      .min(1)
      .max(32)
      .optional(),
    tool_choice: z.enum(['auto', 'none']).optional(),
  })
  .superRefine((body, ctx) => {
    const first = body.input[0];
    if (
      !first ||
      !('role' in first) ||
      first.role !== 'system' ||
      typeof first.content !== 'string'
    )
      ctx.addIssue({ code: 'custom', message: 'leading system item' });
    // Symmetric with the messages route: a transcript must carry a user turn.
    if (!body.input.some((item) => 'role' in item && item.role === 'user'))
      ctx.addIssue({ code: 'custom', message: 'missing user item' });
    const seen = new Set<string>();
    const answered = new Set<string>();
    const names = new Set<string>();
    for (const tool of body.tools ?? []) {
      if (names.has(tool.name)) ctx.addIssue({ code: 'custom', message: 'duplicate tool' });
      else names.add(tool.name);
      if (!validSchema(tool.parameters))
        ctx.addIssue({ code: 'custom', message: 'invalid tool schema' });
    }
    // Symmetric with the messages route: function items and tool_choice are
    // only admissible against a non-empty declared tool set.
    if (
      (body.tool_choice !== undefined ||
        body.input.some(
          (item) =>
            'type' in item &&
            (item.type === 'function_call' || item.type === 'function_call_output'),
        )) &&
      names.size === 0
    )
      ctx.addIssue({ code: 'custom', message: 'tools required' });
    // One uniqueness set across all item kinds, not per kind.
    const itemIds = new Set<string>();
    for (const [i, item] of body.input.entries()) {
      if (i > 0 && 'role' in item && item.role === 'system')
        ctx.addIssue({ code: 'custom', message: 'extra system item' });
      if (!('type' in item)) continue;
      if (item.type === 'function_call') {
        if (!names.has(item.name)) ctx.addIssue({ code: 'custom', message: 'undeclared call' });
        // Exactly one call and one output per call_id. (Set.add returns the
        // set, so dedupe with has/add.)
        if (seen.has(item.call_id)) ctx.addIssue({ code: 'custom', message: 'duplicate call' });
        else seen.add(item.call_id);
      }
      // A replayed reasoning item always precedes the assistant output it
      // belongs to, so it is never the final input item.
      if (item.type === 'reasoning' && i === body.input.length - 1)
        ctx.addIssue({ code: 'custom', message: 'trailing reasoning item' });
      // One uniqueness set spans function_call, message and reasoning item ids.
      if (item.type === 'function_call' || item.type === 'message' || item.type === 'reasoning') {
        const id = 'id' in item ? item.id : undefined;
        if (id !== undefined) {
          if (itemIds.has(id)) ctx.addIssue({ code: 'custom', message: 'duplicate item id' });
          else itemIds.add(id);
        }
      }
      if (item.type === 'function_call_output') {
        if (!seen.has(item.call_id)) ctx.addIssue({ code: 'custom', message: 'orphan output' });
        else if (answered.has(item.call_id))
          ctx.addIssue({ code: 'custom', message: 'duplicate output' });
        else answered.add(item.call_id);
      }
    }
    for (const id of seen)
      if (!answered.has(id)) ctx.addIssue({ code: 'custom', message: 'unanswered call' });
  });

// Same ambient-prompt rationale as scopedBody: the harness system text carries
// checkout paths and repository instructions, so the gateway replaces it.
// Property names count too: a credential can hide in a tool-input or schema
// key. The bound caps how deeply containers are descended; beyond it the scan
// fails closed instead of trusting pathological nesting.
const MAX_SECRET_SCAN_CONTAINER_DEPTH = 64;
const REDACTED_CREDENTIAL = '[REDACTED:credential]';
const secretGlobal = () => new RegExp(SECRET.source, 'gi');
type Span = { start: number; end: number };
type Redaction = {
  count: number;
  opaque: WeakSet<object>;
  calls: WeakSet<object>;
};
type TextSlot = {
  read: () => string;
  write: (text: string) => void;
};
function mergeSpans(spans: Span[]) {
  const ordered = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Span[] = [];
  for (const span of ordered) {
    const last = merged.at(-1);
    if (last && span.start < last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  return merged;
}
// A BEGIN marker redacts the complete armor transport object, not merely the
// marker line: leaving the payload or END line behind would still replay the
// credential material the marker announced. A missing or mismatched END line
// is unredactable and therefore a policy refusal. Detection scans each line
// once instead of asking a regex alternation to backtrack across every partial
// BEGIN prefix.
function scanArmorSpans(text: string) {
  const folded = text.toLowerCase();
  const positions = folded.length === text.length;
  const spans: Span[] = [];
  const beginMarker = '-----begin ';
  const privateKey = 'private key';
  const privateKeyEnd = privateKey + '-----';
  let position = 0;
  while (position < folded.length) {
    const newline = folded.indexOf('\n', position);
    const lineEnd = newline === -1 ? folded.length : newline;
    const line = folded.slice(position, lineEnd);
    const begin = line.indexOf(beginMarker);
    if (begin === -1 || line.indexOf(privateKey, begin + beginMarker.length) === -1) {
      if (newline === -1) break;
      position = newline + 1;
      continue;
    }
    // Lowercasing a small number of unicode codepoints expands them. When that
    // happens positions no longer map to the scan form, so armor-shaped input
    // fails closed rather than redacting approximate offsets.
    if (!positions || newline === -1) throw new UnapprovedContext();
    const close = line.indexOf(privateKeyEnd, begin + beginMarker.length);
    const carriage = line.indexOf('\r', begin);
    const limit = carriage === -1 ? line.length : carriage;
    if (close === -1 || close + privateKeyEnd.length > limit) throw new UnapprovedContext();
    const label = line.slice(begin + beginMarker.length, close + privateKey.length);
    const wanted = '-----end ' + label + '-----';
    const endStart = folded.indexOf(wanted, newline + 1);
    if (endStart === -1) throw new UnapprovedContext();
    const end = endStart + wanted.length;
    spans.push({ start: position + begin, end });
    position = end;
  }
  return spans;
}
function scanFormSpans(text: string) {
  const spans = scanArmorSpans(text);
  const scan = secretGlobal();
  for (;;) {
    const match = scan.exec(text);
    if (!match) break;
    if (match[0].length === 0) {
      scan.lastIndex++;
      continue;
    }
    spans.push({ start: match.index, end: match.index + match[0].length });
  }
  return mergeSpans(spans);
}
// NFKC is a scan form, never the forwarded form. When normalization preserves
// a one-to-one UTF-16 unit provenance map, matches are mapped back and the
// original span is replaced; when canonical reordering makes that provenance
// ambiguous, a normalized match fails closed instead of being approximated.
function normalizedScanForm(text: string) {
  const normalized = text.normalize('NFKC');
  const source: [number, number][] = [];
  let pieces = '';
  for (let index = 0; index < text.length;) {
    const glyph = String.fromCodePoint(text.codePointAt(index)!);
    const width = glyph.length;
    const part = glyph.normalize('NFKC');
    pieces += part;
    for (let i = 0; i < part.length; i++) source.push([index, index + width]);
    index += width;
  }
  return { text: normalized, source: pieces === normalized ? source : undefined };
}
function scanSecretSpans(value: string): Span[] {
  const form = normalizedScanForm(value);
  const spans = scanFormSpans(form.text);
  if (!form.source) {
    if (spans.length && form.text !== value) throw new UnapprovedContext();
    return spans;
  }
  if (form.text === value) return spans;
  const mapped = spans.map(({ start, end }) => {
    const first = form.source![start];
    const last = form.source![end - 1];
    if (!first || !last) throw new UnapprovedContext();
    return { start: first[0], end: last[1] };
  });
  return mergeSpans(mapped);
}
export function credentialShaped(value: string) {
  try {
    return scanSecretSpans(value).length > 0;
  } catch {
    return true;
  }
}
function replaceSpans(value: string, spans: Span[]) {
  let text = '';
  let cursor = 0;
  for (const span of spans) {
    text += value.slice(cursor, span.start) + REDACTED_CREDENTIAL;
    cursor = span.end;
  }
  return text + value.slice(cursor);
}
function redactString(value: string, state: Redaction) {
  const spans = scanSecretSpans(value);
  state.count += spans.length;
  return spans.length ? replaceSpans(value, spans) : value;
}
function defineKey(target: Record<string, unknown>, key: string, value: unknown) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}
function objectTextSlot(target: { text: string }): TextSlot {
  return {
    read: () => target.text,
    write: (text) => {
      target.text = text;
    },
  };
}
function redactJoinedRun(slots: TextSlot[], state: Redaction) {
  if (slots.length === 0) return;
  const original = slots.map((slot) => slot.read());
  const joined = original.join('');
  const matches = scanSecretSpans(joined);
  if (matches.length === 0) return;
  state.count += matches.length;
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;
  for (const text of original) {
    starts.push(offset);
    offset += text.length;
    ends.push(offset);
  }
  const lowerBound = (values: number[], target: number) => {
    let low = 0;
    let high = values.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (values[middle]! < target) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const upperBound = (values: number[], target: number) => {
    let low = 0;
    let high = values.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (values[middle]! <= target) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  type JoinedSpan = Span & { hit: number[] };
  const spans: JoinedSpan[] = [];
  for (const { start, end } of matches) {
    const first = upperBound(ends, start);
    const last = lowerBound(starts, end) - 1;
    const hit: number[] = [];
    for (let index = first; index <= last; index++) hit.push(index);
    if (hit.length === 0) throw new UnapprovedContext();
    spans.push({ start, end, hit });
  }
  // Matches arrive sorted and non-overlapping, so their slot intervals can be
  // unioned in one pass. A span chain is exact only when all of its matches
  // land in one slot or one match crosses exactly two slots; the wholesale
  // fallback below is unchanged.
  const groups: { spans: JoinedSpan[]; hit: number[]; last: number }[] = [];
  for (const span of spans) {
    const first = span.hit[0]!;
    const last = span.hit.at(-1)!;
    const group = groups.at(-1);
    if (!group || first > group.last) {
      groups.push({ spans: [span], hit: [...span.hit], last });
      continue;
    }
    group.spans.push(span);
    group.last = Math.max(group.last, last);
    for (const hit of span.hit) if (hit > group.hit.at(-1)!) group.hit.push(hit);
  }
  for (const group of groups) {
    const hit = group.hit;
    let exact = false;
    if (hit.length === 1) {
      const only = hit[0]!;
      const base = starts[only]!;
      const relative = group.spans.map(({ start, end }) => ({
        start: start - base,
        end: end - base,
      }));
      slots[only]!.write(replaceSpans(original[only]!, mergeSpans(relative)));
      exact = true;
    } else if (group.spans.length === 1 && hit.length === 2) {
      const { start, end } = group.spans[0]!;
      const first = hit[0]!;
      const second = hit[1]!;
      const prefix = original[first]!.slice(0, start - starts[first]!);
      const suffix = original[second]!.slice(end - starts[second]!);
      for (const candidate of [
        [prefix + REDACTED_CREDENTIAL, suffix],
        [prefix, REDACTED_CREDENTIAL + suffix],
      ])
        if (candidate.every((text) => text.length > 0 && text.trim().length > 0)) {
          slots[first]!.write(candidate[0]!);
          slots[second]!.write(candidate[1]!);
          exact = true;
          break;
        }
    }
    // Repartitioning a longer or multiply matched span can empty a block the
    // grammar forbids or move unrelated text across cache-visible boundaries.
    // Wholesale replacement of only the affected slots is the bounded
    // fallback; it can over-redact context but can never leave part of the
    // match on the wire.
    if (!exact) for (const i of hit) slots[i]!.write(REDACTED_CREDENTIAL);
  }
}
function redactValue(value: unknown, state: Redaction, depth = 0): unknown {
  if (typeof value === 'string') return redactString(value, state);
  if (depth > MAX_SECRET_SCAN_CONTAINER_DEPTH) throw new UnapprovedContext();
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    let index = 0;
    while (index < value.length) {
      if (typeof value[index] !== 'string') {
        out.push(redactValue(value[index], state, depth + 1));
        index++;
        continue;
      }
      let end = index + 1;
      while (end < value.length && typeof value[end] === 'string') end++;
      if (end === index + 1) out.push(redactString(value[index] as string, state));
      else {
        const boxes = value.slice(index, end).map((text) => ({ text: text as string }));
        redactJoinedRun(boxes.map(objectTextSlot), state);
        out.push(...boxes.map((box) => redactString(box.text, state)));
      }
      index = end;
    }
    return out;
  }
  if (value === null || typeof value !== 'object') return value;
  const opaqueBlock = state.opaque.has(value);
  const functionCall = state.calls.has(value);
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const redactedKey = redactString(key, state);
    if (Object.hasOwn(out, redactedKey)) throw new UnapprovedContext();
    let next: unknown;
    if (opaqueBlock && (key === 'thinking' || key === 'signature' || key === 'data')) next = child;
    else if (functionCall && key === 'arguments' && typeof child === 'string') {
      const before = state.count;
      const decoded: unknown = JSON.parse(child);
      const redacted = redactValue(decoded, state);
      next = state.count === before ? child : JSON.stringify(redacted);
    } else next = redactValue(child, state, depth + 1);
    defineKey(out, redactedKey, next);
  }
  return out;
}
// The cap bounds what actually travels on the agentic wire: UTF-8 bytes, not
// UTF-16 code units. prepare() re-checks it after the upstream model id
// substitution, still before the ledger reservation.
export const WIRE_CAP_BYTES = 786432;
export function agenticBody(route: 'responses' | 'messages', raw: unknown, projects: string[]) {
  const body = route === 'responses' ? openaiAgentic.parse(raw) : anthropicAgentic.parse(raw);
  if (!projects.includes(body.project)) throw new UnapprovedContext();
  const system =
    'Use only the explicit engineering task. Client-side function tools are available; use them when the task requires file or repository access. Never claim to have used a tool, run a command or edited a file without a tool result confirming it.';
  const { project, ...parsedWire } = body;
  let wire = parsedWire;
  if ('input' in wire) wire.input[0] = { role: 'system', content: system };
  else wire.system[0].text = system;
  const refuseCredential = (value: string | undefined) => {
    if (value !== undefined && scanSecretSpans(value).length) throw new UnapprovedContext();
  };
  if ('input' in wire) {
    for (const tool of wire.tools ?? []) refuseCredential(tool.name);
    for (const item of wire.input) {
      if (!('type' in item)) continue;
      if (item.type === 'function_call') {
        refuseCredential(item.id);
        refuseCredential(item.call_id);
        refuseCredential(item.name);
      } else if (item.type === 'function_call_output') refuseCredential(item.call_id);
      else if (item.type === 'message' || item.type === 'reasoning') refuseCredential(item.id);
    }
  } else {
    for (const tool of wire.tools ?? []) refuseCredential(tool.name);
    for (const msg of wire.messages)
      for (const b of msg.content) {
        if (b.type === 'tool_use') {
          refuseCredential(b.id);
          refuseCredential(b.name);
        } else if (b.type === 'tool_result') refuseCredential(b.tool_use_id);
        else if (b.type === 'thinking') {
          refuseCredential(b.thinking);
          refuseCredential(b.signature);
        } else if (b.type === 'redacted_thinking') refuseCredential(b.data);
      }
  }
  // Replayed reasoning is dropped, never forwarded (see reasoningItem). The
  // upstream pairs replayed function_call and message item ids with the
  // reasoning item that preceded them, so once any reasoning item is dropped
  // the item ids go too; call_id alone pairs each call with its output.
  if ('input' in wire && wire.input.some((item) => 'type' in item && item.type === 'reasoning'))
    wire.input = wire.input
      .filter((item) => !('type' in item && item.type === 'reasoning'))
      .map((item) => {
        if (!('type' in item) || (item.type !== 'function_call' && item.type !== 'message'))
          return item;
        const copy = { ...item };
        delete copy.id;
        return copy;
      });
  // IncludedService reaches this preparation only for client.agentic === true;
  // non-agentic scoped seats keep scopedBody's refuse-on-match path. The live
  // kit carries no separate redaction knob, so redaction is fixed here.
  // JSON unicode escapes can hide a secret-shaped key or value from a scan
  // of the raw text, so function_call arguments are redacted after decoding
  // and then re-serialized. Textual sibling blocks and consecutive strings
  // inside an array are scanned as joined runs before each element is scanned
  // independently, so neither a split match nor a complete match hidden by the
  // joined boundaries can slip through.
  const redaction: Redaction = { count: 0, opaque: new WeakSet(), calls: new WeakSet() };
  if ('input' in wire) {
    for (const item of wire.input)
      if ('type' in item && item.type === 'function_call') redaction.calls.add(item);
  } else {
    for (const msg of wire.messages)
      for (const b of msg.content)
        if (b.type === 'thinking' || b.type === 'redacted_thinking') redaction.opaque.add(b);
  }
  const runs: TextSlot[][] = [];
  if ('input' in wire)
    for (const item of wire.input) {
      if (!('type' in item) && Array.isArray(item.content))
        runs.push(item.content.map(objectTextSlot));
      else if ('type' in item && item.type === 'message')
        runs.push(item.content.map(objectTextSlot));
      else if ('type' in item && item.type === 'function_call_output' && Array.isArray(item.output))
        runs.push(item.output.map(objectTextSlot));
    }
  else
    for (const msg of wire.messages) {
      let run: TextSlot[] = [];
      const flush = () => {
        if (run.length) runs.push(run);
        run = [];
      };
      for (const b of msg.content) {
        if (b.type === 'text') {
          run.push(objectTextSlot(b));
          continue;
        }
        if (b.type === 'tool_result') {
          if (typeof b.content === 'string')
            run.push({
              read: () => b.content as string,
              write: (text) => {
                b.content = text;
              },
            });
          else for (const part of b.content) run.push(objectTextSlot(part));
          continue;
        }
        flush();
      }
      flush();
    }
  for (const run of runs) redactJoinedRun(run, redaction);
  wire = redactValue(wire, redaction) as typeof wire;
  if (route === 'responses') openaiAgentic.parse({ ...wire, project });
  else anthropicAgentic.parse({ ...wire, project });
  const serialized = JSON.stringify(wire);
  if (scanSecretSpans(serialized).length) throw new UnapprovedContext();
  if (Buffer.byteLength(serialized, 'utf8') > WIRE_CAP_BYTES) throw new UnapprovedContext();
  if (redaction.count) console.error('agentic redacted ' + redaction.count + ' matches');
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
