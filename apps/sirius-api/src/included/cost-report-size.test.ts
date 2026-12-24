import { expect, test } from 'bun:test';
import { collectCosts } from './cost-report';
const start = Date.UTC(2026, 11, 12);
const end = start + 3600000;
const limit = 1024 * 1024;
const page = `{"object":"page","has_more":false,"next_page":null,"data":[{"object":"bucket","start_time":${start / 1000},"end_time":${end / 1000},"results":[{"object":"organization.costs.result","amount":{"value":1,"currency":"usd"}}]}]}`;
const padded = (bytes: number) => new TextEncoder().encode(page.padEnd(bytes, ' '));
function streamed(bytes: Uint8Array, chunk: number) {
  let cancelled = false,
    offset = 0;
  // A zero high-water mark pulls only on a pending read, so the stream is still open when the reader cancels it.
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (offset >= bytes.byteLength) return controller.close();
        controller.enqueue(bytes.subarray(offset, offset + chunk));
        offset += chunk;
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const response = { ok: true, redirected: false, body } as Response;
  return { response, cancelled: () => cancelled };
}
test('a report body of exactly one MiB is read in full', async () => {
  const body = streamed(padded(limit), 64 * 1024);
  const report = await collectCosts('openai', start, end, 'fixture', async () => body.response);
  expect(report.costNanos).toBe('1000000000');
  expect(body.cancelled()).toBe(false);
});
test('a report body one byte over one MiB is cancelled and refused', async () => {
  const body = streamed(padded(limit + 1), 64 * 1024);
  await expect(
    collectCosts('openai', start, end, 'fixture', async () => body.response),
  ).rejects.toThrow('report too large');
  expect(body.cancelled()).toBe(true);
});
