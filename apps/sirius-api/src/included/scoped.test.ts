import { test, expect, spyOn } from 'bun:test';
import {
  scopedBody,
  agenticBody,
  credentialShaped,
  UnapprovedContext,
  WIRE_CAP_BYTES,
} from './scoped';
import { resolve } from 'node:path';
for (const route of ['responses', 'messages'] as const) {
  test(route + ' only forwards explicit single-turn scoped text', () => {
    const o = route === 'responses';
    const block = { type: o ? 'input_text' : 'text', text: 'test fixture' };
    const user = { role: 'user', content: [block] };
    const ambient = 'checkout-private';
    const body = {
      project: 'approved',
      model: 'fast',
      stream: true,
      ...(o
        ? {
            store: false,
            max_output_tokens: 4096,
            input: [{ role: 'system', content: ambient }, user],
          }
        : {
            max_tokens: 4096,
            messages: [user],
            system: [{ type: 'text', text: ambient }],
          }),
    };
    const run = (raw: unknown) => scopedBody(route, raw, ['approved']);
    const wire = JSON.stringify(run(body).wire);
    expect(wire).toContain('test fixture');
    expect(wire).not.toContain(ambient);
    expect(wire).not.toContain('approved');
    expect(() => run({ ...body, project: 'other' })).toThrow();
    expect(() => run({ ...body, tools: [{}] })).toThrow();
    block.text = 'Bearer ' + 'fake'.repeat(15);
    expect(() => run(body)).toThrow();
  });
}

import { prepare } from './native';
import type { Client } from './config';
for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic wire passes prepare unsegmented and honors the output cap', async () => {
    const model = route === 'responses' ? 'gpt-6-luna' : 'claude-haiku-5-5';
    const { wire } = agenticBody(route, await turn(route, 1), ['approved-project']);
    const client = {
      classification: 'project-source',
      agentic: true,
      allowFunctions: true,
      maxOutput: 4096,
    } as Client;
    expect(JSON.parse(prepare(model, wire, client).wire)).toEqual({
      ...wire,
      model,
    });
    expect(() => prepare(model, wire, { ...client, maxOutput: 16 })).toThrow();
    expect(() => prepare(model, wire, { ...client, allowFunctions: false })).toThrow();
  });
}
for (const route of ['responses', 'messages'] as const) {
  test(route + ' stores reusable records only and reads a prior prefix on the final turn', () => {
    const o = route === 'responses';
    const model = o ? 'gpt-6-luna' : 'claude-haiku-5-5';
    const client = {
      classification: 'project-source',
      maxOutput: 1024,
      allowFunctions: false,
    } as Client;
    const point = '\n[Context record]\n';
    const header = 'Scoped context v1\nTask';
    const current = '\n[Current instructions]\n';
    const last = '\n[Final instructions]\n';
    const send = (text: string) => {
      const u = {
        role: 'user',
        content: [
          {
            type: o ? 'input_text' : 'text',
            text,
            ...(o ? {} : { cache_control: { type: 'ephemeral' } }),
          },
        ],
      };
      const shared = { project: 'demo', model: 'fast', stream: true };
      const body = o
        ? {
            ...shared,
            store: false,
            max_output_tokens: 300,
            input: [{ role: 'system', content: 'ambient' }, u],
          }
        : {
            ...shared,
            max_tokens: 300,
            system: [
              {
                type: 'text',
                text: 'ambient',
                cache_control: { type: 'ephemeral' },
              },
            ],
            messages: [u],
          };
      const a = scopedBody(route, body, ['demo']);
      const wire = JSON.parse(prepare(model, a.wire, client).wire);
      const blocks = o ? wire.input[1].content : wire.messages[0].content;
      expect(blocks.map((b: { text: string }) => b.text).join('')).toBe(text);
      return { wire, blocks };
    };
    const prev = header + point + 'data';
    const second = send(prev + current + 'read more');
    const third = send(prev + point + 'new data' + last + 'finish');
    const mark = o ? 'prompt_cache_breakpoint' : 'cache_control';
    expect(second.blocks).toHaveLength(2);
    expect(second.blocks[0][mark]).toEqual(
      o ? { mode: 'explicit' } : { type: 'ephemeral', ttl: '5m' },
    );
    expect(third.blocks[0]).toEqual(second.blocks[0]);
    expect(third.blocks[0].text).toBe(prev);
    expect(third.blocks.slice(1).every((b: Record<string, unknown>) => !(mark in b))).toBe(true);
    if (o)
      expect(second.wire.prompt_cache_options).toEqual({
        mode: 'explicit',
        ttl: '30m',
      });
    else expect(third.wire.system[0].cache_control).toBeUndefined();
    expect(JSON.stringify(send(prev + last + 'finish').wire)).not.toContain(mark);
    const complete = '\n[All files read]\n';
    expect(JSON.stringify(send(prev + complete + 'review').wire)).not.toContain(mark);
    const early = send(prev + point + 'additional' + complete + 'review');
    expect(early.blocks[0]).toEqual(second.blocks[0]);
    expect(early.blocks[1][mark]).toBeUndefined();
    const full = send(prev + (point + 'more').repeat(4) + last + 'done');
    expect(full.blocks.filter((b: Record<string, unknown>) => mark in b)).toHaveLength(4);
    expect(send('ordinary scoped handoff').blocks).toHaveLength(1);
    expect(() => send(prev + current + 'one' + last + 'two')).toThrow();
    expect(() => send(header + point.repeat(6) + current + 'too many')).toThrow();
    expect(() => send(header + point + 'Bearer ' + 'a'.repeat(30) + last + 'finish')).toThrow();
  });
}

