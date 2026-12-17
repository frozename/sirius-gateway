import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const live = join(dir, 'live.db');
  writeFileSync(live, 'stand-in for the live ledger');

  test('passes every criterion on a synthetic backup copy', async () => {
    const r = await run(['--synthetic', '--ledger', copy]);
    expect(r.err).not.toContain('FAIL');
    expect(r.code).toBe(0);
    for (const n of [1, 2, 3, 4, 5, 6]) expect(r.out).toMatch(new RegExp('^PASS ' + n + ' ', 'm'));
    expect(r.out).toMatch(/^PASS R /m);
    // The supervision-stop path returns the pool id to service through reinstate.
    expect(r.out).toContain('-> reinstate -> authorize-conservative -> next call settled');
    expect(r.out).toMatch(/^RESULT PASS$/m);
    expect(r.out).not.toContain(dir);
  }, 60000);

  test('rehearses an existing backup copy without modifying it', async () => {
    const before = sha(copy);
    const r = await run(['--ledger', copy, '--live', live]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^RESULT PASS$/m);
    expect(sha(copy)).toBe(before);
  }, 60000);

  test('refuses the configured live ledger path', async () => {
    const r = await run(['--ledger', copy], { SIRIUS_INCLUDED_DB: copy });
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/refusing the configured live ledger/);
  });

  test('refuses the live ledger named through an unexpanded ~, and a live path that does not exist', async () => {
    // HOME is dir, so ~/copy.db names the copy itself.
    const same = await run(['--ledger', copy, '--live', '~/copy.db']);
    expect(same.code).not.toBe(0);
    expect(same.err).toMatch(/refusing the configured live ledger/);
    const typo = await run(['--ledger', copy, '--live', join(dir, 'typo', 'live.db')]);
    expect(typo.code).not.toBe(0);
    expect(typo.err).toMatch(/does not exist/);
    const env = await run(['--ledger', copy], { SIRIUS_INCLUDED_DB: join(dir, 'absent.db') });
    expect(env.code).not.toBe(0);
    expect(env.err).toMatch(/does not exist/);
  });

  test('ignores retired pool ids on an existing copy, and fails closed on a second serviceable pool', async () => {
    const extra = (name: string, history: [string, string] | null) => {
      const path = join(dir, name);
      copyFileSync(copy, path);
      const db = new Database(path, { readwrite: true });
      try {
        const st = JSON.parse(
          db
            .query<{ statement: string }, []>("SELECT statement FROM pools WHERE pool='review-a'")
            .get()!.statement,
        );
        db.run('INSERT INTO pools(pool,statement,stopped) VALUES (?,?,1)', [
          'retired-a',
          JSON.stringify({ ...st, poolId: 'retired-a', lot: 'retired' }),
        ]);
        if (history)
          db.run('INSERT INTO history(pool,action,at,detail) VALUES (?,?,?,?)', [
            'retired-a',
            history[0],
            Date.now(),
            history[1],
          ]);
      } finally {
        db.close();
      }
      return path;
    };
    const retired = extra('retired.db', [
      'stop',
      JSON.stringify('unconfirmed after transport deadline'),
    ]);
    const ok = await run(['--ledger', retired, '--live', live]);
    expect(ok.err).not.toContain('FAIL');
    expect(ok.code).toBe(0);
    expect(ok.out).toMatch(/ignored 1 retired pool id/);
    expect(ok.out).toMatch(/^RESULT PASS$/m);
    const ambiguous = extra('ambiguous.db', null);
    const bad = await run(['--ledger', ambiguous, '--live', live]);
    expect(bad.code).not.toBe(0);
    expect(bad.out + bad.err).toMatch(/exactly one serviceable openai pool \(found 2/);
  }, 120000);

  test('a supervision stop the owner reinstated no longer retires the pool id', async () => {
    const path = join(dir, 'reinstated.db');
    copyFileSync(copy, path);
    const db = new Database(path, { readwrite: true });
    try {
      const st = JSON.parse(
        db
          .query<{ statement: string }, []>("SELECT statement FROM pools WHERE pool='review-a'")
          .get()!.statement,
      );
      db.run('INSERT INTO pools(pool,statement,stopped) VALUES (?,?,1)', [
        'retired-a',
        JSON.stringify({ ...st, poolId: 'retired-a', lot: 'retired' }),
      ]);
      const stop = db.run('INSERT INTO history(pool,action,at,detail) VALUES (?,?,?,?)', [
        'retired-a',
        'stop',
        Date.now(),
        JSON.stringify('unconfirmed after transport deadline'),
      ]).lastInsertRowid;
      db.run('INSERT INTO history(pool,action,at,detail) VALUES (?,?,?,?)', [
        'retired-a',
        'reinstate',
        Date.now(),
        JSON.stringify({ covers: [Number(stop)], revision: st.revision }),
      ]);
    } finally {
      db.close();
    }
    // Now two serviceable openai pools: the run fails closed.
    const r = await run(['--ledger', path, '--live', live]);
    expect(r.code).not.toBe(0);
    expect(r.out + r.err).toMatch(/exactly one serviceable openai pool \(found 2/);
  }, 60000);

  test('refuses when the live path is unknown', async () => {
    const r = await run(['--ledger', copy]);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/live ledger path is unknown/);
  });

  test('refuses to run with provider credentials in the environment', async () => {
    const r = await run(['--ledger', copy, '--live', live], {
      SIRIUS_INCLUDED_O: 'inherited',
    });
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/provider credential/);
  });

  test('refuses a file that is not a ledger', async () => {
    const junk = join(dir, 'junk.db');
    writeFileSync(junk, 'not sqlite');
    const r = await run(['--ledger', junk, '--live', live]);
    expect(r.code).not.toBe(0);
  });
});
