import { expect, test } from 'bun:test';
import type { UnifiedStreamEvent } from '@sirius/core';
import { parseOllamaStream } from './ollama.stream-parser.js';

function chunk(names: string[], done = false): string {
  const calls = names.map((name) => ({ function: { name, arguments: { query: name } } }));
  return JSON.stringify({ message: { role: 'assistant', content: '', tool_calls: calls }, done });
}

async function collect(lines: string[]) {
  const events: UnifiedStreamEvent[] = [];
  for await (const event of parseOllamaStream(new Response(lines.join('\n')))) {
    events.push(event);
  }
  expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' });
  return events.filter((event) => event.type === 'tool_call_delta');
}

test('complete Ollama calls across NDJSON records keep distinct identities and arguments', async () => {
  const lines = [chunk(['weather']), chunk(['time']), '{"done":true}'];
  const calls = await collect(lines);
  expect(calls.map((call) => call.index)).toEqual([0, 1]);
  expect(calls.map((call) => call.name)).toEqual(['weather', 'time']);
  expect(calls.map((call) => call.argumentsDelta)).toEqual([
    '{"query":"weather"}',
    '{"query":"time"}',
  ]);
  expect(calls.every((call) => !!call.id)).toBe(true);
  expect(new Set(calls.map((call) => call.id)).size).toBe(2);
  const again = await collect(lines);
  expect(again[0]?.index).toBe(0);
  expect(again[0]?.id).not.toBe(calls[0]?.id);
});

test('a trailing record without newline continues the sequence even for repeated calls', async () => {
  const calls = await collect([chunk(['lookup', 'lookup']), chunk(['lookup'], true)]);
  expect(calls.map((call) => call.index)).toEqual([0, 1, 2]);
  expect(new Set(calls.map((call) => call.id)).size).toBe(3);
});