const fixtures = resolve(
  import.meta.dir,
  '../../../../docs/contracts/managed-inference/v1/offline/fixtures',
);
// Captured fixtures are loose JSON; these structural views keep the tests
// strict (the repo admits no `any`) while still allowing deliberate tampering.
interface FixtureItem {
  [key: string]: unknown;
  type?: string;
  role?: string;
  text?: string;
  id?: string;
  name?: string;
  call_id?: string;
  tool_use_id?: string;
  cache_control?: unknown;
  arguments?: string;
  status?: string;
  phase?: string;
  summary?: unknown;
  input?: unknown;
  content?: unknown;
  output?: unknown;
  thinking?: string;
  signature?: string;
  data?: string;
}
interface FixtureMessage {
  role: string;
  content: FixtureItem[];
}
interface Fixture {
  project?: string;
  model?: string;
  stream?: boolean;
  tools: Record<string, unknown>[];
  input: FixtureItem[];
  messages: FixtureMessage[];
  [key: string]: unknown;
}
const SCAN =
  /-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{12,}|\bBearer\s+\S{12,}|(?:password|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?[^\s]{8,}/i;
const PLACEHOLDER = '[REDACTED:credential]';
const redactionLog = () => {
  const spy = spyOn(console, 'error').mockImplementation(() => {});
  return {
    lines: () => spy.mock.calls.map((call) => call.join(' ')),
    restore: () => spy.mockRestore(),
  };
};
const expectRedactedWire = (wire: unknown) => {
  const serialized = JSON.stringify(wire);
  expect(serialized).toContain(PLACEHOLDER);
  expect(SCAN.test(serialized)).toBe(false);
  return serialized;
};
const turn = (route: string, n: number) =>
  Bun.file(resolve(fixtures, `agentic-${route}-turn${n}.json`)).json() as Promise<Fixture>;

for (const route of ['responses', 'messages'] as const) {
  test(
    route + ' agentic seat accepts a captured three-turn tool loop, gateway-prefixed',
    async () => {
      for (const n of [1, 2, 3]) {
        const { project, wire } = agenticBody(route, await turn(route, n), ['approved-project']);
        expect(project).toBe('approved-project');
        const serialized = JSON.stringify(wire);
        expect(serialized).not.toContain('approved-project');
        expect(serialized).not.toContain('coding assistant running inside pi');
        expect(serialized).not.toContain('<cwd>');
        expect(serialized).toContain('explicit engineering task');
        expect(serialized).toContain('Client-side function tools');
        expect(wire.tools).toHaveLength(3);
        expect(wire.stream).toBe(true);
      }
    },
  );
}

test('captured deployed-client traffic trips no refusal and exercises every accepted extension', async () => {
  // The fail-closed assumptions are checked against bodies captured from the
  // deployed Pi runtime: a legitimate captured body must never trip a
  // refusal, and the optional fields the schema accepts must actually occur
  // in captured traffic, or the allowlist would be guessing at the client.
  // The grammars mirror scoped.ts.
  const anthropicId = /^[A-Za-z0-9_-]{1,64}$/;
  const anthropicName = /^[A-Za-z0-9_-]{1,128}$/;
  const openaiToken = /^[A-Za-z0-9_-]{1,64}$/;
  for (const n of [1, 2, 3]) {
    const m = await turn('messages', n);
    // Top-level thinking/metadata/cache_control are refused and never appear
    // in captured traffic.
    for (const key of ['thinking', 'metadata', 'cache_control', 'betas'])
      expect(key in m).toBe(false);
    let cached = 0,
      eager = 0,
      results = 0;
    for (const tool of m.tools) {
      expect(String(tool.name)).toMatch(anthropicName);
      expect((tool.input_schema as { type?: string }).type).toBe('object');
      if (tool.eager_input_streaming === true) eager++;
    }
    for (const msg of m.messages)
      for (const b of msg.content) {
        if (b.type === 'text') {
          if (b.cache_control) cached++;
        } else if (b.type === 'tool_use') {
          expect(String(b.id)).toMatch(anthropicId);
          expect(String(b.name)).toMatch(anthropicName);
        } else if (b.type === 'tool_result') {
          results++;
          expect(String(b.tool_use_id)).toMatch(anthropicId);
          if (b.cache_control) cached++;
        } else throw Error('unexpected block type ' + String(b.type));
      }
    // Per-block cache_control and tool eager_input_streaming are accepted
    // precisely because the deployed client sends them.
    expect(eager).toBe(m.tools.length);
    expect(cached).toBeGreaterThan(0);
    if (n > 1) expect(results).toBeGreaterThan(0);
    expect(() => agenticBody('messages', m, ['approved-project'])).not.toThrow();
  }
  for (const n of [1, 2, 3]) {
    const o = await turn('responses', n);
    for (const key of [
      'thinking',
      'metadata',
      'cache_control',
      'betas',
      'reasoning',
      'include',
      'tool_choice',
    ])
      expect(key in o).toBe(false);
    let calls = 0;
    for (const tool of o.tools) {
      expect(String(tool.type)).toBe('function');
      expect(String(tool.name)).toMatch(openaiToken);
      expect((tool.parameters as { type?: string }).type).toBe('object');
    }
    for (const item of o.input) {
      // reasoning/thinking items are refused and never appear.
      expect(item.type !== 'reasoning' && item.type !== 'thinking').toBe(true);
      if (item.type === 'function_call') {
        calls++;
        expect(String(item.id)).toMatch(/^fc_[A-Za-z0-9_-]{1,61}$/);
        expect(String(item.call_id)).toMatch(openaiToken);
        expect(String(item.name)).toMatch(openaiToken);
        // The empty-argument refusal never touches captured traffic: every
        // replayed argument is a non-empty JSON object.
        expect(typeof item.arguments).toBe('string');
        const parsed: unknown = JSON.parse(item.arguments as string);
        expect(typeof parsed).toBe('object');
        expect(parsed).not.toBeNull();
        expect(Array.isArray(parsed)).toBe(false);
      } else if (item.type === 'function_call_output') {
        expect(String(item.call_id)).toMatch(openaiToken);
      }
    }
    if (n > 1) expect(calls).toBeGreaterThan(0);
    expect(() => agenticBody('responses', o, ['approved-project'])).not.toThrow();
  }
});

for (const route of ['responses', 'messages'] as const) {
  test(
    route + ' agentic seat still refuses hosted tools, oversize and drift',
    async () => {
      const o = route === 'responses';
      const t1 = await turn(route, 1);
      const t2 = await turn(route, 2);
      const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
      const last = <T>(v: T[]): T => v[v.length - 1]!;
      expect(() => run({ ...t1, project: 'other' })).toThrow();
      expect(() => run({ ...t1, stream: false })).toThrow();
      expect(() => run({ ...t1, tool_choice: 'required' })).toThrow();
      expect(() => run({ ...t1, tools: [] })).toThrow();
      expect(() =>
        run({
          ...t1,
          tools: [
            {
              type: o ? 'web_search' : 'web_search_20250305',
              name: 'web_search',
            },
          ],
        }),
      ).toThrow();
      if (o) {
        expect(() => run({ ...t1, parallel_tool_calls: true })).toThrow();
        expect(() => run({ ...t1, reasoning: { effort: 'high' } })).toThrow();
        expect(() => run({ ...t1, store: true })).toThrow();
        const hosted = structuredClone(t2);
        hosted.input.push({
          type: 'custom_tool_call',
          call_id: 'x',
          name: 'read',
          input: '{}',
        });
        expect(() => run(hosted)).toThrow();
        const reasoning = structuredClone(t2);
        reasoning.input.splice(2, 0, { type: 'reasoning', summary: [] });
        expect(() => run(reasoning)).toThrow();
        const developer = structuredClone(t2);
        developer.input[0] = { role: 'developer', content: 'ambient' };
        expect(() => run(developer)).toThrow();
        const orphan = structuredClone(t2);
        last(orphan.input).call_id = 'unseen';
        expect(() => run(orphan)).toThrow();
        const image = structuredClone(t2);
        last(image.input).output = [{ type: 'input_image', image_url: 'data:x' }];
        expect(() => run(image)).toThrow();
      } else {
        expect(() => run({ ...t1, thinking: { type: 'enabled', budget_tokens: 1024 } })).toThrow();
        expect(() => run({ ...t1, metadata: { user_id: 'x' } })).toThrow();
        expect(() => run({ ...t1, cache_control: { type: 'ephemeral' } })).toThrow();
        const thinking = structuredClone(t2);
        thinking.messages[0]!.content.unshift({
          type: 'thinking',
          thinking: 'x',
          signature: 'y',
        });
        expect(() => run(thinking)).toThrow();
        const hosted = structuredClone(t2);
        hosted.messages[1]!.content.push({
          type: 'server_tool_use',
          id: 'srv_1',
          name: 'web_search',
          input: {},
        });
        expect(() => run(hosted)).toThrow();
        const misplaced = structuredClone(t2);
        misplaced.messages[2]!.role = 'assistant';
        expect(() => run(misplaced)).toThrow();
        const orphan = structuredClone(t2);
        last(orphan.messages).content[0]!.tool_use_id = 'unseen';
        expect(() => run(orphan)).toThrow();
        const unpaired = structuredClone(t2);
        unpaired.messages[1]!.content[0]!.id = 'changed';
        expect(() => run(unpaired)).toThrow();
        const stragglers = structuredClone(t1);
        stragglers.messages.push({
          role: 'user',
          content: last(t1.messages).content,
        });
        expect(() => run(stragglers)).toThrow();
      }
      const oversized = structuredClone(t1);
      if (o) (oversized.input[1]!.content as FixtureItem[])[0]!.text = 'x'.repeat(96001);
      else oversized.messages[0]!.content[0]!.text = 'x'.repeat(96001);
      expect(() => run(oversized)).toThrow();
      const many = structuredClone(t2);
      const count: unknown[] = o ? many.input : many.messages;
      for (let i = 0; i < 600; i++) count.push(structuredClone(count[1]!));
      expect(() => run(many)).toThrow();
      const wide = structuredClone(t1);
      wide.tools = Array.from({ length: 33 }, (_, i) => ({
        ...wide.tools[0],
        name: 'tool' + i,
      }));
      expect(() => run(wide)).toThrow();
    },
  );
}

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic redacts credentials in forwarded content and tool input', async () => {
    const o = route === 'responses';
    const t1 = await turn(route, 1);
    const t2 = await turn(route, 2);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    expect(SCAN.test(JSON.stringify(run(t1).wire))).toBe(false);
    const credential = 'api_key = "ak123456789"';
    const cases: [string, Fixture][] = [];
    const user = structuredClone(t1);
    if (o) (user.input[1]!.content as FixtureItem[])[0]!.text += '\n' + credential;
    else user.messages[0]!.content[0]!.text += '\n' + credential;
    cases.push(['user text', user]);
    const result = structuredClone(t2);
    if (o) result.input.at(-1)!.output = 'fixture line one\n' + credential;
    else result.messages.at(-1)!.content[0]!.content = 'fixture line one\n' + credential;
    cases.push(['tool result', result]);
    const argument = structuredClone(t2);
    if (o)
      argument.input.find((i) => i.type === 'function_call')!.arguments = JSON.stringify({
        path: 'fixture.txt',
        note: credential,
      });
    else
      argument.messages[1]!.content[0]!.input = {
        path: 'fixture.txt',
        note: credential,
      };
    cases.push(['tool argument', argument]);
    for (const [label, body] of cases) {
      const log = redactionLog();
      try {
        const { wire } = run(body);
        expectRedactedWire(wire);
        expect(log.lines()).toEqual(['agentic redacted 1 matches']);
      } catch (e) {
        throw new Error(label + ' was not redacted', { cause: e });
      } finally {
        log.restore();
      }
    }
  });
}

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic redaction covers object keys, not only values', async () => {
    const o = route === 'responses';
    const t2 = await turn(route, 2);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    // Secret-shaped property names, e.g. an AWS access key id used as a map key.
    const key = 'AKIAABCDEFGHIJKLMNOP';
    const schema = (properties: Record<string, unknown>) => ({
      type: 'object',
      properties,
    });
    const keyed = structuredClone(t2);
    if (o) keyed.tools[0]!.parameters = schema({ [key]: { type: 'string' } });
    else {
      keyed.messages[1]!.content[0]!.input = { [key]: 'fixture.txt' };
      keyed.tools[0]!.input_schema = schema({ [key]: { type: 'string' } });
    }
    const log = redactionLog();
    try {
      const serialized = expectRedactedWire(run(keyed).wire);
      expect(serialized).not.toContain(key);
      expect(log.lines()).toEqual([
        o ? 'agentic redacted 1 matches' : 'agentic redacted 2 matches',
      ]);
    } finally {
      log.restore();
    }
    const collision = structuredClone(t2);
    const properties = {
      [key]: { type: 'string' },
      [PLACEHOLDER]: { type: 'string' },
    };
    if (o) collision.tools[0]!.parameters = schema(properties);
    else collision.tools[0]!.input_schema = schema(properties);
    expect(() => run(collision)).toThrow(UnapprovedContext);
  });
}

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic redaction keeps required names aligned with redacted keys', async () => {
    const o = route === 'responses';
    const t1 = await turn(route, 1);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    const key = 'AK' + 'IA' + 'ABCDEFGH' + 'IJKLMNOP';
    const properties: Record<string, unknown> = { x: { type: 'string' } };
    properties[key] = { type: 'string' };
    const schema = { type: 'object', properties, required: ['x', key] };
    const body = structuredClone(t1);
    if (o) body.tools[0]!.parameters = schema;
    else body.tools[0]!.input_schema = schema;
    const { wire } = run(body);
    const forwarded = (wire as { tools: Record<string, unknown>[] }).tools[0]![
      o ? 'parameters' : 'input_schema'
    ] as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(Object.keys(forwarded.properties)).toEqual(['x', PLACEHOLDER]);
    expect(forwarded.required).toEqual(['x', PLACEHOLDER]);
    expectRedactedWire(wire);
  });
}

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic redaction scans command array elements independently', async () => {
    const o = route === 'responses';
    const t2 = await turn(route, 2);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    const credential = 's' + 'k' + '-' + 'a'.repeat(20);
    const input = { command: ['x', credential] };
    const body = structuredClone(t2);
    if (o)
      body.input.find((i) => i.type === 'function_call')!.arguments = JSON.stringify(input);
    else body.messages[1]!.content[0]!.input = input;
    const { wire } = run(body);
    const forwarded = (
      o
        ? (JSON.parse(
            (wire as { input: FixtureItem[] }).input.find((i) => i.type === 'function_call')!
              .arguments!,
          ) as { command: string[] })
        : ((wire as { messages: FixtureMessage[] }).messages[1]!.content[0]!.input as {
            command: string[];
          })
    ).command;
    expect(forwarded).toEqual(['x', PLACEHOLDER]);
    expectRedactedWire(wire);
  });
}

