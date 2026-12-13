import { fake } from './events';
import { mkdirSync, writeFileSync } from 'node:fs';
const root = process.env.HOME;
const [pen, pi] = process.argv.slice(2);
const { createStdioAcpAdapter } = await import(import.meta.dir + '/core/src/adapters/registry.js');
const { AgentConfigSchema } = await import(import.meta.dir + '/core/src/config/types.js');
const dir = root + '/mock-' + process.argv[4];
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
const profile = import.meta.dir + '/';
const config = (await Bun.file(profile + id + '.json').text()).replace(
  'https://llamactl.invalid',
  origin,
);
await Bun.write(dir + '/profile/models.json', config);
await Bun.write(dir + '/profile/settings.json', await Bun.file(profile + 'settings.json').text());
const launch = await Bun.file(profile + 'launch.sh').text();
if (!launch.includes('--no-install --no-env-file')) throw Error('unexpected launcher');
await Bun.write(
  dir + '/launch.sh',
  launch.replace('--no-env-file', '--no-env-file --preload "$HOME/loopback.ts"'),
);
await Bun.write(dir + '/loopback.ts', await Bun.file(profile + 'loopback.ts').text());
writeFileSync(dir + '/token', process.env.TRIAL + '\n', { mode: 0o600 });
const seat = AgentConfigSchema.parse(
  JSON.parse(await Bun.file(profile + 'seat.json').text(), (_, v) =>
    typeof v === 'string'
      ? v
          .replaceAll('@HOME@', dir)
          .replaceAll('@PI@', pi + '/bridge')
          .replaceAll('@PI_PACKAGE@', pi + '/runtime/node_modules/@earendil-works/pi-coding-agent')
          .replaceAll('@ALIAS@', id)
          .replaceAll('@BUN@', process.execPath)
      : v,
  ),
);
const { AgentsConfigSchema } = await import(profile + 'agents.js');
if (!AgentsConfigSchema.safeParse({ agents: [seat] }).success)
  throw Error('worker config mismatch');
if (seat.adapter !== 'stdio-acp' || seat.roles.length !== 0 || seat.max_in_flight !== 1)
  throw Error('unsafe seat');
const acp = createStdioAcpAdapter({ ...seat.options, unsetEnv: Object.keys(process.env) });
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
