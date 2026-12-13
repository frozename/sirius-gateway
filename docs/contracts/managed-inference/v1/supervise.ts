// Companion to the bundled admin entrypoint. Run with a private home and no provider credentials.
import { renameSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

process.umask(0o077);
const root = dirname(import.meta.dir);
const file = join(root, 'state', 'supervision.json');
const entry = join(import.meta.dir, 'admin.js');
const digest = createHash('sha256').update(readFileSync(entry)).digest('hex');
if (digest !== process.env.SIRIUS_SUPERVISOR_DIGEST) throw Error('release mismatch');
const { admin } = await import(pathToFileURL(entry).href);
const pools = process.argv.slice(2);
if (!pools.length) throw Error('missing pool');
const reports = pools.map((pool) => {
  try {
    return admin(['supervise', pool]);
  } catch {
    return { poolId: pool, state: 'unknown', alerts: ['ledger_unavailable'] };
  }
});
async function health(port: number) {
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/health', {
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    const data = await r.json();
    return (
      r.ok &&
      data.status === 'ok' &&
      (port === 7947
        ? Number.isInteger(data.bindings) && data.bindings > 0
        : data.service === 'sirius-gateway' && data.profile === 'included-loopback')
    );
  } catch {
    return false;
  }
}
const [local, cloud] = await Promise.all([health(7947), health(17967)]);
const at = Date.now();
const snapshot = { at, validUntil: at + 180000, local, cloud, reports };
const temporary = file + '.' + process.pid;
writeFileSync(temporary, JSON.stringify(snapshot) + '\n', { flag: 'wx', mode: 0o600 });
renameSync(temporary, file);
if (!local || !cloud || reports.some((r) => r.alerts.length)) process.exitCode = 2;