test('agentic wire cap counts UTF-8 bytes, not UTF-16 units', async () => {
  // 550k two-byte characters pass the old .length cap but exceed 768 KiB once
  // serialized to UTF-8, which is what actually goes on the wire.
  const wide = 'é'.repeat(50000);
  const messages = Array.from({ length: 11 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: [{ type: 'text', text: wide }],
  }));
  const body = {
    project: 'approved-project',
    model: 'claude-haiku-5-5',
    stream: true,
    max_tokens: 4096,
    system: [{ type: 'text', text: 'ambient' }],
    messages,
  };
  const serialized = JSON.stringify(body);
  expect(serialized.length).toBeLessThanOrEqual(786432);
  expect(Buffer.byteLength(serialized, 'utf8')).toBeGreaterThan(786432);
  expect(() => agenticBody('messages', body, ['approved-project'])).toThrow();
});

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic leak scan fails closed on pathological nesting', async () => {
    const t1 = await turn(route, 1);
    let deep: unknown = 'fixture';
    for (let i = 0; i < 128; i++) deep = { nested: deep };
    const body = structuredClone(t1);
    if (route === 'responses') body.tools[0]!.parameters = { type: 'object', properties: { deep } };
    else body.tools[0]!.input_schema = { type: 'object', properties: { deep } };
    expect(() => agenticBody(route, body, ['approved-project'])).toThrow();
  });
}

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic schema rejects shapes upstream providers answer with 400', async () => {
    const o = route === 'responses';
    const t1 = await turn(route, 1);
    const t2 = await turn(route, 2);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    // Tool names must match the documented upstream grammar and length bound:
    // OpenAI carries the chosen 64-char fail-closed assumption, Anthropic
    // documents 128 characters.
    for (const name of [
      'bad name',
      'bad.name',
      '',
      ...(o ? ['x'.repeat(65)] : ['x'.repeat(129)]),
    ]) {
      const body = structuredClone(t1);
      body.tools[0]!.name = name;
      expect(() => run(body)).toThrow();
    }
    const named = structuredClone(t1);
    named.tools[0]!.name = 'x'.repeat(o ? 64 : 128);
    expect(() => run(named)).not.toThrow();
    // Call ids likewise; reject before reservation, not after a forwarded 400.
    const call = structuredClone(t2);
    if (o) {
      const item = call.input.find((i) => i.type === 'function_call');
      item!.call_id = 'bad call id';
      const output = call.input.find((i) => i.type === 'function_call_output');
      output!.call_id = 'bad call id';
    } else {
      call.messages[1]!.content[0]!.id = 'bad call id';
      call.messages[2]!.content[0]!.tool_use_id = 'bad call id';
    }
    expect(() => run(call)).toThrow();
    if (o) {
      // function_call.arguments must parse as JSON.
      const args = structuredClone(t2);
      args.input.find((i) => i.type === 'function_call')!.arguments = 'not json';
      expect(() => run(args)).toThrow();
      // phase is an enum, not arbitrary text.
      const phase = structuredClone(t2);
      phase.input.splice(2, 0, {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'working' }],
        phase: 'experimental',
      });
      expect(() => run(phase)).toThrow();
      phase.input[2]!.phase = 'final_answer';
      expect(() => run(phase)).not.toThrow();
      // function_call ids must match the upstream grammar.
      const id = structuredClone(t2);
      id.input.find((i) => i.type === 'function_call')!.id = 'bad id!';
      expect(() => run(id)).toThrow();
    }
  });
}

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic credential-shaped constrained ids are policy refusals', async () => {
    const o = route === 'responses';
    const t1 = await turn(route, 1);
    const t2 = await turn(route, 2);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    const credential = 'sk-' + 'a'.repeat(20);
    const invalidGrammar = 'Bearer ' + 'x'.repeat(24);
    const tool = structuredClone(t1);
    tool.tools[0]!.name = credential;
    expect(() => run(tool)).toThrow(UnapprovedContext);
    const invalidTool = structuredClone(t1);
    invalidTool.tools[0]!.name = invalidGrammar;
    expect(() => run(invalidTool)).toThrow(UnapprovedContext);
    const call = structuredClone(t2);
    if (o) {
      const functionCall = call.input.find((i) => i.type === 'function_call')!;
      const output = call.input.find((i) => i.type === 'function_call_output')!;
      functionCall.call_id = credential;
      output.call_id = credential;
    } else {
      call.messages[1]!.content[0]!.id = credential;
      call.messages[2]!.content[0]!.tool_use_id = credential;
    }
    expect(() => run(call)).toThrow(UnapprovedContext);
    const invalidCall = structuredClone(t2);
    if (o) {
      const functionCall = invalidCall.input.find((i) => i.type === 'function_call')!;
      const output = invalidCall.input.find((i) => i.type === 'function_call_output')!;
      functionCall.call_id = invalidGrammar;
      output.call_id = invalidGrammar;
    } else {
      invalidCall.messages[1]!.content[0]!.id = invalidGrammar;
      invalidCall.messages[2]!.content[0]!.tool_use_id = invalidGrammar;
    }
    expect(() => run(invalidCall)).toThrow(UnapprovedContext);
    if (o) {
      const item = structuredClone(t2);
      item.input.find((i) => i.type === 'function_call')!.id = 'fc_-' + credential;
      expect(() => run(item)).toThrow(UnapprovedContext);
      const invalidItem = structuredClone(t2);
      invalidItem.input.find((i) => i.type === 'function_call')!.id = 'fc_-' + invalidGrammar;
      expect(() => run(invalidItem)).toThrow(UnapprovedContext);
    }
  });
}

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic oversized constrained ids fail as shapes before scanning', async () => {
    const t1 = await turn(route, 1);
    const credential = 's' + 'k' + '-' + 'a'.repeat(20);
    const body = structuredClone(t1);
    body.tools[0]!.name = 'x'.repeat(200) + '!' + credential;
    let error: unknown;
    try {
      agenticBody(route, body, ['approved-project']);
    } catch (e) {
      error = e;
    }
    expect(error).toBeDefined();
    expect(error).not.toBeInstanceOf(UnapprovedContext);
  });
}

test('responses agentic requires at least one user item', async () => {
  const t1 = await turn('responses', 1);
  const noUser = {
    ...structuredClone(t1),
    input: [
      t1.input[0]!,
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'done' }],
      },
    ],
  };
  expect(() => agenticBody('responses', noUser, ['approved-project'])).toThrow();
});

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic pairing is exactly one result per call', async () => {
    const o = route === 'responses';
    const t3 = await turn(route, 3);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    expect(() => run(t3)).not.toThrow();
    if (o) {
      const dup = structuredClone(t3);
      dup.input.push(structuredClone(dup.input.at(-1)!));
      expect(() => run(dup)).toThrow();
      const dupId = structuredClone(t3);
      const calls = dupId.input.filter((i) => i.type === 'function_call');
      calls[1]!.id = calls[0]!.id;
      expect(() => run(dupId)).toThrow();
    } else {
      const dup = structuredClone(t3);
      const last = dup.messages.at(-1)!;
      last.content.push(structuredClone(last.content[0]!));
      expect(() => run(dup)).toThrow();
    }
  });
}

test('messages agentic refuses text ahead of tool results', async () => {
  // Anthropic requires a following user turn to open with its tool_result
  // blocks; Pi never emits text before them, so text-first is refused.
  const t2 = await turn('messages', 2);
  const run = (raw: unknown) => agenticBody('messages', raw, ['approved-project']);
  expect(() => run(t2)).not.toThrow();
  const leading = structuredClone(t2);
  leading.messages[2]!.content.unshift({ type: 'text', text: 'checking now' });
  expect(() => run(leading)).toThrow();
  const trailing = structuredClone(t2);
  trailing.messages[2]!.content.push({ type: 'text', text: 'noted' });
  expect(() => run(trailing)).not.toThrow();
});

test('responses agentic validates item ids per kind with one uniqueness set', async () => {
  const t2 = await turn('responses', 2);
  const run = (raw: unknown) => agenticBody('responses', raw, ['approved-project']);
  const message = (id: string) => ({
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'working' }],
    id,
  });
  expect(() => run(t2)).not.toThrow();
  const inserted = structuredClone(t2);
  inserted.input.splice(1, 0, message('msg_1'));
  expect(() => run(inserted)).not.toThrow();
  // A function_call carrying a message-shaped item id is refused.
  const wrongKind = structuredClone(t2);
  wrongKind.input.find((i) => i.type === 'function_call')!.id = 'msg_1';
  expect(() => run(wrongKind)).toThrow();
  // A message item carrying a call-shaped id is refused, even though the
  // generic token grammar would accept it.
  const crossed = structuredClone(t2);
  crossed.input.splice(1, 0, message('fc_1'));
  expect(() => run(crossed)).toThrow();
  // One uniqueness set spans all item kinds: a repeated message id fails.
  const dup = structuredClone(t2);
  dup.input.splice(1, 0, message('msg_1'));
  dup.input.splice(2, 0, message('msg_1'));
  expect(() => run(dup)).toThrow();
});

test('responses agentic accepts the documented optional status on replayed calls', async () => {
  const t2 = await turn('responses', 2);
  const run = (raw: unknown) => agenticBody('responses', raw, ['approved-project']);
  const done = structuredClone(t2);
  done.input.find((i) => i.type === 'function_call')!.status = 'completed';
  expect(() => run(done)).not.toThrow();
  // Only the completed state is accepted for replayed input items.
  const pending = structuredClone(t2);
  pending.input.find((i) => i.type === 'function_call')!.status = 'in_progress';
  expect(() => run(pending)).toThrow();
});

test('responses agentic redacts inside decoded function_call arguments and re-serializes', async () => {
  const t2 = await turn('responses', 2);
  const run = (raw: unknown) => agenticBody('responses', raw, ['approved-project']);
  const argumentsOf = (wire: unknown) =>
    (wire as { input: FixtureItem[] }).input.find((i) => i.type === 'function_call')!.arguments!;
  // \u escapes hide a secret-shaped key from any raw-text scan; the decoded
  // value must be redacted too.
  const keyed = structuredClone(t2);
  keyed.input.find((i) => i.type === 'function_call')!.arguments =
    '{"\\u0041KIAABCDEFGHIJKLMNOP":"fixture.txt"}';
  expect(argumentsOf(run(keyed).wire)).toBe('{"' + PLACEHOLDER + '":"fixture.txt"}');
  const valued = structuredClone(t2);
  valued.input.find((i) => i.type === 'function_call')!.arguments =
    '{"note":"\\u0042earer fake123456789"}';
  expect(argumentsOf(run(valued).wire)).toBe('{"note":"' + PLACEHOLDER + '"}');
});

