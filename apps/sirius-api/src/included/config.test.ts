import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { loadIncluded } from './config';

// Obtained from main: `git show main:apps/sirius-api/src/included/config.ts` was
// placed next to this file as a temporary module and run through the same
// loadIncluded() against the STRICT_INCLUDED_ONLY disabled.yaml inventory and
// the same non-agentic policy document below (agentic: false, allowFunctions:
// false). The digest is what main produced for unchanged schemaVersion-1
// policies; existing grants on deployed ledgers were seeded with it.
const PINNED_MAIN_HASH = 'e2b3b7b55f777b823efc93e5109c289e666b73cf3a8b51fd308686822887a9a8';

const client = (extra: Record<string, unknown> = {}) => ({
  name: 'trial',
  classification: 'public',
  tokenHash: 'a'.repeat(64),
  aliases: ['openai-fast'],
  limitNanos: '1000000000',
  maxOutput: 1024,
  approvals: [{ resource: 'openai-fast', digest: 'b'.repeat(64) }],
  allowFunctions: false,
  ...extra,
});

function load(clients: unknown[], mode = 'STRICT_INCLUDED_ONLY') {
  const dir = mkdtempSync(tmpdir() + '/sirius-hash-');
  writeFileSync(
    dir + '/inventory.yaml',
    readFileSync(
      resolve(import.meta.dir, '../../../../docs/contracts/managed-inference/v1/disabled.yaml'),
      'utf8',
    ).replaceAll('DISABLED', mode),
  );
  writeFileSync(dir + '/policy', JSON.stringify({ schemaVersion: 1, clients }));
  Object.assign(process.env, {
    LLAMACTL_PROVIDERS_FILE: dir + '/inventory.yaml',
    SIRIUS_INCLUDED_POLICY: dir + '/policy',
    SIRIUS_INCLUDED_O: crypto.randomUUID(),
    SIRIUS_INCLUDED_A: crypto.randomUUID(),
  });
  return loadIncluded();
}

test('manifest hash stays byte-identical to main for non-agentic policies', () => {
  // A policy that never heard of `agentic` must not change the digest: the
  // defaulted field has to stay out of the hashed material when false/absent.
  expect(load([client()]).manifestHash).toBe(PINNED_MAIN_HASH);
  expect(load([client({ agentic: false })]).manifestHash).toBe(PINNED_MAIN_HASH);
  // An opt-in agentic policy is a deliberate manifest change and must differ.
  const agent = {
    name: 'agent',
    classification: 'project-source',
    projects: ['approved-project'],
    tokenHash: 'c'.repeat(64),
    aliases: ['openai-fast'],
    limitNanos: '1000000000',
    maxOutput: 1024,
    approvals: [],
    allowFunctions: true,
    agentic: true,
  };
  expect(load([agent], 'CONSERVATIVE_INCLUDED_ONLY').manifestHash).not.toBe(PINNED_MAIN_HASH);
});