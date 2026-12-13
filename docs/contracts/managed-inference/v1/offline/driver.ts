import { fake } from './events';
import { mkdirSync } from 'node:fs';
const root = process.env.HOME;
const [pen, pi] = process.argv.slice(2);
const { StdioAcpAdapter } = await import(pen + '/packages/agentchat/src/adapters/stdio-acp.ts');
const dir = root + '/mock';
for (const name of ['profile', 'work', 'sessions'])
  mkdirSync(dir + '/' + name, { recursive: true });
const claude = process.argv[4] === 'claude';
const id = claude ? 'anthropic-fast' : 'openai-fast';
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const raw = await req.text();
    await Bun.write(root + (claude ? '/a.json' : '/o.json'), raw);
    return fake(JSON.parse(raw));
  },
});
const origin = 'http://127.0.0.1:' + (process.argv[5] || server.port);
const profile = pen + '/docs/included-inference/';
const config = (await Bun.file(profile + id + '.json').text()).replace(
  'https://llamactl.invalid',
  origin,
);
await Bun.write(dir + '/profile/models.json', config);
await Bun.write(dir + '/profile/settings.json', await Bun.file(profile + 'settings.json').text());
const acp = new StdioAcpAdapter({
  binary: process.execPath,
  args: [
    '--no-install',
    '--no-env-file',
    '--preload',
    import.meta.dir + '/loopback.ts',
    pi + '/dist/bin.js',
    '--quiet-startup',
    '--pi-package-dir',
    pi + '/node_modules/@earendil-works/pi-coding-agent',
    '--agent-dir',
    dir + '/profile',
    '--session-dir',
    dir + '/sessions',
    '--model',
    'llamactl/' + id,
  ],
  cwd: dir + '/work',
  model: 'llamactl/' + id,
  env: {
    LLAMACTL_INCLUDED_TOKEN: process.env.TRIAL ?? crypto.randomUUID(),
    PI_SKIP_VERSION_CHECK: '1',
    PI_OFFLINE: '1',
  },
  requestTimeoutMs: 12000,
  fsReadTextFile: false,
  fsWriteTextFile: false,
  terminal: false,
  allowed_tools: [],
});
try {
  const result = await acp.dispatch({
    prompt: 'Respond APPROVED',
    conversation: { id: 'public', project_id: null },
    config: {},
    signal: AbortSignal.timeout(16000),
    handoff_id: 'fixture',
  });
  console.log(result.text.slice(0, 220));
  if (result.text !== 'APPROVED') process.exitCode = 1;
} finally {
  await server.stop(true);
}