test('responses agentic rejects duplicate argument keys in either order', async () => {
  const t2 = await turn('responses', 2);
  const run = (raw: unknown) => agenticBody('responses', raw, ['approved-project']);
  const credential = 'api_key=' + 'y'.repeat(20);
  const set = (args: string) => {
    const body = structuredClone(t2);
    body.input.find((i) => i.type === 'function_call')!.arguments = args;
    return body;
  };
  for (const args of [
    '{"note":"' + credential + '","note":"safe"}',
    '{"note":"safe","note":"' + credential + '"}',
    '{"\\u006eote":"' + credential + '","note":"safe"}',
    '{"outer":{"note":"' + credential + '","note":"safe"}}',
  ]) {
    let error: unknown;
    try {
      run(set(args));
    } catch (e) {
      error = e;
    }
    // Duplicate keys are a malformed replay shape (422), not a policy refusal.
    expect(error).toBeDefined();
    expect(error).not.toBeInstanceOf(UnapprovedContext);
  }
});

test('responses agentic arguments must be a bounded JSON object', async () => {
  const t2 = await turn('responses', 2);
  const run = (raw: unknown) => agenticBody('responses', raw, ['approved-project']);
  const set = (args: string) => {
    const body = structuredClone(t2);
    body.input.find((i) => i.type === 'function_call')!.arguments = args;
    return body;
  };
  // Pi replays JSON.stringify of the parsed tool input, so a parameterless
  // call arrives as "{}"; an empty string never appears in real traffic.
  expect(() => run(set('{}'))).not.toThrow();
  expect(() => run(set(''))).toThrow();
  expect(() => run(set('"scalar"'))).toThrow();
  expect(() => run(set('[1,2]'))).toThrow();
  expect(() => run(set('null'))).toThrow();
  expect(() => run(set('42'))).toThrow();
  // The length bound applies before parsing.
  expect(() => run(set('{"a":"' + 'x'.repeat(96000) + '"}'))).toThrow();
});

for (const route of ['responses', 'messages'] as const) {
  test(
    route + ' agentic tool declarations reject duplicate names and non-object roots',
    async () => {
      const t1 = await turn(route, 1);
      const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
      const dup = structuredClone(t1);
      dup.tools[1] = structuredClone(dup.tools[0]!);
      expect(() => run(dup)).toThrow();
      const rootless = structuredClone(t1);
      if (route === 'responses') rootless.tools[0]!.parameters = { properties: {} };
      else rootless.tools[0]!.input_schema = { properties: {} };
      expect(() => run(rootless)).toThrow();
    },
  );
}

test('messages agentic refuses more than four cache breakpoints', async () => {
  const m1 = await turn('messages', 1);
  const run = (raw: unknown) => agenticBody('messages', raw, ['approved-project']);
  // The captured body already carries three markers (system, first text,
  // last tool); one more reaches the documented Anthropic limit.
  const atLimit = structuredClone(m1);
  atLimit.tools[0]!.cache_control = { type: 'ephemeral' };
  expect(() => run(atLimit)).not.toThrow();
  const over = structuredClone(m1);
  over.tools[0]!.cache_control = { type: 'ephemeral' };
  over.tools[1]!.cache_control = { type: 'ephemeral' };
  expect(() => run(over)).toThrow();
});

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic refuses tool usage without a declared tool set', async () => {
    const o = route === 'responses';
    const t1 = await turn(route, 1);
    const t2 = await turn(route, 2);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    // A replayed tool loop needs the declarations it will be billed against.
    const stripped = structuredClone(t2);
    delete (stripped as Record<string, unknown>).tools;
    expect(() => run(stripped)).toThrow();
    // tool_choice is meaningless without tools; upstream 400s it.
    const choice = structuredClone(t1);
    delete (choice as Record<string, unknown>).tools;
    choice.tool_choice = o ? 'auto' : { type: 'auto' };
    expect(() => run(choice)).toThrow();
    // A named tool_choice is refused whether or not the name is declared.
    const named = structuredClone(t1);
    named.tool_choice = o ? { type: 'function', name: 'read' } : { type: 'tool', name: 'read' };
    expect(() => run(named)).toThrow();
    const namedOther = structuredClone(t1);
    namedOther.tool_choice = o
      ? { type: 'function', name: 'undeclared' }
      : { type: 'tool', name: 'undeclared' };
    expect(() => run(namedOther)).toThrow();
    // A body that never touches tools stays admissible without them.
    const plain = structuredClone(t1);
    delete (plain as Record<string, unknown>).tools;
    expect(() => run(plain)).not.toThrow();
  });
}

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic refuses calls naming undeclared tools', async () => {
    const o = route === 'responses';
    const t2 = await turn(route, 2);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    const undeclared = structuredClone(t2);
    if (o) undeclared.input.find((i) => i.type === 'function_call')!.name = 'undeclared';
    else undeclared.messages[1]!.content[0]!.name = 'undeclared';
    expect(() => run(undeclared)).toThrow();
  });
}

test('responses agentic output items must follow their calls', async () => {
  const o2 = await turn('responses', 2);
  const run = (raw: unknown) => agenticBody('responses', raw, ['approved-project']);
  const swapped = structuredClone(o2);
  const callIdx = swapped.input.findIndex((i) => i.type === 'function_call');
  swapped.input.push(swapped.input.splice(callIdx, 1)[0]!);
  expect(() => run(swapped)).toThrow();
  const leading = structuredClone(o2);
  leading.input.unshift({
    type: 'function_call_output',
    call_id: 'call_1',
    output: 'x',
  });
  expect(() => run(leading)).toThrow();
});

