import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from './config';

// Pins the admin command-line entry: which commands read a JSON statement
// from stdin, how results and refusals map to stdout, stderr and the exit
// code, and the private umask it creates the ledger under. Each case runs the
// real entry in a child process with a clean environment on a temporary
// ledger; credentials are synthetic.
const root = join(import.meta.dir, '../../../..');
const entry = join(root, 'apps/sirius-api/src/included/admin.ts');
const template = readFileSync(
  join(root, 'docs/contracts/managed-inference/v1/disabled.yaml'),
  'utf8',
);
const INCLUDED =
  'Included administration refused. Check command, protected paths, inventory, evidence and statement schema.\n';
const SIMPLE =
  'Simple pool administration refused. Check command, inventory, amount and protected database path.\n';
const key = 'synthetic-' + crypto.randomUUID();
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sirius-admin-cli-'));
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, 'inventory'), template.replace('DISABLED', 'STRICT_INCLUDED_ONLY'));
  writeFileSync(
    join(dir, 'policy'),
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
              digest: digest(JSON.stringify({ model: 'openai-fast', input: 'synthetic' })),
            },
          ],
        },
      ],
    }),
  );
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function cli(args: string[], stdin?: string) {
  const p = Bun.spawnSync([process.execPath, '--no-env-file', entry, ...args], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      LLAMACTL_PROVIDERS_FILE: join(dir, 'inventory'),
      SIRIUS_INCLUDED_DB: join(dir, 'ledger'),
      SIRIUS_INCLUDED_POLICY: join(dir, 'policy'),
      SIRIUS_INCLUDED_O: key,
    },
    stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: p.exitCode,
    out: p.stdout.toString(),
    err: p.stderr.toString(),
  };
}
function statement(manifestHash: string) {
  const now = Date.now();
  return {
    poolId: 'review-a',
    kind: 'openai',
    org: 'synthetic-org',
    lot: 'synthetic-lot',
    generation: 1,
    revision: 1,
    issuedAt: now - 5000,
    observedAt: now,
    expiresAt: now + 86400000,
    evidenceUntil: now + 300000,
    grantNanos: '5000000000',
    remainingNanos: '5000000000',
    limitNanos: '500000000',
    marginNanos: '100000000',
    externalNanos: '0',
    proof: digest('synthetic-evidence'),
    isolated: true,
    noPaidLiability: true,
    autoRecharge: false,
    noPurchasedFunds: true,
    exclusive: true,
    pricesConfirmed: true,
    manifestHash,
  };
}

test('init creates a ledger readable only by its owner and prints true', () => {
  const r = cli(['init']);
  expect(r).toEqual({ code: 0, out: 'true\n', err: '' });
  expect(statSync(join(dir, 'ledger')).mode & 0o777).toBe(0o600);
  const again = cli(['init']);
  expect(again).toEqual({ code: 1, out: '', err: INCLUDED });
});

test('a command that takes no statement prints its JSON result and ignores stdin', () => {
  const manifest = cli(['manifest'], 'not json');
  expect(manifest.code).toBe(0);
  expect(manifest.err).toBe('');
  expect(JSON.parse(manifest.out)).toMatch(/^[a-f0-9]{64}$/);
  expect(cli(['init'], 'not json').code).toBe(0);
  expect(cli(['history', 'review-a'], 'not json')).toEqual({
    code: 0,
    out: '[]\n',
    err: '',
  });
});

test('import reads the statement from stdin; true exits 0, a refusal prints false and exits 1', () => {
  expect(cli(['init']).code).toBe(0);
  const manifestHash = JSON.parse(cli(['manifest']).out) as string;
  const stale = cli(['import'], JSON.stringify(statement(digest('a stale manifest'))));
  expect(stale).toEqual({ code: 1, out: 'false\n', err: '' });
  const ok = cli(['import'], JSON.stringify(statement(manifestHash)));
  expect(ok).toEqual({ code: 0, out: 'true\n', err: '' });
  const history = cli(['history', 'review-a']);
  expect(history.code).toBe(0);
  expect(history.out).not.toContain(digest(key));
  expect(JSON.parse(history.out)).toMatchObject([
    { pool: 'review-a', action: 'statement', detail: { poolId: 'review-a' } },
  ]);
});

