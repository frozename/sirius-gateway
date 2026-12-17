import { mkdtempSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { agenticRoundTrip } from './agentic';
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const pkg = import.meta.dir;
const [gateway, pi] = process.argv.slice(2) as [string, string];
if (!gateway || !pi) throw Error('usage: rehearse.ts <gateway> <pi-fleet>');
const deployed = await Bun.file(gateway).text();
if (hash(deployed) !== 'e1e5fa7ae4d12c28cdf1a27ebbe33021bdb06a592331a55f609e00ab48adbdb3')
  throw Error('unexpected gateway revision');
const anchor =
  '    if (!url.pathname.startsWith("/v1/"))\n      return new Response(null, { status: 404 });';
if (deployed.split(anchor).length !== 2) throw Error('gateway entry');
const patched = deployed.replace(
  anchor,
  '    if (url.pathname.startsWith("/included/")) { server.timeout(request,105); return (await import("./relay.js")).relayIncluded(request,url); }\n' +
    anchor,
);
await Bun.write(pkg + '/candidate.js', patched);
process.umask(0o077);
const dir = mkdtempSync(pkg + '/test-');
const env = {
  HOME: dir,
  PATH: '/usr/bin:/bin',
  NODE_ENV: 'production',
  SIRIUS_LOG_LEVEL: 'silent',
  OFFLINE_FIXTURE: 'yes',
};
const token = crypto.randomUUID(),
  internal = crypto.randomUUID();
async function spawn(args: string[], extra: Record<string, string> = {}, stdin: unknown = null) {
  const child = Bun.spawn([process.execPath, '--no-install', '--no-env-file', ...args], {
    env: { ...env, ...extra },
    cwd: dir,
    stdin: stdin ? new Blob([JSON.stringify(stdin)]) : 'ignore',
    stderr: 'inherit',
    stdout: 'pipe',
  });
  const output = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw Error('failed ' + args[0] + ' ' + args[1]);
  return output.trim();
}
const driver = (kind: string, port = '') =>
  spawn(['--preload', pkg + '/loopback.ts', pkg + '/driver.ts', pkg, pi, kind, port], {
    TRIAL: token,
  });
const approvals: { resource: string; digest: unknown }[] = [];
for (const kind of ['claude', 'openai']) {
  if ((await driver(kind)) !== 'APPROVED') throw Error('capture');
  const body = await Bun.file(dir + (kind === 'claude' ? '/a.json' : '/o.json')).json();
  if (body.tools?.length) throw Error('unexpected tools');
  approvals.push({
    resource: body.model,
    digest: JSON.parse(await spawn([pkg + '/admin.js', 'body'], {}, body)),
  });
}
console.log(
  'tool-free captures',
  approvals.map((a) => a.resource),
);
const ports = [];
for (let n = 0; n < 2; n++)
  ports.push(Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() }));
const [s, l] = ports.map((x) => x.port);
const base = 'http://127.0.0.1:' + l;
const db = {
  LLAMACTL_PROVIDERS_FILE: dir + '/inventory',
  SIRIUS_INCLUDED_POLICY: dir + '/policy',
  SIRIUS_INCLUDED_DB: dir + '/db',
  SIRIUS_INCLUDED_O: crypto.randomUUID(),
  SIRIUS_INCLUDED_A: crypto.randomUUID(),
};
await Bun.write(
  db.LLAMACTL_PROVIDERS_FILE,
  (await Bun.file(pkg + '/disabled.yaml').text()).replaceAll('DISABLED', 'STRICT_INCLUDED_ONLY'),
);
await Bun.write(
  db.SIRIUS_INCLUDED_POLICY,
  JSON.stringify({
    schemaVersion: 1,
    clients: [
      {
        name: 'fixture',
        tokenHash: hash(internal),
        classification: 'public',
        aliases: approvals.map((a) => a.resource),
        limitNanos: '1000000000',
        maxOutput: 4096,
        approvals,
      },
    ],
  }),
);
const admin = async (cmd: string, pool: string[] = [], input: unknown = null): Promise<any> =>
  JSON.parse(await spawn([pkg + '/admin.js', cmd, ...pool], db, input));