test('messages agentic refuses empty or whitespace-only text', async () => {
  const m1 = await turn('messages', 1);
  const m2 = await turn('messages', 2);
  const run = (raw: unknown) => agenticBody('messages', raw, ['approved-project']);
  const blankUser = structuredClone(m1);
  blankUser.messages[0]!.content[0]!.text = '   ';
  expect(() => run(blankUser)).toThrow();
  const blankSystem = structuredClone(m1);
  blankSystem.system = [{ type: 'text', text: ' ' }];
  expect(() => run(blankSystem)).toThrow();
  const emptyResult = structuredClone(m2);
  emptyResult.messages[2]!.content[0]!.content = '';
  expect(() => run(emptyResult)).toThrow();
  const blankResult = structuredClone(m2);
  blankResult.messages[2]!.content[0]!.content = ' \n ';
  expect(() => run(blankResult)).toThrow();
  const blankItem = structuredClone(m2);
  blankItem.messages[2]!.content[0]!.content = [
    { type: 'text', text: 'line' },
    { type: 'text', text: ' ' },
  ];
  expect(() => run(blankItem)).toThrow();
  const splitResult = structuredClone(m2);
  splitResult.messages[2]!.content[0]!.content = [
    { type: 'text', text: 'line one' },
    { type: 'text', text: 'line two' },
  ];
  expect(() => run(splitResult)).not.toThrow();
});

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic tool schemas must be structurally valid JSON Schema', async () => {
    const o = route === 'responses';
    const t1 = await turn(route, 1);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    const withSchema = (schema: unknown) => {
      const body = structuredClone(t1);
      if (o) body.tools[0]!.parameters = schema;
      else body.tools[0]!.input_schema = schema;
      return body;
    };
    expect(() => run(withSchema({ type: 'object', properties: { path: 'string' } }))).toThrow();
    expect(() => run(withSchema({ type: 'object', required: 'path' }))).toThrow();
    expect(() =>
      run(withSchema({ type: 'object', properties: { x: { type: 'tensor' } } })),
    ).toThrow();
    expect(() =>
      run(
        withSchema({
          type: 'object',
          properties: { x: { type: 'array', items: ['string'] } },
        }),
      ),
    ).toThrow();
    expect(() =>
      run(
        withSchema({
          type: 'object',
          properties: { x: { type: 'array', items: true } },
        }),
      ),
    ).toThrow();
    expect(() =>
      run(
        withSchema({
          type: 'object',
          properties: { x: { type: 'array', items: { type: 'string' } } },
        }),
      ),
    ).not.toThrow();
    // A union type list of valid JSON Schema types is itself valid.
    expect(() =>
      run(
        withSchema({
          type: 'object',
          properties: { x: { type: ['string', 'null'] } },
        }),
      ),
    ).not.toThrow();
    // The keyword vocabulary is an allowlist: an unknown keyword is refused
    // before the reservation, not forwarded to a 400.
    expect(() => run(withSchema({ type: 'object', bogusKeyword: 1 }))).toThrow();
    // Every subschema-bearing keyword is descended into; invalid subschemas
    // anywhere are refused. Each case carries a valid object root, so the
    // refusal comes from the nested keyword itself rather than the root
    // shape failing the object-rooted field schema.
    const rooted = (extra: Record<string, unknown>) => ({
      type: 'object',
      properties: { ok: { type: 'string' } },
      ...extra,
    });
    expect(() => run(withSchema(rooted({ anyOf: [{ type: 'bogus' }] })))).toThrow();
    expect(() => run(withSchema(rooted({ additionalProperties: { type: 7 } })))).toThrow();
    expect(() => run(withSchema(rooted({ not: { type: 'bogus' } })))).toThrow();
    expect(() => run(withSchema(rooted({ $defs: { x: { type: 'bogus' } } })))).toThrow();
    expect(() =>
      run(withSchema({ type: 'object', properties: { x: { type: 'array' } } })),
    ).toThrow();
    // The same shapes on the valid side still pass.
    expect(() =>
      run(
        withSchema({
          type: 'object',
          additionalProperties: { type: 'string' },
          patternProperties: { '^x': { type: 'string' } },
          $defs: { x: { type: 'string' } },
          anyOf: [{ type: 'string' }, { type: 'null' }],
        }),
      ),
    ).not.toThrow();
  });
}

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic tool schemas check keyword values before reserving', async () => {
    const o = route === 'responses';
    const t1 = await turn(route, 1);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    const withSchema = (schema: unknown) => {
      const body = structuredClone(t1);
      if (o) body.tools[0]!.parameters = schema;
      else body.tools[0]!.input_schema = schema;
      return body;
    };
    // A valid object root: every refusal below must come from the keyword
    // value under test, not from the root shape.
    const root = { type: 'object', properties: { ok: { type: 'string' } } };
    // additionalProperties is a boolean or a schema; any other shape is
    // refused instead of forwarded to a 400.
    for (const bad of [7, 'x', null, [], [1]])
      expect(() => run(withSchema({ ...root, additionalProperties: bad }))).toThrow();
    expect(() => run(withSchema({ ...root, additionalProperties: true }))).not.toThrow();
    expect(() => run(withSchema({ ...root, additionalProperties: false }))).not.toThrow();
    // anyOf, oneOf, allOf and prefixItems are non-empty arrays of schemas;
    // the 2020-12 metaschema gives its schema array a minimum of one item.
    for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems'] as const)
      expect(() => run(withSchema({ ...root, [key]: [] }))).toThrow();
    // enum is a non-empty array.
    expect(() => run(withSchema({ ...root, enum: [] }))).toThrow();
    expect(() => run(withSchema({ ...root, enum: 'a' }))).toThrow();
    // The comparison bounds are finite numbers.
    for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'] as const) {
      expect(() => run(withSchema({ ...root, [key]: '0' }))).toThrow();
      expect(() => run(withSchema({ ...root, [key]: Infinity }))).toThrow();
    }
    // multipleOf is a positive finite number.
    expect(() => run(withSchema({ ...root, multipleOf: 0 }))).toThrow();
    expect(() => run(withSchema({ ...root, multipleOf: -1 }))).toThrow();
    expect(() => run(withSchema({ ...root, multipleOf: NaN }))).toThrow();
    // The count bounds are non-negative integers.
    for (const key of [
      'minLength',
      'maxLength',
      'minItems',
      'maxItems',
      'minProperties',
      'maxProperties',
    ] as const) {
      expect(() => run(withSchema({ ...root, [key]: -1 }))).toThrow();
      expect(() => run(withSchema({ ...root, [key]: 1.5 }))).toThrow();
      expect(() => run(withSchema({ ...root, [key]: '2' }))).toThrow();
    }
    // The descriptive keywords are strings.
    for (const key of ['description', 'title', 'format'] as const)
      expect(() => run(withSchema({ ...root, [key]: 7 }))).toThrow();
    // A $ref must name an own definition: inherited object keys do not resolve.
    for (const key of ['toString', 'constructor', '__proto__', 'hasOwnProperty'])
      for (const where of ['$defs', 'definitions'] as const)
        expect(() =>
          run(withSchema({ ...root, properties: { a: { $ref: '#/' + where + '/' + key } }, [where]: {} })),
        ).toThrow();
    // pattern is a string that compiles as a unicode regular expression.
    expect(() => run(withSchema({ ...root, pattern: '[' }))).toThrow();
    expect(() => run(withSchema({ ...root, pattern: 7 }))).toThrow();
    // \p{Foo} compiles without the u flag and fails with it, pinning the flag.
    expect(() => run(withSchema({ ...root, pattern: '\\p{Foo}' }))).toThrow();
    // The flags are booleans.
    for (const key of ['uniqueItems', 'nullable'] as const)
      expect(() => run(withSchema({ ...root, [key]: 'yes' }))).toThrow();
    // A type array holds unique valid type names.
    expect(() => run(withSchema({ ...root, type: [] }))).toThrow();
    expect(() => run(withSchema({ ...root, type: ['string', 'string'] }))).toThrow();
    // required is an array of unique strings.
    expect(() => run(withSchema({ ...root, required: ['ok', 'ok'] }))).toThrow();
    // examples is an array.
    expect(() => run(withSchema({ ...root, examples: 'x' }))).toThrow();
    // $ref is a string naming a local definition the root declares.
    expect(() => run(withSchema({ ...root, $ref: 7 }))).toThrow();
    expect(() => run(withSchema({ ...root, $ref: '#/$defs/missing' }))).toThrow();
    expect(() => run(withSchema({ ...root, $ref: '#/definitions/missing' }))).toThrow();
    expect(() => run(withSchema({ ...root, $ref: '#/properties/ok' }))).toThrow();
    expect(() => run(withSchema({ ...root, $ref: 'https://example.com/s' }))).toThrow();
    // const and default take any value.
    expect(() => run(withSchema({ ...root, const: 7, default: null }))).not.toThrow();
    // The valid side of every rule above is admitted, including a $ref that
    // resolves into the root's own $defs and definitions from a subschema.
    expect(() =>
      run(
        withSchema({
          type: 'object',
          $defs: { x: { type: 'string', minLength: 1, pattern: '^a+$' } },
          definitions: { y: { type: 'number', multipleOf: 0.5 } },
          properties: { ok: { $ref: '#/$defs/x' }, n: { $ref: '#/definitions/y' } },
          additionalProperties: true,
          uniqueItems: true,
          examples: [{ ok: 'a' }],
          anyOf: [{ ...root, enum: ['a'] }],
        }),
      ),
    ).not.toThrow();
  });
}

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic admits a realistic Pi tool schema', async () => {
    const o = route === 'responses';
    const t1 = await turn(route, 1);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    const schemas: Record<string, unknown> = {
      read: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path' },
          offset: { type: 'integer', minimum: 0 },
          limit: { type: 'integer' },
        },
        required: ['path'],
      },
      write: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
      edit: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          edits: {
            type: 'array',
            items: {
              type: 'object',
              properties: { oldText: { type: 'string' }, newText: { type: 'string' } },
              required: ['oldText', 'newText'],
            },
          },
        },
        required: ['path', 'edits'],
      },
      bash: {
        type: 'object',
        properties: {
          command: { type: 'array', items: { type: 'string' } },
          encoding: { type: 'string', enum: ['utf-8', 'utf-16'] },
          timeout_ms: { type: 'number', minimum: 0 },
        },
        required: ['command'],
      },
    };
    const body = structuredClone(t1);
    body.tools = Object.entries(schemas).map(([name, schema]) =>
      o
        ? { type: 'function', name, description: 'pi tool ' + name, parameters: schema }
        : { name, description: 'pi tool ' + name, input_schema: schema },
    );
    expect(() => run(body)).not.toThrow();
  });
}

test('responses agentic refuses a function tool with no parameters object', async () => {
  const t1 = await turn('responses', 1);
  const body = structuredClone(t1);
  delete (body.tools[0] as Record<string, unknown>).parameters;
  expect(() => agenticBody('responses', body, ['approved-project'])).toThrow();
});

for (const route of ['responses', 'messages'] as const) {
  test(
    route + ' agentic redaction covers a credential split across adjacent text blocks',
    async () => {
      const o = route === 'responses';
      const t1 = await turn(route, 1);
      const t2 = await turn(route, 2);
      const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
      // Each half alone survives the per-string scan; the join matches it. A
      // token-shaped credential keeps that true under the byte-level final
      // invariant, which deliberately fails closed on broader Bearer fragments
      // that continue into JSON structural bytes.
      const halves = ['s' + 'k' + '-' + 'abc', 'defghij' + '-' + 'x'.repeat(8)];
      const solo = (text: string) => {
        const body = structuredClone(t1);
        if (o) (body.input[1]!.content as FixtureItem[])[0]!.text = text;
        else body.messages[0]!.content[0]!.text = text;
        return body;
      };
      for (const h of halves) expect(() => run(solo(h))).not.toThrow();
      const split = structuredClone(t1);
      if (o)
        split.input[1]!.content = halves.map((text) => ({
          type: 'input_text',
          text,
        }));
      else
        split.messages[0]!.content = halves.map((text) => ({
          type: 'text',
          text,
        }));
      expectRedactedWire(run(split).wire);
      // When the span leaves text on both sides, only the matched span is
      // replaced: the surrounding context survives in order.
      const contextual = structuredClone(t1);
      const withContext = ['before ' + halves[0]!, halves[1] + ' after'];
      if (o)
        contextual.input[1]!.content = withContext.map((text) => ({
          type: 'input_text',
          text,
        }));
      else
        contextual.messages[0]!.content = withContext.map((text) => ({
          type: 'text',
          text,
        }));
      const contextualWire = run(contextual).wire;
      const contextualBlocks = (
        o
          ? (contextualWire as { input: FixtureItem[] }).input[1]!.content
          : (contextualWire as { messages: FixtureMessage[] }).messages[0]!.content
      ) as FixtureItem[];
      expect(contextualBlocks.map((b) => b.text).join('')).toBe('before ' + PLACEHOLDER + ' after');
      // The same split inside a tool_result content array or a
      // function_call_output output array is redacted identically.
      const splitResult = structuredClone(t2);
      if (o)
        splitResult.input.at(-1)!.output = halves.map((text) => ({
          type: 'input_text',
          text,
        }));
      else
        splitResult.messages.at(-1)!.content[0]!.content = halves.map((text) => ({
          type: 'text',
          text,
        }));
      expectRedactedWire(run(splitResult).wire);
    },
  );
}

for (const route of ['responses', 'messages'] as const) {
  test(
    route + ' agentic redaction covers a credential split across string array elements',
    async () => {
      const o = route === 'responses';
      const t2 = await turn(route, 2);
      const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
      const halves = ['before Bearer tok', 'en-' + 'x'.repeat(16) + ' after'];
      const body = structuredClone(t2);
      if (o)
        body.input.find((i) => i.type === 'function_call')!.arguments = JSON.stringify({
          path: 'fixture.txt',
          command: halves,
        });
      else body.messages[1]!.content[0]!.input = { path: 'fixture.txt', command: halves };
      const { wire } = run(body);
      const command = o
        ? (
            JSON.parse(
              (wire as { input: FixtureItem[] }).input.find((i) => i.type === 'function_call')!
                .arguments!,
            ) as { command: string[] }
          ).command
        : (
            (wire as { messages: FixtureMessage[] }).messages[1]!.content[0]!.input as {
              command: string[];
            }
          ).command;
      expect(command).toEqual(['before ' + PLACEHOLDER, ' after']);
      expect(command.join('')).toBe('before ' + PLACEHOLDER + ' after');
      expectRedactedWire(wire);
    },
  );
}

test('messages agentic redaction groups 30000 single-slot matches in linear time', () => {
  const credential = 's' + 'k' + '-' + 'x'.repeat(37);
  const values = Array.from({ length: 30000 }, () => credential + '/');
  const body = {
    project: 'approved-project',
    model: 'fast',
    stream: true,
    max_tokens: 1024,
    system: [{ type: 'text', text: 'ambient' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'task' }] }],
    tools: [{ name: 'read', input_schema: { type: 'object', enum: values } }],
  };
  const started = performance.now();
  const { wire } = agenticBody('messages', body, ['approved-project']);
  const elapsed = performance.now() - started;
  const forwarded = (wire as unknown as { tools: { input_schema: { enum: string[] } }[] }).tools[0]!
    .input_schema.enum;
  expect(forwarded).toHaveLength(30000);
  expect(forwarded.every((value) => value === PLACEHOLDER + '/')).toBe(true);
  if (elapsed >= 500) throw Error('single-slot span grouping took ' + elapsed + 'ms');
}, 10000);

