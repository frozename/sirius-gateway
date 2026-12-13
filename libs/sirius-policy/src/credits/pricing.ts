import { z } from 'zod';

// USD nanos/token, global standard text, default cache lifetime only.
// https://developers.openai.com/api/docs/pricing
// https://platform.claude.com/docs/en/about-claude/pricing
export const version = '-global-standard-20261212';
export const rates = {
  'gpt-6-luna': [100n, 10n, 125n, 500n],
  'gpt-6.1-terra': [1000n, 50n, 1250n, 5000n],
  'gpt-6.2-sol': [2000n, 100n, 2500n, 10000n],
  'claude-haiku-5-5': [100n, 10n, 125n, 500n],
  'claude-sonnet-5-5': [2000n, 100n, 2500n, 10000n],
  'claude-opus-5-5': [4000n, 200n, 5000n, 20000n],
} as const;
const tokens = z.int().min(0).max(1050000);
const usageSchema = z.object({
  input_tokens: tokens,
  output_tokens: tokens.max(128000),
  service_tier: z.enum(['standard', 'default']).optional(),
  cache_read_input_tokens: tokens.optional(),
  cache_creation_input_tokens: tokens.optional(),
  cache_creation: z
    .object({ ephemeral_1h_input_tokens: z.literal(0), ephemeral_5m_input_tokens: tokens })
    .optional(),
  input_tokens_details: z
    .object({
      cached_tokens: tokens,
      cache_write_tokens: tokens,
      cache_write_tokens_details: z
        .object({ ttl_12h_tokens: z.literal(0), ttl_30m_tokens: tokens })
        .optional(),
    })
    .optional(),
  output_tokens_details: z.object({ reasoning_tokens: tokens.optional() }).optional(),
  server_tool_use: z.never().optional(),
});
function rate(model: string, total: number) {
  if (!Object.hasOwn(rates, model)) throw Error('no rate');
  const [base, read, write, out] = rates[model as keyof typeof rates];
  const long = model.startsWith('gpt-') && total > 272000;
  const factor = long ? 2n : model === 'claude-haiku-5-5' && total > 100000 ? 5n : 1n;
  return {
    base: base * factor,
    read: read * factor,
    write: write * factor,
    out: long ? (out * 3n) / 2n : out * factor,
  };
}
export function bound(model: string, max: number) {
  const total = model.startsWith('gpt-') ? 1050000 : 1000000;
  const price = rate(model, total);
  return price.write * BigInt(total) + price.out * BigInt(tokens.min(1).max(128000).parse(max));
}
export function cost(model: string, usage: unknown) {
  const u = usageSchema.parse(usage);
  const openai = model.startsWith('gpt-');
  const d = u.input_tokens_details;
  const mixed = openai
    ? u.cache_read_input_tokens !== undefined ||
      u.cache_creation_input_tokens !== undefined ||
      u.cache_creation !== undefined
    : d !== undefined;
  if (mixed) throw Error('ambiguous usage');
  const reads = openai ? d?.cached_tokens : u.cache_read_input_tokens;
  const writes = openai ? d?.cache_write_tokens : u.cache_creation_input_tokens;
  if (
    reads === undefined ||
    writes === undefined ||
    (d?.cache_write_tokens_details && d.cache_write_tokens_details.ttl_30m_tokens !== writes) ||
    (u.cache_creation && u.cache_creation.ephemeral_5m_input_tokens !== writes) ||
    (u.output_tokens_details?.reasoning_tokens ?? 0) > u.output_tokens
  )
    throw Error('incomplete usage');
  const plain = openai ? u.input_tokens - reads - writes : u.input_tokens;
  const total = plain + reads + writes;
  if (plain < 0 || total > (openai ? 1050000 : 1000000)) throw Error('invalid usage');
  const price = rate(model, total);
  return (
    BigInt(plain) * price.base +
    BigInt(reads) * price.read +
    BigInt(writes) * price.write +
    BigInt(u.output_tokens) * price.out
  );
}
