import { test, expect } from 'bun:test';
import { scopedBody, agenticBody } from './scoped';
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
        : { max_tokens: 4096, messages: [user], system: [{ type: 'text', text: ambient }] }),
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
    expect(JSON.parse(prepare(model, wire, client).wire)).toEqual({ ...wire, model });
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
            system: [{ type: 'text', text: 'ambient', cache_control: { type: 'ephemeral' } }],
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
    if (o) expect(second.wire.prompt_cache_options).toEqual({ mode: 'explicit', ttl: '30m' });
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
const turn = (route: string, n: number) =>
  Bun.file(resolve(fixtures, `agentic-${route}-turn${n}.json`)).json();

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic seat accepts a captured three-turn tool loop, gateway-prefixed', async () => {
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
  });
}

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic seat still refuses hosted tools, secrets, oversize and drift', async () => {
    const o = route === 'responses';
    const t1 = await turn(route, 1);
    const t2 = await turn(route, 2);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    const last = (v: any[]) => v[v.length - 1];
    expect(() => run({ ...t1, project: 'other' })).toThrow();
    expect(() => run({ ...t1, stream: false })).toThrow();
    expect(() => run({ ...t1, tool_choice: 'required' })).toThrow();
    expect(() => run({ ...t1, tools: [] })).toThrow();
    expect(() =>
      run({ ...t1, tools: [{ type: o ? 'web_search' : 'web_search_20250305', name: 'web_search' }] }),
    ).toThrow();
    if (o) {
      expect(() => run({ ...t1, parallel_tool_calls: true })).toThrow();
      expect(() => run({ ...t1, reasoning: { effort: 'high' } })).toThrow();
      expect(() => run({ ...t1, store: true })).toThrow();
      const hosted = structuredClone(t2);
      hosted.input.push({ type: 'custom_tool_call', call_id: 'x', name: 'read', input: '{}' });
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
      thinking.messages[1].content.unshift({ type: 'thinking', thinking: 'x', signature: 'y' });
      expect(() => run(thinking)).toThrow();
      const hosted = structuredClone(t2);
      hosted.messages[1].content.push({
        type: 'server_tool_use',
        id: 'srv_1',
        name: 'web_search',
        input: {},
      });
      expect(() => run(hosted)).toThrow();
      const misplaced = structuredClone(t2);
      misplaced.messages[2].role = 'assistant';
      expect(() => run(misplaced)).toThrow();
      const orphan = structuredClone(t2);
      last(orphan.messages).content[0].tool_use_id = 'unseen';
      expect(() => run(orphan)).toThrow();
      const unpaired = structuredClone(t2);
      unpaired.messages[1].content[0].id = 'changed';
      expect(() => run(unpaired)).toThrow();
      const stragglers = structuredClone(t1);
      stragglers.messages.push({ role: 'user', content: last(t1.messages).content });
      expect(() => run(stragglers)).toThrow();
    }
    const secret = structuredClone(t2);
    if (o) secret.input.at(-1).output = 'api_key = "ak123456789"';
    else secret.messages.at(-1).content[0].content = 'api_key = "ak123456789"';
    expect(() => run(secret)).toThrow();
    const arg = structuredClone(t2);
    if (o) arg.input.at(-2).arguments = '{"note":"api_key = ak123456789"}';
    else arg.messages.at(-2).content[0].input = { path: 'Bearer ' + 'x'.repeat(20) };
    expect(() => run(arg)).toThrow();
    const oversized = structuredClone(t1);
    if (o) oversized.input[1].content[0].text = 'x'.repeat(96001);
    else oversized.messages[0].content[0].text = 'x'.repeat(96001);
    expect(() => run(oversized)).toThrow();
    const many = structuredClone(t2);
    const count = o ? many.input : many.messages;
    for (let i = 0; i < 600; i++) count.push(structuredClone(count[1]));
    expect(() => run(many)).toThrow();
    const wide = structuredClone(t1);
    wide.tools = Array.from({ length: 33 }, (_, i) => ({
      ...wide.tools[0],
      name: 'tool' + i,
    }));
    expect(() => run(wide)).toThrow();
  });
}

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic secret scan covers object keys, not only values', async () => {
    const o = route === 'responses';
    const t2 = await turn(route, 2);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    // Secret-shaped property names, e.g. an AWS access key id used as a map key.
    const key = 'AKIAABCDEFGHIJKLMNOP';
    const keyed = structuredClone(t2);
    if (o) {
      keyed.tools[0].parameters = { type: 'object', properties: { [key]: { type: 'string' } } };
    } else {
      keyed.messages[1].content[0].input = { [key]: 'fixture.txt' };
      keyed.tools[0].input_schema = { type: 'object', properties: { [key]: { type: 'string' } } };
    }
    expect(() => run(keyed)).toThrow();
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
    if (route === 'responses') body.tools[0].parameters = { type: 'object', properties: { deep } };
    else body.tools[0].input_schema = { type: 'object', properties: { deep } };
    expect(() => agenticBody(route, body, ['approved-project'])).toThrow();
  });
}

for (const route of ['responses', 'messages'] as const) {
  test(route + ' agentic schema rejects shapes upstream providers answer with 400', async () => {
    const o = route === 'responses';
    const t1 = await turn(route, 1);
    const t2 = await turn(route, 2);
    const run = (raw: unknown) => agenticBody(route, raw, ['approved-project']);
    // Tool names must match the documented upstream grammar and length bound.
    for (const name of ['bad name', 'bad.name', 'x'.repeat(65), '']) {
      const body = structuredClone(t1);
      body.tools[0].name = name;
      expect(() => run(body)).toThrow();
    }
    // Call ids likewise; reject before reservation, not after a forwarded 400.
    const call = structuredClone(t2);
    if (o) {
      const item = call.input.find((i: any) => i.type === 'function_call');
      item.call_id = 'bad call id';
      const output = call.input.find((i: any) => i.type === 'function_call_output');
      output.call_id = 'bad call id';
    } else {
      call.messages[1].content[0].id = 'bad call id';
      call.messages[2].content[0].tool_use_id = 'bad call id';
    }
    expect(() => run(call)).toThrow();
    if (o) {
      // function_call.arguments must parse as JSON.
      const args = structuredClone(t2);
      args.input.find((i: any) => i.type === 'function_call').arguments = 'not json';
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
      phase.input[2].phase = 'final_answer';
      expect(() => run(phase)).not.toThrow();
      // function_call ids must match the upstream grammar.
      const id = structuredClone(t2);
      id.input.find((i: any) => i.type === 'function_call').id = 'bad id!';
      expect(() => run(id)).toThrow();
    }
  });
}

test('responses agentic requires at least one user item', async () => {
  const t1 = await turn('responses', 1);
  const noUser = {
    ...structuredClone(t1),
    input: [
      t1.input[0],
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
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
      dup.input.push(structuredClone(dup.input.at(-1)));
      expect(() => run(dup)).toThrow();
      const dupId = structuredClone(t3);
      const calls = dupId.input.filter((i: any) => i.type === 'function_call');
      calls[1].id = calls[0].id;
      expect(() => run(dupId)).toThrow();
    } else {
      const dup = structuredClone(t3);
      const last = dup.messages.at(-1);
      last.content.push(structuredClone(last.content[0]));
      expect(() => run(dup)).toThrow();
    }
  });
}
