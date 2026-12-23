import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Refusal, refuse } from './tier-raise-rehearsal';

// Pins the pre-flight checks the tier-raise rehearsal runs before it creates
// or writes anything, in process: provider credentials, the configured live
// ledger reached by any path, a --ledger that is not a regular file, and
// SQLite sidecar files. tier-raise-rehearsal.test.ts drives the same checks
// end to end through the driver; the blank-credential, symlink, directory
// and sidecar rules are pinned only here. Every file is a synthetic
// placeholder in a fresh temporary directory; no ledger is opened.
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sirius-tier-raise-refuse-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const credentials = ['SIRIUS_INCLUDED_O', 'SIRIUS_INCLUDED_A', 'SIRIUS_INCLUDED_STATUS_TOKEN'];
const LIVE = 'refusing the configured live ledger; pass an admin backup archive';
const NOT_FILE = '--ledger must name an existing regular file';
const SIDECAR = '--ledger has SQLite sidecar files and may be live; pass an admin backup archive';

function file(name: string): string {
  const path = join(dir, name);
  writeFileSync(path, 'synthetic placeholder\n');
  return path;
}
function refusal(run: () => void): string {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(Refusal);
    return (err as Error).message;
  }
  throw new Error('expected a refusal');
}

describe('provider credentials', () => {
  test('no options and an empty environment pass', () => {
    expect(refuse({}, {})).toBeUndefined();
  });

  test('each provider credential is refused, before the ledger is looked at', () => {
    for (const name of credentials) {
      expect(refusal(() => refuse({ ledger: join(dir, 'absent') }, { [name]: 'present' }))).toBe(
        `${name} is set; run without provider credentials, synthetic ones are used`,
      );
    }
  });

  test('a blank credential is treated as unset', () => {
    for (const name of credentials) {
      expect(refuse({}, { [name]: '' })).toBeUndefined();
      expect(refuse({}, { [name]: ' \t ' })).toBeUndefined();
    }
  });
});

describe('the configured live ledger', () => {
  test('without --ledger the live ledger is not consulted', () => {
    const env = { SIRIUS_INCLUDED_DB: join(dir, 'absent-live') };
    expect(refuse({ keep: true }, env)).toBeUndefined();
  });

  test('is refused by path, padded setting, dotted path, symlink and hard link', () => {
    const live = file('live');
    symlinkSync(live, join(dir, 'symlink'));
    linkSync(live, join(dir, 'hardlink'));
    mkdirSync(join(dir, 'sub'));
    const cases: Array<[string, string]> = [
      [live, live],
      [live, `  ${live}  `],
      [join(dir, 'sub', '..', 'live'), live],
      [join(dir, 'symlink'), live],
      [join(dir, 'hardlink'), live],
    ];
    for (const [ledger, setting] of cases)
      expect(refusal(() => refuse({ ledger }, { SIRIUS_INCLUDED_DB: setting }))).toBe(LIVE);
  });

  test('is refused even when it does not exist yet', () => {
    const live = join(dir, 'absent-live');
    expect(refusal(() => refuse({ ledger: live }, { SIRIUS_INCLUDED_DB: live }))).toBe(LIVE);
  });

  test('a different regular file passes, whether or not the live ledger exists', () => {
    const live = file('live');
    const copy = file('copy');
    expect(refuse({ ledger: copy }, { SIRIUS_INCLUDED_DB: live })).toBeUndefined();
    expect(refuse({ ledger: copy }, { SIRIUS_INCLUDED_DB: join(dir, 'absent') })).toBeUndefined();
    expect(refuse({ ledger: copy, receipt: join(dir, 'receipt') }, {})).toBeUndefined();
  });
});

describe('the supplied --ledger', () => {
  test('must be an existing regular file, not a directory or a symlink', () => {
    const target = file('target');
    symlinkSync(target, join(dir, 'symlink'));
    mkdirSync(join(dir, 'folder'));
    for (const ledger of [join(dir, 'absent'), join(dir, 'folder'), join(dir, 'symlink')])
      expect(refusal(() => refuse({ ledger }, {}))).toBe(NOT_FILE);
  });

  test('is refused when any SQLite sidecar sits beside it', () => {
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const ledger = file('copy' + suffix.replace('-', '_'));
      writeFileSync(ledger + suffix, '');
      expect(refusal(() => refuse({ ledger }, {}))).toBe(SIDECAR);
    }
    const ledger = file('copy_dir');
    mkdirSync(ledger + '-wal');
    expect(refusal(() => refuse({ ledger }, {}))).toBe(SIDECAR);
  });
});

test('no check writes to the directory it inspects', () => {
  const live = file('live');
  const copy = file('copy');
  writeFileSync(copy + '-journal', '');
  const before = readdirSync(dir).sort();
  refusal(() => refuse({ ledger: live }, { SIRIUS_INCLUDED_DB: live }));
  refusal(() => refuse({ ledger: copy }, {}));
  refusal(() => refuse({ ledger: join(dir, 'absent') }, {}));
  refusal(() => refuse({ ledger: live }, { SIRIUS_INCLUDED_O: 'present' }));
  expect(readdirSync(dir).sort()).toEqual(before);
});