test('messages agentic redaction covers a credential split across adjacent tool_result siblings', async () => {
  const body = structuredClone(await editTurn('messages', 4));
  const results = body.messages[6]!.content;
  expect(results.map((b) => b.type)).toEqual(['tool_result', 'tool_result']);
  results[0]!.content = 'before Bearer tok';
  results[1]!.content = 'en-' + 'x'.repeat(16) + ' after';
  const { wire } = agenticBody('messages', body, ['approved-project']);
  const forwarded = messagesOf(wire)[6]!.content;
  expect(forwarded.map((b) => b.content)).toEqual(['before ' + PLACEHOLDER, ' after']);
  expectRedactedWire(wire);
});

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic redacts the whole private-key armor block or refuses it', async () => {
    const o = route === 'responses';
    const t1 = await turn(route, 1);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    const begin = '-----BEGIN ' + 'TEST PRIVATE KEY' + '-----';
    const end = '-----END ' + 'TEST PRIVATE KEY' + '-----';
    const payload = 'cGF5bG9hZCBwYXlsb2Fk';
    const armor = [begin, payload, end].join('\n');
    const body = structuredClone(t1);
    const text = 'before\n' + armor + '\nafter';
    if (o) (body.input[1]!.content as FixtureItem[])[0]!.text = text;
    else body.messages[0]!.content[0]!.text = text;
    const { wire } = run(body);
    const forwarded = (
      o
        ? ((wire as { input: FixtureItem[] }).input[1]!.content as FixtureItem[])[0]!.text
        : (wire as { messages: FixtureMessage[] }).messages[0]!.content[0]!.text
    )!;
    expect(forwarded).toBe('before\n' + PLACEHOLDER + '\nafter');
    expect(forwarded).not.toContain(payload);
    expect(forwarded).not.toContain('END TEST');
    expectRedactedWire(wire);
    const split = structuredClone(t1);
    const halves = ['before\n' + begin + '\npay', 'load\n' + end + '\nafter'];
    if (o) split.input[1]!.content = halves.map((part) => ({ type: 'input_text', text: part }));
    else split.messages[0]!.content = halves.map((part) => ({ type: 'text', text: part }));
    const splitWire = run(split).wire;
    const splitBlocks = (
      o
        ? (splitWire as { input: FixtureItem[] }).input[1]!.content
        : (splitWire as { messages: FixtureMessage[] }).messages[0]!.content
    ) as FixtureItem[];
    expect(splitBlocks.map((b) => b.text)).toEqual(['before\n' + PLACEHOLDER, '\nafter']);
    const missing = structuredClone(t1);
    if (o) (missing.input[1]!.content as FixtureItem[])[0]!.text = [begin, payload].join('\n');
    else missing.messages[0]!.content[0]!.text = [begin, payload].join('\n');
    expect(() => run(missing)).toThrow(UnapprovedContext);
  });
}

test('agentic credential scan stays linear for adversarial cap-sized inputs', () => {
  const cap = WIRE_CAP_BYTES;
  const repeated = (unit: string) => unit.repeat(Math.ceil(cap / unit.length)).slice(0, cap);
  const filled = (prefix: string, fill: string) => (prefix + fill.repeat(cap)).slice(0, cap);
  const keyNearMiss = 'x'.repeat(11);
  const valueNearMiss = 'y'.repeat(7);
  const cases: [string, string][] = [['armor begin prefixes', repeated('-----' + 'BEGIN ')]];
  for (const [label, prefix] of [
    ['sk', 's' + 'k-'],
    ['ghp', 'gh' + 'p_'],
    ['gho', 'gh' + 'o_'],
    ['ghu', 'gh' + 'u_'],
    ['ghs', 'gh' + 's_'],
    ['ghr', 'gh' + 'r_'],
    ['github_pat', 'github' + '_pat_'],
    ['AKIA', 'AK' + 'IA'],
  ] as const)
    cases.push([label + ' near misses', repeated(prefix + keyNearMiss + ' ')]);
  const bearer = 'Be' + 'arer ';
  cases.push(['bearer near misses', repeated(bearer + keyNearMiss + ' ')]);
  for (const [label, prefix] of [
    ['password', 'pass' + 'word' + '='],
    ['api_key', 'api' + '_key' + '='],
    ['access_token', 'access' + '_token' + '='],
  ] as const)
    cases.push([label + ' near misses', repeated(prefix + valueNearMiss + ' ')]);
  cases.push(['token key-character run', filled('s' + 'k-', 'x')]);
  cases.push(['bearer key-character run', filled(bearer, 'x')]);
  cases.push(['api_key space run', filled('api' + '_key' + '=', ' ')]);
  cases.push(['bearer space run', filled(bearer, ' ')]);
  for (const [label, input] of cases) {
    expect(Buffer.byteLength(input, 'utf8')).toBe(cap);
    const started = performance.now();
    credentialShaped(input);
    const elapsed = performance.now() - started;
    if (elapsed >= 500) throw Error(label + ' scan took ' + elapsed + 'ms');
  }
}, 15000);

for (const route of ['responses', 'messages'] as const) {
  test(
    route + ' agentic scan decides matches on the NFKC form and redacts the original span',
    async () => {
      const o = route === 'responses';
      const t1 = await turn(route, 1);
      const fullwidth = 'Ｂｅａｒｅｒ ' + 'ｘ'.repeat(24);
      const body = structuredClone(t1);
      if (o) (body.input[1]!.content as FixtureItem[])[0]!.text = 'before ' + fullwidth + ' after';
      else body.messages[0]!.content[0]!.text = 'before ' + fullwidth + ' after';
      const { wire } = agenticBody(route, body, ['approved-project']);
      const forwarded = (
        o
          ? ((wire as { input: FixtureItem[] }).input[1]!.content as FixtureItem[])[0]!.text
          : (wire as { messages: FixtureMessage[] }).messages[0]!.content[0]!.text
      )!;
      expect(forwarded).toBe('before ' + PLACEHOLDER + ' after');
      expectRedactedWire(wire);
    },
  );
}

test('prepare re-measures the wire cap after upstream model substitution', async () => {
  // prepare() replaces the public alias with the longer upstream model id,
  // so a wire sitting exactly on the cap can cross it after substitution;
  // the cap must hold on the final wire, before the ledger reserves.
  const t1 = await turn('messages', 1);
  const client = {
    classification: 'project-source',
    agentic: true,
    allowFunctions: true,
    maxOutput: 4096,
  } as Client;
  const bodyAt = (tail: number) => ({
    ...t1,
    messages: Array.from({ length: 9 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: [{ type: 'text', text: 'x'.repeat(i === 8 ? tail : 96000) }],
    })),
  });
  const pre = (tail: number) =>
    Buffer.byteLength(
      JSON.stringify(agenticBody('messages', bodyAt(tail), ['approved-project']).wire),
      'utf8',
    );
  const tail = 786433 - pre(1);
  expect(tail).toBeGreaterThan(1);
  expect(tail).toBeLessThanOrEqual(96000);
  expect(pre(tail)).toBe(786432);
  expect(() =>
    prepare(
      'claude-haiku-5-5',
      agenticBody('messages', bodyAt(tail), ['approved-project']).wire,
      client,
    ),
  ).toThrow();
});

// A read, read, edit tool loop as Pi's own openai-responses and
// anthropic-messages request builders serialize it (captured offline through
// their onPayload hook). The OpenAI upstream returns a reasoning output item
// even with Pi's thinking level off, and Pi replays it verbatim on the next
// turn, so the fourth turn carries {type:'reasoning', id:'rs_…', summary:[],
// content:[], encrypted_content:'gAAAA…'} ahead of the edit call. The
// Anthropic upstream can likewise emit an empty thinking block with an opaque
// signature, and Pi replays it ahead of the two edit calls on turn four. Both
// replayed forms fell outside their input unions and were refused with 422.
const editTurn = (route: string, n: number) =>
  Bun.file(resolve(fixtures, `agentic-${route}-edit-turn${n}.json`)).json() as Promise<Fixture>;
type Reasoning = {
  type: string;
  id?: unknown;
  summary?: unknown;
  content?: unknown;
  encrypted_content?: unknown;
  [key: string]: unknown;
};
const inputOf = (wire: object) => (wire as { input: Record<string, unknown>[] }).input;
const messagesOf = (wire: object) =>
  (wire as { messages: { role: string; content: Record<string, unknown>[] }[] }).messages;
const reasoningOf = (body: Fixture) =>
  body.input.find((i) => i.type === 'reasoning') as unknown as Reasoning;
const fakeThinkingSignature = 'ZmFrZS1zaWduYXR1cmUtZmFrZS1zaWduYXR1cmU=';
const fakeRedactedData = 'ZmFrZS1yZWRhY3RlZC1kYXRh';
const expectThinkingPlacement = (run: (raw: unknown) => unknown, body: unknown) => {
  let error: unknown;
  try {
    run(body);
  } catch (e) {
    error = e;
  }
  expect(error).toBeDefined();
  expect(error).not.toBeInstanceOf(UnapprovedContext);
  const issues = (error as { issues?: { message?: unknown }[] }).issues;
  expect(issues?.some((issue) => issue.message === 'thinking placement')).toBe(true);
};

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic seat accepts a Pi read, read, edit loop on every turn', async () => {
    for (const n of [1, 2, 3, 4]) {
      const { project, wire } = agenticBody(route, await editTurn(route, n), ['approved-project']);
      expect(project).toBe('approved-project');
      const serialized = JSON.stringify(wire);
      expect(serialized).not.toContain('coding assistant running inside pi');
      expect(serialized).toContain('explicit engineering task');
      if (n === 4) expect(serialized).toContain('Successfully replaced 1 block(s)');
    }
  });
}

test('messages agentic forwards replayed thinking byte-identical and keeps the loop paired', async () => {
  const t4 = await editTurn('messages', 4);
  const replayed = t4.messages[5]!;
  expect(replayed.content.map((b) => b.type)).toEqual(['thinking', 'tool_use', 'tool_use']);
  expect(replayed.content[0]).toMatchObject({
    type: 'thinking',
    thinking: '',
    signature: fakeThinkingSignature,
  });
  const replayedBytes = JSON.stringify(replayed.content[0]);
  const { wire } = agenticBody('messages', t4, ['approved-project']);
  expect((wire as { thinking?: unknown }).thinking).toBeUndefined();
  const messages = messagesOf(wire);
  expect(messages.map((m) => m.role)).toEqual([
    'user',
    'assistant',
    'user',
    'assistant',
    'user',
    'assistant',
    'user',
  ]);
  expect(JSON.stringify(messages[5]!.content[0])).toBe(replayedBytes);
  expect(JSON.stringify(wire)).toContain(fakeThinkingSignature);
  // Both edit calls survive in order, still paired to their results by id.
  const calls = messages[5]!.content;
  expect(calls.map((b) => b.type)).toEqual(['thinking', 'tool_use', 'tool_use']);
  const results = messages[6]!.content;
  expect(results.map((b) => b.type)).toEqual(['tool_result', 'tool_result']);
  expect(results.map((b) => b.tool_use_id)).toEqual(calls.slice(1).map((b) => b.id));
});