test('import refuses a mismatched pool argument with a usage line, extra arguments with the fixed refusal', () => {
  // Killing mutations: dropping the pool comparison (exit 0, pool imported),
  // or printing the fixed refusal for a usage error (no usage line).
  expect(cli(['init']).code).toBe(0);
  const manifestHash = JSON.parse(cli(['manifest']).out) as string;
  const input = JSON.stringify(statement(manifestHash));
  const usage =
    'usage: admin import [<pool>] < statement.json (a pool argument must equal the statement poolId)\n';
  expect(cli(['import', 'review-b'], input)).toEqual({ code: 1, out: '', err: usage });
  expect(cli(['import', 'review-a', 'extra'], input)).toEqual({ code: 1, out: '', err: INCLUDED });
  expect(cli(['history', 'review-a'])).toEqual({ code: 0, out: '[]\n', err: '' });
  expect(cli(['import', 'review-a'], input)).toEqual({ code: 0, out: 'true\n', err: '' });
});

test('a statement command with empty or malformed stdin is refused without detail', () => {
  expect(cli(['init']).code).toBe(0);
  for (const stdin of ['', 'not json', '{"poolId":']) {
    expect(cli(['import'], stdin)).toEqual({ code: 1, out: '', err: INCLUDED });
  }
  expect(cli(['window'], '')).toEqual({ code: 1, out: '', err: INCLUDED });
});

test('errors print the fixed refusal for the command family and nothing else', () => {
  expect(cli(['bogus'])).toEqual({ code: 1, out: '', err: INCLUDED });
  expect(cli([])).toEqual({ code: 1, out: '', err: INCLUDED });
  expect(cli(['history', 'review-a'])).toEqual({
    code: 1,
    out: '',
    err: INCLUDED,
  });
  expect(cli(['init', 'review-a', 'extra'])).toEqual({
    code: 1,
    out: '',
    err: INCLUDED,
  });
  expect(cli(['simple', 'bogus'])).toEqual({ code: 1, out: '', err: SIMPLE });
  expect(cli(['simple'])).toEqual({ code: 1, out: '', err: SIMPLE });
});

test('a world-readable ledger directory is refused before the ledger is created', () => {
  chmodSync(dir, 0o755);
  expect(cli(['init'])).toEqual({ code: 1, out: '', err: INCLUDED });
  expect(() => statSync(join(dir, 'ledger'))).toThrow();
});

test('a refused reinstate prints its result, names the refusal on stderr and exits 1', () => {
  // Killing mutations: dropping 'reinstate' from the stdin commands (the
  // refusal becomes the stdin-shape one), or dropping the refused branch
  // (exit 0, nothing on stderr).
  expect(cli(['init']).code).toBe(0);
  const input = JSON.stringify({ reason: 'synthetic', proof: digest('synthetic reinstate') });
  expect(cli(['reinstate', 'review-a'], input)).toEqual({
    code: 1,
    out: '{"reinstated":false,"refused":"unknown pool"}\n',
    err: 'Reinstate refused: unknown pool\n',
  });
  const shape = 'stdin must be {"reason": non-empty string, "proof": sha256 hex}';
  expect(cli(['reinstate', 'review-a'], '{"reason":" "}')).toEqual({
    code: 1,
    out: JSON.stringify({ reinstated: false, refused: shape }) + '\n',
    err: `Reinstate refused: ${shape}\n`,
  });
  expect(cli(['reinstate', '../review-a'], input)).toEqual({ code: 1, out: '', err: INCLUDED });
});
