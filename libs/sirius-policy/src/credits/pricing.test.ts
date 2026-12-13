import { test, expect } from 'bun:test';
import { bound, cost } from './pricing';

test('high context reservation covers all misses, bounded output and default writes', () => {
  expect(bound('gpt-6-luna', 1024)).toBe(263268000n);
  expect(bound('claude-opus-5-5', 1024)).toBe(5020480000n);
  expect(() => bound('unspecified', 1)).toThrow();
  expect(() => bound('gpt-6-luna', 0)).toThrow();
});
test('retail debit treats reasoning as part of output and uses whole-prompt thresholds', () => {
  const details = { cached_tokens: 4000, cache_write_tokens: 2000 };
  const usage = {
    input_tokens: 6000,
    input_tokens_details: details,
    output_tokens: 500,
    output_tokens_details: { reasoning_tokens: 200 },
  };
  expect(cost('gpt-6.1-terra', usage)).toBe(5200000n);
  expect(cost('gpt-6.1-terra', { ...usage, input_tokens: 272001 })).toBe(541152000n);
  expect(() => cost('gpt-6.1-terra', { ...usage, input_tokens: 100 })).toThrow();
  expect(() =>
    cost('gpt-6.1-terra', { ...usage, input_tokens_details: { cached_tokens: 0 } }),
  ).toThrow();
  expect(() => cost('gpt-6.1-terra', { ...usage, output_tokens: -1 })).toThrow();
});
test('Claude creation and cache read are additive, unsupported charges rejected', () => {
  const usage = {
    input_tokens: 10,
    cache_creation_input_tokens: 2000,
    cache_read_input_tokens: 4000,
    output_tokens: 500,
  };
  expect(cost('claude-sonnet-5-5', usage)).toBe(10420000n);
  expect(() =>
    cost('claude-sonnet-5-5', { ...usage, server_tool_use: { web_search_requests: 1 } }),
  ).toThrow();
});

test('cache counts must be unambiguous even when every count is zero', () => {
  const base = { input_tokens: 1, output_tokens: 1 };
  const details = { cached_tokens: 0, cache_write_tokens: 0 };
  const openai = { ...base, input_tokens_details: details };
  const claude = { ...base, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const creation = { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 };
  expect(cost('gpt-6-luna', openai)).toBe(600n);
  expect(cost('claude-haiku-5-5', { ...claude, cache_creation: creation })).toBe(600n);
  for (const extra of [
    { cache_read_input_tokens: 0 },
    { cache_creation_input_tokens: 0 },
    { cache_creation: creation },
  ]) {
    expect(() => cost('gpt-6-luna', { ...openai, ...extra })).toThrow('ambiguous usage');
  }
  expect(() => cost('claude-haiku-5-5', { ...claude, input_tokens_details: details })).toThrow(
    'ambiguous usage',
  );
});