test('messages agentic forwards replayed redacted thinking byte-identical', async () => {
  const body = structuredClone(await editTurn('messages', 4));
  body.messages[5]!.content[0] = { type: 'redacted_thinking', data: fakeRedactedData };
  const replayedBytes = JSON.stringify(body.messages[5]!.content[0]);
  const { wire } = agenticBody('messages', body, ['approved-project']);
  expect((wire as { thinking?: unknown }).thinking).toBeUndefined();
  expect(JSON.stringify(messagesOf(wire)[5]!.content[0])).toBe(replayedBytes);
  expect(JSON.stringify(wire)).toContain(fakeRedactedData);
});

test('messages agentic forwards two replayed thinking blocks byte-identical', async () => {
  const body = structuredClone(await editTurn('messages', 4));
  const content = body.messages[5]!.content;
  content.splice(1, 0, {
    type: 'thinking',
    thinking: 'compare the edit order',
    signature: 'c2Vjb25kLXNpZ25hdHVyZQ==',
  });
  expect(content.map((b) => b.type)).toEqual(['thinking', 'thinking', 'tool_use', 'tool_use']);
  const replayedBytes = JSON.stringify(content.slice(0, 2));
  const { wire } = agenticBody('messages', body, ['approved-project']);
  const forwarded = messagesOf(wire)[5]!.content;
  expect(forwarded.map((b) => b.type)).toEqual(['thinking', 'thinking', 'tool_use', 'tool_use']);
  expect(JSON.stringify(forwarded.slice(0, 2))).toBe(replayedBytes);
});

test('messages agentic forwards mixed replayed thinking blocks byte-identical', async () => {
  for (const redactedFirst of [false, true]) {
    const body = structuredClone(await editTurn('messages', 4));
    const content = body.messages[5]!.content;
    const signed = {
      type: 'thinking',
      thinking: 'weigh the edit',
      signature: 'bWl4ZWQtc2lnbmF0dXJl',
    };
    const opaque = { type: 'redacted_thinking', data: 'bWl4ZWQtcmVkYWN0ZWQtZGF0YQ' };
    content.splice(0, 1, ...(redactedFirst ? [opaque, signed] : [signed, opaque]));
    expect(content.slice(0, 2).map((b) => b.type)).toEqual(
      redactedFirst ? ['redacted_thinking', 'thinking'] : ['thinking', 'redacted_thinking'],
    );
    const replayedBytes = JSON.stringify(content.slice(0, 2));
    const { wire } = agenticBody('messages', body, ['approved-project']);
    const forwarded = messagesOf(wire)[5]!.content;
    expect(JSON.stringify(forwarded.slice(0, 2))).toBe(replayedBytes);
  }
});

test('messages agentic forwards replayed thinking, text, and tool use byte-identical', async () => {
  const body = structuredClone(await editTurn('messages', 4));
  const content = body.messages[5]!.content;
  const [thinkingBlock, firstCall] = content;
  content.splice(
    0,
    content.length,
    thinkingBlock!,
    { type: 'text', text: 'working' },
    firstCall!,
  );
  body.messages[6]!.content.splice(1, 1);
  expect(content.map((b) => b.type)).toEqual(['thinking', 'text', 'tool_use']);
  const replayedBytes = JSON.stringify(content);
  const { wire } = agenticBody('messages', body, ['approved-project']);
  const forwarded = messagesOf(wire)[5]!.content;
  expect(forwarded.map((b) => b.type)).toEqual(['thinking', 'text', 'tool_use']);
  expect(JSON.stringify(forwarded)).toBe(replayedBytes);
});

test('messages agentic admits text throughout assistant content after replayed thinking', async () => {
  const body = structuredClone(await editTurn('messages', 4));
  const content = body.messages[5]!.content;
  const [firstThinking, firstCall, secondCall] = content;
  const secondThinking = {
    type: 'thinking',
    thinking: 'compare the edit order',
    signature: 'c2Vjb25kLXNpZ25hdHVyZQ==',
  };
  content.splice(
    0,
    content.length,
    firstThinking!,
    secondThinking,
    { type: 'text', text: 'choose the edit' },
    firstCall!,
    { type: 'text', text: 'then apply it' },
    secondCall!,
  );
  expect(content.map((b) => b.type)).toEqual([
    'thinking',
    'thinking',
    'text',
    'tool_use',
    'text',
    'tool_use',
  ]);
  const replayedBytes = JSON.stringify(content);
  const { wire } = agenticBody('messages', body, ['approved-project']);
  const forwarded = messagesOf(wire)[5]!.content;
  expect(forwarded.map((b) => b.type)).toEqual([
    'thinking',
    'thinking',
    'text',
    'tool_use',
    'text',
    'tool_use',
  ]);
  expect(JSON.stringify(forwarded)).toBe(replayedBytes);
});

test('messages agentic admits eight leading thinking blocks and refuses nine', async () => {
  const t4 = await editTurn('messages', 4);
  const run = (raw: unknown) => agenticBody('messages', raw, ['approved-project']);
  const build = (count: number) => {
    const body = structuredClone(t4);
    const blocks = Array.from({ length: count }, (_, index) => ({
      type: 'thinking',
      thinking: 'step ' + index,
      signature: 'c2lnbmF0dXJlLXN0ZXAt' + index,
    }));
    body.messages[5]!.content.splice(0, 1, ...blocks);
    return body;
  };
  const eight = build(8);
  const replayedBytes = JSON.stringify(eight.messages[5]!.content.slice(0, 8));
  const { wire } = run(eight);
  const forwarded = messagesOf(wire)[5]!.content;
  expect(forwarded.slice(0, 8).map((b) => b.type)).toEqual(
    Array.from({ length: 8 }, () => 'thinking'),
  );
  expect(JSON.stringify(forwarded.slice(0, 8))).toBe(replayedBytes);
  expectThinkingPlacement(run, build(9));
});

test('messages agentic refuses thinking outside the leading replayed run', async () => {
  const t1 = await editTurn('messages', 1);
  const t4 = await editTurn('messages', 4);
  const run = (raw: unknown) => agenticBody('messages', raw, ['approved-project']);
  const thinking = () => ({
    type: 'thinking',
    thinking: '',
    signature: fakeThinkingSignature,
  });
  const afterText = structuredClone(t4);
  const textFirst = afterText.messages[5]!.content;
  const [leadingBlock, firstCall] = textFirst;
  textFirst.splice(
    0,
    textFirst.length,
    { type: 'text', text: 'working' },
    leadingBlock!,
    firstCall!,
  );
  afterText.messages[6]!.content.splice(1, 1);
  expect(textFirst.map((b) => b.type)).toEqual(['text', 'thinking', 'tool_use']);
  expectThinkingPlacement(run, afterText);
  const afterCall = structuredClone(t4);
  const callFirst = afterCall.messages[5]!.content;
  callFirst.push(callFirst.shift()!);
  expectThinkingPlacement(run, afterCall);
  const splitRun = structuredClone(t4);
  const splitContent = splitRun.messages[5]!.content;
  const [splitLeadingBlock, splitFirstCall] = splitContent;
  splitContent.splice(
    0,
    splitContent.length,
    splitLeadingBlock!,
    { type: 'text', text: 'working' },
    thinking(),
    splitFirstCall!,
  );
  splitRun.messages[6]!.content.splice(1, 1);
  expect(splitContent.map((b) => b.type)).toEqual([
    'thinking',
    'text',
    'thinking',
    'tool_use',
  ]);
  expectThinkingPlacement(run, splitRun);
  const noCalls = structuredClone(t1);
  noCalls.messages.push(
    {
      role: 'assistant',
      content: [thinking(), { type: 'text', text: 'working' }],
    },
    { role: 'user', content: [{ type: 'text', text: 'continue' }] },
  );
  expect(noCalls.messages[1]!.content.map((b) => b.type)).toEqual(['thinking', 'text']);
  expectThinkingPlacement(run, noCalls);
  const user = structuredClone(t4);
  user.messages[0]!.content.unshift(thinking());
  expectThinkingPlacement(run, user);
});

test('messages agentic refuses secret-shaped opaque replay bytes before reservation', async () => {
  const t4 = await editTurn('messages', 4);
  const opaque = 'sk-' + 's'.repeat(20);
  const signed = structuredClone(t4);
  signed.messages[5]!.content[0]!.signature = opaque;
  expect(() => agenticBody('messages', signed, ['approved-project'])).toThrow(UnapprovedContext);
  const redacted = structuredClone(t4);
  redacted.messages[5]!.content[0] = { type: 'redacted_thinking', data: opaque };
  expect(() => agenticBody('messages', redacted, ['approved-project'])).toThrow(UnapprovedContext);
});

test('messages agentic refuses secret-shaped bytes beyond the first replayed thinking block', async () => {
  const t4 = await editTurn('messages', 4);
  const opaque = 'sk-' + 's'.repeat(20);
  const blocks = [
    { type: 'thinking', thinking: 'clean', signature: opaque },
    { type: 'thinking', thinking: 'plan ' + 'Bearer ' + 'x'.repeat(24), signature: 'clean' },
    { type: 'redacted_thinking', data: opaque },
  ];
  for (const block of blocks) {
    const body = structuredClone(t4);
    body.messages[5]!.content.splice(1, 0, block);
    expect(() => agenticBody('messages', body, ['approved-project'])).toThrow(UnapprovedContext);
  }
});

test('messages agentic refuses credential-shaped thinking text before reservation', async () => {
  const body = structuredClone(await editTurn('messages', 4));
  body.messages[5]!.content[0]!.thinking = 'plan ' + 'Bearer ' + 'x'.repeat(24);
  expect(() => agenticBody('messages', body, ['approved-project'])).toThrow(UnapprovedContext);
});

