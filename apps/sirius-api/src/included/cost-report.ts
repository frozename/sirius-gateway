import { z } from 'zod';
type Kind = 'openai' | 'anthropic';
type Read = (url: URL, init: RequestInit) => Promise<Response>;
const complete = z.object({
  has_more: z.literal(false),
  next_page: z.null().optional(),
});
const amount = z
  .string()
  .max(30)
  .regex(/^(0|[1-9]\d*)(\.\d+)?([eE]-?\d{1,2})?$/);
const buckets = complete.extend({
  object: z.literal('page'),
  data: z
    .array(
      z.object({
        object: z.literal('bucket'),
        start_time: z.int(),
        end_time: z.int(),
        results: z.array(
          z.object({
            object: z.literal('organization.costs.result'),
            amount: z.object({ currency: z.literal('usd'), value: amount }),
          }),
        ),
      }),
    )
    .min(1)
    .max(32),
});
const analytics = complete.extend({
  data_refreshed_at: z.iso.datetime({ offset: true }),
  data: z
    .array(
      z.object({
        cost: z.object({
          currency: z.literal('USD'),
          amount: z.string().regex(/^\d{1,15}\.\d{6}$/),
        }),
      }),
    )
    .length(1),
});
function nanos(raw: string, scale: number) {
  const [decimal = '', exponent = '0'] = raw.toLowerCase().split('e');
  const [whole = '', fraction = ''] = decimal.split('.');
  const digits = BigInt(whole + fraction);
  const shift = scale + Number(exponent) - fraction.length;
  const divisor = 10n ** BigInt(Math.max(0, -shift));
  if (digits % divisor) throw Error('sub-nano precision');
  return (digits * 10n ** BigInt(Math.max(0, shift))) / divisor;
}
export async function collectCosts(
  kind: Kind,
  start: number,
  end: number,
  key: string,
  read: Read = fetch,
) {
  if (
    !key.trim() ||
    ![start, end].every(
      (t) => Number.isSafeInteger(t) && t > 0 && t % 3600000 === 0,
    ) ||
    end <= start ||
    end - start > 31 * 86400000
  )
    throw Error('invalid reporting window');
  const open = kind === 'openai';
  const url = new URL(
    open
      ? 'https://api.openai.com/v1/organization/costs'
      : 'https://api.anthropic.com/v1/organizations/analytics/cost',
  );
  const headers = new Headers();
  if (open) {
    headers.set('authorization', 'Bearer ' + key);
    url.search = new URLSearchParams({
      start_time: String(start / 1000),
      end_time: String(end / 1000),
      bucket_width: '1d',
      limit: '32',
    }).toString();
  } else {
    headers.set('x-api-key', key);
    headers.set('anthropic-version', '2023-06-01');
    headers.set('anthropic-beta', 'analytics-usage-cost-2026-08-24');
    url.search = new URLSearchParams({
      starting_at: new Date(start).toISOString(),
      ending_at: new Date(end).toISOString(),
    }).toString();
  }
  const response = await read(url, {
    method: 'GET',
    redirect: 'error',
    headers,
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok || response.redirected || !response.body)
    throw Error('cost report unavailable');
  let size = 0;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let body = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 1024 * 1024) {
      await reader.cancel();
      throw Error('report too large');
    }
    body += decoder.decode(value, { stream: true });
  }
  // Preserve the source decimal for OpenAI numeric USD values.
  const page: unknown = JSON.parse(
    body + decoder.decode(),
    (k: string, v: unknown, ctx?: { source?: string }) =>
      k === 'value' && typeof v === 'number' ? ctx?.source : v,
  );
  let total = 0n;
  let refreshedAt: number | null = null;
  if (open) {
    let cursor = start;
    for (const bucket of buckets.parse(page).data) {
      if (
        bucket.start_time * 1000 !== cursor ||
        bucket.end_time <= bucket.start_time ||
        bucket.end_time - bucket.start_time > 86400
      )
        throw Error('discontinuous report');
      cursor = bucket.end_time * 1000;
      for (const row of bucket.results) total += nanos(row.amount.value, 9);
    }
    if (cursor !== end) throw Error('partial window');
  } else {
    const report = analytics.parse(page);
    refreshedAt = Date.parse(report.data_refreshed_at);
    if (refreshedAt < start || refreshedAt > Date.now() + 60000)
      throw Error('stale data');
    total = nanos(report.data[0]!.cost.amount, 7);
  }
  return {
    kind,
    start,
    end,
    costNanos: total.toString(),
    refreshedAt,
    paidNanos: null,
    grantBalanceNanos: null,
  };
}
