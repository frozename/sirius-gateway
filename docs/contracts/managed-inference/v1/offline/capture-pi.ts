// Loopback recorder for the exact request bodies Pi 1.6.0 emits with
// client-side function tools enabled. Runs the installed pi CLI headless
// against a canned SSE provider; no real upstream is contacted. Usage:
//   bun capture-pi.ts <pi-package-dir> <out-dir> [node-binary]
import { mkdirSync, writeFileSync } from 'node:fs';
const [pkg, out, node = 'node'] = process.argv.slice(2);
if (process.env.NODE_ENV !== 'test' || !process.env.HOME || !pkg || !out)
  throw Error('requires isolated test home, the pi package dir and an output dir');
const root = process.env.HOME + '/capture';
const work = root + '/work';
mkdirSync(work, { recursive: true });
mkdirSync(root + '/sessions', { recursive: true });
mkdirSync(root + '/profile', { recursive: true });
writeFileSync(work + '/fixture.txt', 'fixture line one\nfixture line two\n');
const seen: Record<string, number> = {};
const settings = {
  extensions: ['-builtin:mcp', '-builtin:llama.cpp', '-builtin:codemode', '-builtin:tool-search'],
  retry: { enabled: false },
  enableInstallTelemetry: false,
};
const canned = (route: string, count: number, model: string) => {
  const call = count <= 2;
  const args = JSON.stringify({ path: 'fixture.txt' });
  const events =
    route === 'messages'
      ? [
          {
            type: 'message_start',
            message: {
              type: 'message',
              role: 'assistant',
              id: 'msg_' + count,
              model,
              content: [],
              usage: {
                input_tokens: 100 * count,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                output_tokens: 1,
              },
            },
          },
          ...(call
            ? [
                {
                  type: 'content_block_start',
                  index: 0,
                  content_block: { type: 'tool_use', id: 'toolu_' + count, name: 'read', input: {} },
                },
                {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'input_json_delta', partial_json: args },
                },
              ]
            : [
                {
                  type: 'content_block_start',
                  index: 0,
                  content_block: { type: 'text', text: '' },
                },
                {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'text_delta', text: 'APPROVED' },
                },
              ]),
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: call ? 'tool_use' : 'end_turn' },
            usage: { output_tokens: 20 },
          },
          { type: 'message_stop' },
        ]
      : [
          {
            type: 'response.created',
            response: { id: 'resp_' + count, status: 'in_progress', model },
          },
          ...(call
            ? [
                {
                  type: 'response.output_item.added',
                  output_index: 0,
                  item: {
                    type: 'function_call',
                    id: 'fc_' + count,
                    call_id: 'call_' + count,
                    name: 'read',
                    arguments: '',
                    status: 'in_progress',
                  },
                },
                {
                  type: 'response.function_call_arguments.delta',
                  item_id: 'fc_' + count,
                  output_index: 0,
                  delta: args,
                },
                {
                  type: 'response.output_item.done',
                  output_index: 0,
                  item: {
                    type: 'function_call',
                    id: 'fc_' + count,
                    call_id: 'call_' + count,
                    name: 'read',
                    arguments: args,
                    status: 'completed',
                  },
                },
              ]
            : [
                {
                  type: 'response.output_item.added',
                  output_index: 0,
                  item: { type: 'message', id: 'msg_' + count, role: 'assistant', content: [] },
                },
                {
                  type: 'response.content_part.added',
                  item_id: 'msg_' + count,
                  output_index: 0,
                  content_index: 0,
                  part: { type: 'output_text', text: '' },
                },
                {
                  type: 'response.output_text.delta',
                  item_id: 'msg_' + count,
                  output_index: 0,
                  content_index: 0,
                  delta: 'APPROVED',
                },
                {
                  type: 'response.output_item.done',
                  output_index: 0,
                  item: {
                    type: 'message',
                    id: 'msg_' + count,
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'APPROVED' }],
                  },
                },
              ]),
          {
            type: 'response.completed',
            response: {
              id: 'resp_' + count,
              model,
              status: 'completed',
              usage: {
                input_tokens: 100 * count,
                input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
                output_tokens: 20,
                total_tokens: 100 * count + 20,
              },
            },
          },
        ];
  return new Response(
    events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
};
for (const route of ['messages', 'responses'] as const) {
  const claude = route === 'messages';
  const id = claude ? 'anthropic-fast' : 'openai-fast';
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const raw = await req.text();
      const n = (seen[route] = (seen[route] ?? 0) + 1);
      const body = JSON.parse(raw);
      writeFileSync(
        out + '/' + route + '-turn' + n + '.url.txt',
        req.method + ' ' + req.url + '\n',
      );
      writeFileSync(out + '/' + route + '-turn' + n + '.json', JSON.stringify(body, null, 2));
      return canned(route, n, body.model);
    },
  });
  try {
    writeFileSync(root + '/profile/settings.json', JSON.stringify(settings));
    writeFileSync(
      root + '/profile/models.json',
      JSON.stringify({
        providers: {
          llamactl: {
            baseUrl: 'http://127.0.0.1:' + server.port + '/included' + (claude ? '' : '/v1'),
            api: claude ? 'anthropic-messages' : 'openai-responses',
            apiKey: '$LLAMACTL_INCLUDED_TOKEN',
            models: [{ id, name: id, contextWindow: 81920, maxTokens: 4096 }],
          },
        },
      }),
    );
    const child = Bun.spawn(
      [
        node,
        pkg + '/dist/cli.js',
        '-p',
        'Read fixture.txt with the read tool, then answer APPROVED.',
        '--model',
        'llamactl/' + id,
        '--tools',
        'read,write,edit',
        '--no-session',
        '-nc',
        '-ns',
        '-np',
        '-ne',
        '--no-mcp',
        '--no-themes',
      ],
      {
        cwd: work,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          PI_CODING_AGENT_DIR: root + '/profile',
          PI_CODING_AGENT_SESSION_DIR: root + '/sessions',
          PI_OFFLINE: '1',
          PI_SKIP_VERSION_CHECK: '1',
          LLAMACTL_INCLUDED_TOKEN: crypto.randomUUID(),
        },
        stdout: 'inherit',
        stderr: 'inherit',
      },
    );
    const code = await Promise.race([
      child.exited,
      new Promise<number>((resolve) => setTimeout(() => resolve(-1), 120000)),
    ]);
    if (code !== 0) {
      child.kill();
      throw Error(route + ' capture exited ' + code);
    }
  } finally {
    await server.stop(true);
  }
  if ((seen[route] ?? 0) < 3) throw Error(route + ' captured only ' + (seen[route] ?? 0) + ' turns');
}