test('messages agentic thinking blocks fail closed outside the shape Pi replays', async () => {
  const t4 = await editTurn('messages', 4);
  const run = (raw: unknown) => agenticBody('messages', raw, ['approved-project']);
  expect(() => run(t4)).not.toThrow();
  const thinkingOf = (body: Fixture) => body.messages[5]!.content[0]!;
  const variants: ((b: FixtureItem) => void)[] = [
    (b) => (b.extra = 'x'),
    (b) => delete b.signature,
    (b) => (b.signature = 42 as unknown as string),
    (b) => (b.signature = 'x'.repeat(131073)),
    (b) => (b.thinking = 'x'.repeat(96001)),
  ];
  for (const mutate of variants) {
    const body = structuredClone(t4);
    mutate(thinkingOf(body));
    let error: unknown;
    try {
      run(body);
    } catch (e) {
      error = e;
    }
    // A shape refusal (422), not a policy refusal (403).
    expect(error).toBeDefined();
    expect(error).not.toBeInstanceOf(UnapprovedContext);
  }
  // Pi's empty-thinking replay may carry an empty signature too.
  const emptySignature = structuredClone(t4);
  thinkingOf(emptySignature).signature = '';
  expect(() => run(emptySignature)).not.toThrow();
  // Neither thinking form is admissible in a user message or inside a tool_result.
  for (const block of [
    { type: 'thinking', thinking: '', signature: fakeThinkingSignature },
    { type: 'redacted_thinking', data: fakeRedactedData },
  ]) {
    const user = structuredClone(t4);
    user.messages[0]!.content.unshift(block);
    expect(() => run(user)).toThrow();
    const result = structuredClone(t4);
    result.messages.at(-1)!.content[0]!.content = [block];
    expect(() => run(result)).toThrow();
  }
  // Unknown replayed content remains fail-closed even next to an otherwise
  // valid tool-call turn.
  const unknown = structuredClone(t4);
  unknown.messages[5]!.content.unshift({ type: 'server_tool_use', id: 'srv_1' });
  expect(() => run(unknown)).toThrow();
});

test('messages agentic admits replayed thinking only first and ahead of tool use', async () => {
  const t1 = await editTurn('messages', 1);
  const t4 = await editTurn('messages', 4);
  const run = (raw: unknown) => agenticBody('messages', raw, ['approved-project']);
  const thinking = { type: 'thinking', thinking: '', signature: fakeThinkingSignature };
  const redacted = { type: 'redacted_thinking', data: fakeRedactedData };
  // A thinking-only assistant turn has no tool_use for the replayed block to
  // precede, even though the surrounding conversation otherwise alternates.
  for (const block of [thinking, redacted]) {
    const alone = structuredClone(t1);
    alone.messages.push(
      { role: 'assistant', content: [block] },
      { role: 'user', content: [{ type: 'text', text: 'continue' }] },
    );
    expectThinkingPlacement(run, alone);
  }
  // Moving the block behind ordinary assistant text is outside the replayed
  // shape even when the tool calls and results remain paired.
  const behindText = structuredClone(t4);
  const content = behindText.messages[5]!.content;
  content.splice(0, 1, { type: 'text', text: 'working' }, content[0]!);
  expectThinkingPlacement(run, behindText);
  const redactedBehindText = structuredClone(t4);
  redactedBehindText.messages[5]!.content[0] = redacted;
  const moved = redactedBehindText.messages[5]!.content;
  moved.splice(0, 1, { type: 'text', text: 'working' }, moved[0]!);
  expectThinkingPlacement(run, redactedBehindText);
  // Text after the leading run remains ordinary assistant content anywhere in
  // the turn, including inside or after the tool calls.
  const interleaved = structuredClone(t4);
  interleaved.messages[5]!.content.splice(2, 0, { type: 'text', text: 'working' });
  expect(() => run(interleaved)).not.toThrow();
  const trailing = structuredClone(t4);
  trailing.messages[5]!.content.push({ type: 'text', text: 'working' });
  expect(() => run(trailing)).not.toThrow();
  expect(() => run(t4)).not.toThrow();
});

test('messages agentic redacts credentials across the thinking edit loop', async () => {
  const t4 = await editTurn('messages', 4);
  const secret = structuredClone(t4);
  secret.messages.at(-1)!.content[0]!.content =
    'Successfully replaced\n' + 'Bearer ' + 'x'.repeat(24);
  expectRedactedWire(agenticBody('messages', secret, ['approved-project']).wire);
  expect(() => agenticBody('messages', t4, ['other-project'])).toThrow(UnapprovedContext);
});

test('responses agentic drops replayed reasoning before forwarding and keeps the loop paired', async () => {
  const t4 = await editTurn('responses', 4);
  expect(reasoningOf(t4)).toBeDefined();
  const { wire } = agenticBody('responses', t4, ['approved-project']);
  const serialized = JSON.stringify(wire);
  // Encrypted reasoning cannot be inspected, so none of it travels upstream.
  expect(serialized).not.toContain('reasoning');
  expect(serialized).not.toContain('encrypted_content');
  expect(serialized).not.toContain('rs_');
  const items = inputOf(wire);
  // Every call and output survives, in order, with its call_id.
  expect(items.map((i) => i.type ?? i.role)).toEqual([
    'system',
    'user',
    'function_call',
    'function_call_output',
    'function_call',
    'function_call_output',
    'function_call',
    'function_call_output',
  ]);
  // Without the reasoning item, replayed item ids would be orphaned from it
  // upstream, so item ids are dropped too; call_ids carry the pairing.
  for (const item of items) expect('id' in item).toBe(false);
  const calls = items.filter((i) => i.type === 'function_call').map((i) => i.call_id);
  const outputs = items.filter((i) => i.type === 'function_call_output').map((i) => i.call_id);
  expect(calls).toEqual(outputs);
  // A transcript without reasoning keeps its item ids exactly as before.
  const t3 = await editTurn('responses', 3);
  const kept = inputOf(agenticBody('responses', t3, ['approved-project']).wire);
  expect(kept.filter((i) => i.type === 'function_call').every((i) => 'id' in i)).toBe(true);
});

test('responses agentic reasoning items fail closed outside the shape Pi replays', async () => {
  const t4 = await editTurn('responses', 4);
  const run = (raw: unknown) => agenticBody('responses', raw, ['approved-project']);
  expect(() => run(t4)).not.toThrow();
  const variants: ((r: Reasoning) => void)[] = [
    (r) => (r.extra = 'x'),
    (r) => (r.role = 'assistant'),
    (r) => (r.id = 'fc_' + 'a'.repeat(20)),
    (r) => (r.id = 'rs_bad id'),
    (r) => delete r.id,
    (r) => delete r.summary,
    (r) => (r.summary = 'text'),
    (r) => (r.summary = [{ type: 'output_text', text: 'x' }]),
    (r) => (r.summary = [{ type: 'summary_text', text: 'x', extra: 1 }]),
    (r) => (r.content = [{ type: 'input_text', text: 'x' }]),
    (r) => (r.encrypted_content = 42),
    (r) => (r.encrypted_content = ''),
    (r) => (r.encrypted_content = 'x'.repeat(131073)),
    (r) => (r.status = 'in_progress'),
  ];
  for (const mutate of variants) {
    const body = structuredClone(t4);
    mutate(reasoningOf(body));
    let error: unknown;
    try {
      run(body);
    } catch (e) {
      error = e;
    }
    // A shape refusal (422), not a policy refusal (403).
    expect(error).toBeDefined();
    expect(error).not.toBeInstanceOf(UnapprovedContext);
  }
  // The documented optional forms Pi can replay are accepted.
  for (const mutate of [
    (r: Reasoning) => (r.summary = [{ type: 'summary_text', text: 'Plan the edit.' }]),
    (r: Reasoning) => (r.content = [{ type: 'reasoning_text', text: 'Plan the edit.' }]),
    (r: Reasoning) => delete r.content,
    (r: Reasoning) => delete r.encrypted_content,
  ]) {
    const body = structuredClone(t4);
    mutate(reasoningOf(body));
    expect(JSON.stringify(run(body).wire)).not.toContain('Plan the edit.');
  }
  // Reasoning precedes the assistant output it belongs to, wherever that
  // turn sits; it is never the final item, and its id is never repeated.
  const leading = structuredClone(t4);
  const r = reasoningOf(leading);
  leading.input.splice(leading.input.indexOf(r as unknown as FixtureItem), 1);
  leading.input.splice(2, 0, r as unknown as FixtureItem);
  expect(() => run(leading)).not.toThrow();
  const trailing = structuredClone(t4);
  trailing.input.push({
    ...structuredClone(reasoningOf(trailing)),
    id: 'rs_' + 'b'.repeat(50),
  } as unknown as FixtureItem);
  expect(() => run(trailing)).toThrow();
  const duplicate = structuredClone(t4);
  const twice = reasoningOf(duplicate);
  duplicate.input.splice(
    duplicate.input.indexOf(twice as unknown as FixtureItem),
    0,
    twice as unknown as FixtureItem,
  );
  expect(() => run(duplicate)).toThrow();
  // Other item kinds Pi's serializer can emit for other providers or modes
  // remain unknown here and are refused.
  for (const item of [
    { type: 'custom_tool_call', call_id: 'call_x', name: 'edit', input: 'x' },
    { type: 'additional_tools', role: 'developer', tools: [] },
    { type: 'configuration_update', reasoning: { effort: 'low' } },
    { type: 'item_reference', id: 'rs_' + 'c'.repeat(50) },
    { type: 'compaction', encrypted_content: 'gAAAAA' },
  ]) {
    const body = structuredClone(t4);
    body.input.splice(2, 0, item as unknown as FixtureItem);
    expect(() => run(body)).toThrow();
  }
});

test('responses agentic redacts credentials across the edit loop', async () => {
  const t4 = await editTurn('responses', 4);
  const run = (raw: unknown, projects = ['approved-project']) =>
    agenticBody('responses', raw, projects);
  const secret = structuredClone(t4);
  secret.input.at(-1)!.output = 'Successfully replaced\n' + 'Bearer ' + 'x'.repeat(24);
  expectRedactedWire(run(secret).wire);
  const args = structuredClone(t4);
  args.input.filter((i) => i.type === 'function_call').at(-1)!.arguments = JSON.stringify({
    path: 'production.md',
    edits: [{ oldText: 'a', newText: 'api_key=' + 'y'.repeat(20) }],
  });
  expectRedactedWire(run(args).wire);
  expect(() => run(t4, ['other-project'])).toThrow(UnapprovedContext);
  // Reasoning text is never forwarded, so text in it cannot reach upstream.
  const summary = structuredClone(t4);
  reasoningOf(summary).summary = [{ type: 'summary_text', text: 'checkout-private-note' }];
  expect(JSON.stringify(run(summary).wire)).not.toContain('checkout-private-note');
});