await admin('init');
const manifestHash = await admin('manifest');
const now = Date.now();
for (const kind of ['openai', 'anthropic']) {
  await admin('import', [], {
    poolId: kind === 'openai' ? 'review-a' : 'review-b',
    kind,
    org: 'offline',
    lot: 'fixture',
    generation: 1,
    revision: 1,
    issuedAt: now - 10000,
    observedAt: now,
    expiresAt: now + 86400000,
    evidenceUntil: now + 300000,
    grantNanos: '2000000000',
    remainingNanos: '2000000000',
    limitNanos: '1000000000',
    marginNanos: '100000000',
    externalNanos: '0',
    proof: hash('synthetic'),
    manifestHash,
    isolated: true,
    noPaidLiability: true,
    autoRecharge: false,
    noPurchasedFunds: true,
    exclusive: true,
    pricesConfirmed: true,
  });
}
writeFileSync(dir + '/internal', internal, { mode: 0o600 });
await Bun.write(
  dir + '/relay',
  JSON.stringify({
    schemaVersion: 1,
    port: s,
    clients: [{ tokenHash: hash(token), tokenFile: dir + '/internal' }],
  }),
);
await Bun.write(dir + '/bindings', '[]');
const workers: Bun.Subprocess[] = [];
const start = (args: string[], cfg: Record<string, string>) => {
  const p = Bun.spawn([process.execPath, '--no-install', '--no-env-file', ...args], {
    cwd: dir,
    env: { ...env, ...cfg },
    stdout: 'ignore',
    stderr: 'inherit',
  });
  workers.push(p);
  return p;
};
const stop = async (p: Bun.Subprocess) => {
  if (p.exitCode === null) p.kill();
  await p.exited;
};
async function ready(url: string) {
  for (let i = 0; i < 80; i++) {
    const r = await fetch(url + '/health', { signal: AbortSignal.timeout(500) }).catch(() => null);
    if (r?.ok) return;
    await Bun.sleep(50);
  }
  throw Error('not ready');
}
const cap = () =>
  fetch(base + '/included/v1/capacity', { headers: { authorization: 'Bearer ' + token } });
try {
  await ports[0]!.stop(true);
  const sirius = start(['--preload', pkg + '/fiction.ts', pkg + '/sirius.js'], {
    ...db,
    SIRIUS_HOST: '127.0.0.1',
    SIRIUS_PROFILE: 'included-loopback',
    SIRIUS_PORT: String(s),
    SIRIUS_INCLUDED_ENABLE: '1',
  });
  await ready('http://127.0.0.1:' + s);
  await ports[1]!.stop(true);
  const gc = {
    FLEET_PROFILE_CONFIG: dir + '/no-config',
    FLEET_PROFILE_BINDINGS: dir + '/bindings',
    FLEET_PROFILE_PORT: String(l),
    LLAMACTL_INCLUDED_RELAY_FILE: dir + '/relay',
  };
  const agent = start(['--preload', pkg + '/loopback.ts', pkg + '/candidate.js'], gc);
  await ready(base);
  if (
    ((await (await cap()).json()) as any).resources.filter((r: any) => r.freeSlots === 1).length !==
    2
  )
    throw Error('capacity');
  for (const kind of ['claude', 'openai']) {
    const result = await driver(kind, String(l));
    if (result !== 'APPROVED') throw Error('native trial');
    const entries = await admin('history', [kind === 'claude' ? 'review-b' : 'review-a']);
    const settlements = entries.filter((e: any) => e.action === 'settled');
    if (settlements.length !== 1 || settlements[0].detail.actual !== '2500')
      throw Error('settlement');
    await admin('reconcile', [kind === 'claude' ? 'review-b' : 'review-a'], {
      org: 'offline',
      lot: 'fixture',
      revision: 1,
      observedAt: Date.now(),
      remainingNanos: '1999997500',
      paidDeltaNanos: '0',
      externalNanos: '0',
      proof: hash('synthetic report ' + kind),
    });
    console.log(kind, 'verified and reconciled 1 synthetic charge');
  }
  if (((await (await cap()).json()) as any).resources.some((r: any) => r.freeSlots))
    throw Error('spent');
  const archive = dir + '/checkpoint';
  const receipt = await admin('backup', [archive]);
  for (const pool of ['review-a', 'review-b']) {
    const report = await admin('audit', [pool]);
    if (!report.reconciled || report.reportedPaidNanos !== '0' || report.openAttempts !== 0)
      throw Error('audit');
  }
  await stop(sirius);
  db.SIRIUS_INCLUDED_DB = dir + '/recovery';
  await admin('restore', [archive], receipt);
  for (const pool of ['review-a', 'review-b']) {
    const report = await admin('audit', [pool]);
    if (
      report.state !== 'suspended' ||
      report.reconciled ||
      report.spentNanos !== '2500' ||
      report.usableNanos !== '0'
    )
      throw Error('recovery');
  }
  console.log('PASS verified backup and suspended recovery for both pools');
  if ((await cap()).status !== 503 || !(await fetch(base + '/health')).ok) throw Error('isolation');
  await stop(agent);
  start(['--preload', pkg + '/loopback.ts', gateway], gc);
  await ready(base);
  if ((await cap()).status !== 404) throw Error('rollback');
  console.log('PASS disabled after rollback, original health available, no live bindings');
  for (const line of await agenticRoundTrip(pkg, dir)) console.log(line);
} finally {
  for (const p of workers) await stop(p);
}
