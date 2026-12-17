import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = import.meta.dir + '/rehearse.ts';
const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'agentic-kit-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// A clean environment: no inherited ledger, policy or provider credentials.
async function run(args: string[], extra: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, '--no-env-file', script, ...args], {
    cwd: import.meta.dir + '/../../../../../..',
    env: { PATH: process.env.PATH!, HOME: dir, TMPDIR: dir, ...extra },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, out, err };
}
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

describe('agentic kit rehearsal', () => {
  const copy = join(dir, 'copy.db');

  test('passes every criterion on a synthetic backup copy', async () => {
    const r = await run(['--synthetic', '--ledger', copy]);
    expect(r.err).not.toContain('FAIL');
    expect(r.code).toBe(0);
    for (const n of [1, 2, 3, 4, 5, 6]) expect(r.out).toMatch(new RegExp('^PASS ' + n + ' ', 'm'));
    expect(r.out).toMatch(/^RESULT PASS$/m);
    expect(r.out).not.toContain(dir);
  }, 60000);

  test('rehearses an existing backup copy without modifying it', async () => {
    const before = sha(copy);
    const r = await run(['--ledger', copy, '--live', join(dir, 'live.db')]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^RESULT PASS$/m);
    expect(sha(copy)).toBe(before);
  }, 60000);

  test('refuses the configured live ledger path', async () => {
    const r = await run(['--ledger', copy], { SIRIUS_INCLUDED_DB: copy });
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/refusing the configured live ledger/);
  });

  test('refuses when the live path is unknown', async () => {
    const r = await run(['--ledger', copy]);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/live ledger path is unknown/);
  });

  test('refuses to run with provider credentials in the environment', async () => {
    const r = await run(['--ledger', copy, '--live', join(dir, 'live.db')], {
      SIRIUS_INCLUDED_O: 'inherited',
    });
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/provider credential/);
  });

  test('refuses a file that is not a ledger', async () => {
    const junk = join(dir, 'junk.db');
    writeFileSync(junk, 'not sqlite');
    const r = await run(['--ledger', junk, '--live', join(dir, 'live.db')]);
    expect(r.code).not.toBe(0);
  });
});
