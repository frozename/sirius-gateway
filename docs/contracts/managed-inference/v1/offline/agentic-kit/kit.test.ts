import { describe, expect, test } from 'bun:test';
import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EXPOSURE,
  checkTemplate,
  normalizePath,
  parseArgs,
  refuseLive,
  renderClients,
  selectPools,
} from './kit';

const templatePath = import.meta.dir + '/policy.template.json';
const load = async () => (await Bun.file(templatePath).json()) as any;

describe('agentic kit template', () => {
  test('encodes the owner go-live exposure', async () => {
    const t = checkTemplate(await load());
    expect(t.exposure.tier).toBe('review');
    expect(t.exposure.maxOutput).toBe(4096);
    expect(t.exposure.callCapPerProcess).toBe(25);
    expect(t.exposure.singleInFlightLimit).toBe(1);
    expect(EXPOSURE).toEqual({
      tier: 'review',
      maxOutput: 4096,
      callCapPerProcess: 25,
      singleInFlightLimit: 1,
    });
    for (const c of t.clients) {
      expect(c.agentic).toBe(true);
      expect(c.allowFunctions).toBe(true);
      expect(c.classification).toBe('project-source');
      expect(c.maxOutput).toBe(4096);
      expect(c.aliases).toHaveLength(1);
      expect(c.aliases[0]!.endsWith('-review')).toBe(true);
    }
    expect(t.clients.map((c) => c.aliases[0]).sort()).toEqual([
      'anthropic-review',
      'openai-review',
    ]);
  });

  test('commits no token hash, balance or client id', async () => {
    const text = await Bun.file(templatePath).text();
    expect(text).not.toMatch(/[a-f0-9]{64}/i);
    const t = await load();
    for (const c of t.clients) {
      for (const field of ['name', 'tokenHash', 'limitNanos'])
        expect(c[field]).toMatch(/^<owner: [^<>]+>$/);
      for (const p of c.projects) expect(p).toMatch(/^<owner: [^<>]+>$/);
    }
  });

  test.each([
    ['opt-in off', (c: any) => (c.agentic = false)],
    ['functions off', (c: any) => (c.allowFunctions = false)],
    ['a higher output cap', (c: any) => (c.maxOutput = 8192)],
    ['a lower tier', (c: any) => (c.aliases = ['openai-fast'])],
    ['two aliases', (c: any) => (c.aliases = ['openai-review', 'anthropic-review'])],
    ['a public client', (c: any) => (c.classification = 'public')],
    ['a committed token hash', (c: any) => (c.tokenHash = 'a'.repeat(64))],
    ['a committed limit', (c: any) => (c.limitNanos = '9000000000')],
    ['a committed client id', (c: any) => (c.name = 'agent-a')],
    ['an approval', (c: any) => (c.approvals = [{ resource: 'x', digest: 'b'.repeat(64) }])],
    ['an unknown key', (c: any) => (c.background = false)],
  ])('rejects %s', async (_, mutate) => {
    const t = await load();
    mutate(t.clients[0]);
    expect(() => checkTemplate(t)).toThrow();
  });

  test('rejects a changed call cap or tier', async () => {
    const t = await load();
    t.exposure.callCapPerProcess = 50;
    expect(() => checkTemplate(t)).toThrow();
    const u = await load();
    u.exposure.tier = 'frontier';
    expect(() => checkTemplate(u)).toThrow();
  });

  test('renders loadable clients only from supplied values', async () => {
    const t = checkTemplate(await load());
    const clients = renderClients(t, {
      names: ['agent-a', 'agent-o'],
      tokenHashes: ['c'.repeat(64), 'd'.repeat(64)],
      limitNanos: '1000',
      project: 'approved-project',
    });
    expect(JSON.stringify(clients)).not.toContain('<');
    expect(clients.map((c) => c.name)).toEqual(['agent-a', 'agent-o']);
    expect(clients[0]).toMatchObject({
      tokenHash: 'c'.repeat(64),
      projects: ['approved-project'],
      limitNanos: '1000',
      agentic: true,
      allowFunctions: true,
      maxOutput: 4096,
    });
    expect(() =>
      renderClients(t, {
        names: ['agent-a'],
        tokenHashes: ['c'.repeat(64)],
        limitNanos: '1000',
        project: 'approved-project',
      }),
    ).toThrow();
  });
});

