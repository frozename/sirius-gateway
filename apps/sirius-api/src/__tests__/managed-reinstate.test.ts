import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { admin } from '../included/admin';
import { digest } from '../included/config';
import { Ledger } from '@sirius/policy/credits/ledger';

const root = join(import.meta.dir, '../../../..');
const entry = join(root, 'apps/sirius-api/src/included/admin.ts');

// The owner's terminal: the real CLI entrypoint with stdin.
function cli(args: string[], stdin: unknown) {
  const p = Bun.spawnSync([process.execPath, '--no-env-file', entry, ...args], {
    cwd: root,
    env: { ...process.env },
    stdin: Buffer.from(JSON.stringify(stdin)),
  });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

test('owner reinstates a supervision-stopped pool id end to end through the admin entrypoint', async () => {
  const dir = mkdtempSync(tmpdir() + '/included-reinstate-');
  const old = { ...process.env };
  const key = crypto.randomUUID();
  try {
    Object.assign(process.env, {
      LLAMACTL_PROVIDERS_FILE: dir + '/inventory',
      SIRIUS_INCLUDED_DB: dir + '/ledger',
      SIRIUS_INCLUDED_POLICY: dir + '/policy',
      SIRIUS_INCLUDED_O: key,
    });
    const yaml = await Bun.file(root + '/docs/contracts/managed-inference/v1/disabled.yaml').text();
    writeFileSync(dir + '/inventory', yaml.replaceAll('DISABLED', 'CONSERVATIVE_INCLUDED_ONLY'));
    writeFileSync(
      dir + '/policy',
      JSON.stringify({
        schemaVersion: 1,
        clients: [
          {
            name: 'public',
            tokenHash: digest('synthetic'),
            classification: 'public',
            aliases: ['openai-fast'],
            limitNanos: '500000000',
            maxOutput: 1024,
            approvals: [
              {
                resource: 'openai-fast',
                digest: admin(['body'], { model: 'openai-fast', input: 'test' }),
              },
            ],
          },
        ],
      }),
    );
    expect(admin(['init'])).toBe(true);
    const manifestHash = admin(['manifest']) as string;
    const pool = 'review-a';
    const now = Date.now();
    const g = {
      poolId: pool,
      org: 'example',
      lot: 'lot',
      kind: 'openai',
      generation: 1,
      revision: 1,
      issuedAt: now - 5000,
      observedAt: now,
      expiresAt: now + 86400000,
      evidenceUntil: now + 3600000,
      grantNanos: '80000000000',
      remainingNanos: '80000000000',
      limitNanos: '72000000000',
      marginNanos: '8010000000',
      externalNanos: '0',
      proof: digest('statement 1'),
      isolated: true,
      noPaidLiability: true,
      autoRecharge: false,
      noPurchasedFunds: true,
      exclusive: true,
      pricesConfirmed: true,
      manifestHash,
    };
    const permit = (revision: number, label: string) => ({
      revision,
      manifestHash,
      proof: digest(label),
    });
    expect(admin(['import'], g)).toBe(true);
    expect(admin(['authorize-conservative', pool], permit(1, 'permit 1'))).toBe(true);
    const request = (k: string) => ({
      kind: g.kind,
      credentialHash: digest(key),
      poolId: pool,
      generation: 1,
      manifestHash,
      model: 'openai-fast',
      consumer: 'agent',
      key: k,
      digest: digest(k),
      cap: 5000n,
      limit: 10000000n,
      conservative: true,
    });
    // A conservative call whose hold outlives the supervision threshold.
    let db = new Ledger(process.env.SIRIUS_INCLUDED_DB!);
    const id = db.reserve(request('first'))!;
    db.close();
    expect(id).toBeString();
    const raw = new Database(process.env.SIRIUS_INCLUDED_DB!, { readwrite: true });
    raw.run('UPDATE attempts SET sent=sent-180000 WHERE id=?', [id]);
    raw.close();
    expect(admin(['supervise', pool])).toMatchObject({ state: 'suspended' });
    const evidence = { reason: 'final invoice matched the held attempt', proof: digest('owner') };
    // Refused while the hold is open: the CLI names why on stderr.
    let r = cli(['reinstate', pool], evidence);
    expect(r.code).toBe(1);
    expect(r.err).toContain('Reinstate refused: 1 open attempt(s)');
    expect(
      admin(['resolve', pool], { id, actualNanos: '5000', proof: digest('final liability') }),
    ).toBe(true);
    r = cli(['reinstate', pool], evidence);
    expect(r.err).toMatch(/Reinstate refused: no statement imported after stop #\d+/);
    await Bun.sleep(3);
    const t = Date.now();
    expect(
      admin(['import'], {
        ...g,
        revision: 2,
        observedAt: t,
        evidenceUntil: t + 3600000,
        proof: digest('statement 2'),
      }),
    ).toBe(true);
    // Without reinstate the timer stop still refuses authorization.
    expect(admin(['authorize-conservative', pool], permit(2, 'permit 2'))).toBe(false);
    r = cli(['reinstate', pool], { reason: '', proof: evidence.proof });
    expect(r.code).toBe(1);
    expect(r.err).toContain('Reinstate refused: stdin must be');
    r = cli(['reinstate', pool], evidence);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ reinstated: true, revision: 2 });
    const history = admin(['history', pool]) as { action: string; detail: any }[];
    const event = history.at(-1)!;
    expect(event.action).toBe('reinstate');
    expect(event.detail).toMatchObject({
      reason: evidence.reason,
      proof: evidence.proof,
      revision: 2,
      stops: [{ reason: 'unconfirmed after transport deadline' }],
    });
    expect(admin(['audit', pool])).toMatchObject({
      state: 'suspended',
      lastReinstate: { revision: 2, covers: event.detail.covers },
    });
    // Reinstate never authorizes; the owner still runs authorize-conservative.
    expect(admin(['authorize-conservative', pool], permit(2, 'permit 2'))).toBe(true);
    expect(admin(['audit', pool])).toMatchObject({ state: 'ready', openAttempts: 0 });
    db = new Ledger(process.env.SIRIUS_INCLUDED_DB!);
    try {
      const served = db.reserve(request('served'))!;
      expect(served).toBeString();
      expect(db.settle(served, 1200n, digest('usage'))).toBe(true);
    } finally {
      db.close();
    }
    expect(admin(['audit', pool])).toMatchObject({ state: 'ready', openAttempts: 0 });
    // Reinstate on a serving pool is refused.
    expect(cli(['reinstate', pool], { ...evidence, proof: digest('again') }).err).toContain(
      'pool is not stopped',
    );
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k];
    Object.assign(process.env, old);
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);
