import { createSecretResolver } from './secret-ref.js';
import { pollCosts } from './cost-poll.js';
import { join } from 'node:path';

process.umask(0o077);
const resolver = createSecretResolver();
const state = join(import.meta.dir, '../../state');
try {
  const report = await pollCosts(state, kind => {
    const name = 'sirius-billing-' + kind;
    const item = Bun.spawnSync(['/usr/bin/security', 'find-generic-password', '-s', name, '-a', 'sirius-billing'], {stdout:'ignore', stderr:'ignore'});
    if (item.exitCode !== 0) throw Error('billing item unavailable');
    return resolver.resolve('keychain:' + name + '/sirius-billing');
  });
  for(const r of report.reports) console.log(r.poolId, r.state, r.grant_vs_prepaid ?? 'unknown');
  for(const a of report.alerts ?? []) console.log('alert', a.signal, a.pool);
  if (report.reports.some(r=>r.state!=='aligned') || (report.alerts?.length ?? 0)) process.exitCode = 2;
} catch {
  console.error('Cost observation unavailable');
  process.exitCode = 1;
}