describe('pool selection on a ledger copy', () => {
  const rows = [
    { pool: 'review-a', kind: 'openai' },
    { pool: 'review-b', kind: 'anthropic' },
  ];
  test('picks the single pool per kind', () => {
    expect(selectPools(rows, new Set())).toEqual({
      ok: true,
      pools: { openai: 'review-a', anthropic: 'review-b' },
      retired: [],
    });
  });
  test('ignores retired pool ids', () => {
    const r = selectPools(
      [{ pool: 'old-a', kind: 'openai' }, ...rows, { pool: 'old-b', kind: 'anthropic' }],
      new Set(['old-a', 'old-b']),
    );
    expect(r).toEqual({
      ok: true,
      pools: { openai: 'review-a', anthropic: 'review-b' },
      retired: ['old-a', 'old-b'],
    });
  });
  test('fails closed on what matters', () => {
    const two = selectPools([...rows, { pool: 'other-a', kind: 'openai' }], new Set());
    expect(two.ok).toBe(false);
    if (!two.ok) expect(two.reason).toMatch(/exactly one serviceable openai pool \(found 2/);
    const none = selectPools(rows, new Set(['review-b']));
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.reason).toMatch(/anthropic pool \(found 0/);
  });
});

describe('live ledger refusal', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'kit-'));
  const live = join(dir, 'live.db');
  const copy = join(dir, 'copy.db');
  writeFileSync(live, 'live');
  writeFileSync(copy, 'copy');

  test('accepts a distinct quiescent copy', () => {
    expect(refuseLive(copy, live)).toBeUndefined();
    expect(refuseLive(copy, join(dir, 'absent.db'), { allowAbsent: true })).toBeUndefined();
  });
  test('refuses a configured live path that does not exist', () => {
    expect(refuseLive(copy, join(dir, 'absent.db'))).toMatch(/does not exist/);
    expect(refuseLive(copy, join(dir, 'typo', 'live.db'))).toMatch(/does not exist/);
  });
  test('compares normalized paths, so an absent live path is still refused', () => {
    // An unexpanded ~ that names the copy.
    const home = process.env.HOME;
    process.env.HOME = dir;
    try {
      expect(refuseLive(live, '~/live.db')).toMatch(/refusing the configured live ledger/);
      expect(refuseLive(join(dir, 'new.db'), '~/new.db', { allowAbsent: true })).toMatch(
        /refusing the configured live ledger/,
      );
    } finally {
      process.env.HOME = home;
    }
    // The same absent file reached through a linked directory or a dot-dot path.
    const linked = join(dir, 'linked');
    symlinkSync(dir, linked);
    expect(
      refuseLive(join(linked, 'ghost.db'), join(dir, 'ghost.db'), { allowAbsent: true }),
    ).toMatch(/refusing the configured live ledger/);
    expect(
      refuseLive(join(dir, 'ghost.db'), join(dir, 'x', '..', 'ghost.db'), { allowAbsent: true }),
    ).toMatch(/refusing the configured live ledger/);
    expect(normalizePath(join(linked, 'a', 'b.db'))).toBe(normalizePath(join(dir, 'a', 'b.db')));
  });
  test('refuses a path that differs from the live path only in letter case', () => {
    // On a case-insensitive volume these name the same file even while it is
    // absent, so neither realpath nor the inode check can catch it.
    expect(
      refuseLive(join(dir, 'GHOST-CASE.db'), join(dir, 'ghost-case.db'), { allowAbsent: true }),
    ).toMatch(/refusing the configured live ledger/);
    expect(
      refuseLive(join(dir, 'ghost-case.db'), join(dir, 'Ghost-Case.DB'), { allowAbsent: true }),
    ).toMatch(/refusing the configured live ledger/);
  });
  test('refuses a relative live path', () => {
    expect(refuseLive(copy, 'live.db')).toMatch(/must be absolute/);
    expect(refuseLive(copy, 'live.db', { allowAbsent: true })).toMatch(/must be absolute/);
  });
  test('refuses the configured live path', () => {
    expect(refuseLive(live, live)).toMatch(/live/);
    expect(refuseLive(join(dir, '.', 'live.db'), live)).toMatch(/live/);
  });
  test('refuses a link to the live file', () => {
    const sym = join(dir, 'sym.db');
    const hard = join(dir, 'hard.db');
    symlinkSync(live, sym);
    linkSync(live, hard);
    expect(refuseLive(sym, live)).toMatch(/live/);
    expect(refuseLive(hard, live)).toMatch(/live/);
  });
  test('refuses a copy with an open writer sidecar', () => {
    writeFileSync(copy + '-wal', '');
    expect(refuseLive(copy, live)).toMatch(/sidecar/);
    rmSync(copy + '-wal');
  });
  test('refuses when the live path is unknown or the copy path is relative', () => {
    expect(refuseLive(copy, undefined)).toMatch(/live ledger path/);
    expect(refuseLive('copy.db', live)).toMatch(/absolute/);
  });
  test('cleans up', () => {
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('arguments', () => {
  test('requires --ledger', () => {
    expect(() => parseArgs([])).toThrow();
    expect(parseArgs(['--ledger', '/x/copy'])).toEqual({
      ledger: '/x/copy',
      live: undefined,
      synthetic: false,
      keep: false,
    });
    expect(parseArgs(['--synthetic', '--ledger', '/x/c', '--live', '/y', '--keep'])).toEqual({
      ledger: '/x/c',
      live: '/y',
      synthetic: true,
      keep: true,
    });
    expect(() => parseArgs(['--ledger', '/x', '--unknown'])).toThrow();
  });
});
