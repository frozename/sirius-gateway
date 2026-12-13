import { test, expect } from 'bun:test';
import { scopedBody } from './scoped';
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
