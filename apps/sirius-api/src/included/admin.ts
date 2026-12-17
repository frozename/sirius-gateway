import { backup, restore } from './recovery';
import { existsSync, lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { hash, identifier, Ledger, grantSchema, nanos } from '@sirius/policy/credits/ledger';
import { approvedBody, digest, ledgerPath, loadIncluded } from './config';

export function admin([cmd, target, ...rest]: string[], input?: unknown): unknown {
  if (rest.length) throw Error('unexpected arguments');
  if (cmd === 'body') return digest(JSON.stringify(approvedBody(input)));
  if (cmd === 'manifest') return loadIncluded().manifestHash;
  const file = ledgerPath();
  const parent = lstatSync(dirname(file));
  if (!parent.isDirectory() || (parent.mode & 0o077) !== 0)
    throw Error('private directory required');
  if (cmd === 'restore') return restore(z.string().parse(target), file, input);
  if (cmd === 'init' ? existsSync(file) : !lstatSync(file).isFile()) throw Error('invalid ledger');
  if (cmd === 'backup') return backup(file, z.string().parse(target));
  const db = new Ledger(file, cmd === 'init');
  try {
    switch (cmd) {
      case 'init':
        return true;
      case 'import': {
        const g = grantSchema.omit({ credentialHash: true }).parse(input);
        const { providers, manifestHash } = loadIncluded();
        const provider = providers.find(
          (p) =>
            p.poolId === g.poolId &&
            p.kind === g.kind &&
            p.mode !== 'DISABLED' &&
            p.generation === g.generation,
        );
        if (!provider || manifestHash !== g.manifestHash) return false;
        const key = process.env[provider.apiKeyRef.slice(1)]?.trim();
        return !!key && db.importGrant({ ...g, credentialHash: digest(key) });
      }
      case 'window':
        return db.schedule(input);
      case 'reconcile':
        return db.reconcile(identifier.parse(target), input);
      case 'suspend':
        return db.suspend(identifier.parse(target));
      case 'resume': {
        const { revision, proof } = z
          .strictObject({ revision: z.int().positive(), proof: hash })
          .parse(input);
        return db.resume(identifier.parse(target), revision, proof);
      }
      case 'resolve': {
        const { id, actualNanos, proof } = z
          .strictObject({ id: z.uuid(), actualNanos: nanos, proof: hash })
          .parse(input);
        return db.resolveHeld(identifier.parse(target), id, BigInt(actualNanos), proof);
      }
      case 'reinstate':
        return db.reinstate(identifier.parse(target), input);
      case 'lot-status':
        return db.lotStatus(identifier.parse(target));
      case 'revoke-lot':
        return db.revokeLot(
          identifier.parse(target),
          z.strictObject({ revision: z.int().positive() }).parse(input).revision,
        );
      case 'authorize-lot':
      case 'refresh-conservative':
      case 'authorize-conservative': {
        const cfg = loadIncluded();
        if (
          !cfg.providers.some(
            (p) => p.poolId === target && p.mode === 'CONSERVATIVE_INCLUDED_ONLY',
          ) ||
          z.object({ manifestHash: hash }).parse(input).manifestHash !== cfg.manifestHash
        )
          return false;
        if (cmd === 'authorize-lot') return db.authorizeLot(identifier.parse(target), input);
        return cmd === 'refresh-conservative'
          ? db.refreshConservative(identifier.parse(target), input)
          : db.authorizeConservative(identifier.parse(target), input);
      }
      case 'authorize-review':
        return db.authorizeReview(identifier.parse(target), input);
      case 'supervise':
        return db.supervise(identifier.parse(target));
      case 'audit':
        return db.audit(identifier.parse(target));
      case 'history':
        return db.history(identifier.parse(target)).map((row) => {
          const { detail, ...meta } = row as { detail: string };
          const data = JSON.parse(detail);
          if (data && typeof data === 'object') delete data.credentialHash;
          return { ...meta, detail: data };
        });
      default:
        throw Error('invalid command');
    }
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const args = process.argv.slice(2);
    const result = admin(
      args,
      [
        'authorize-review',
        'authorize-lot',
        'revoke-lot',
        'refresh-conservative',
        'authorize-conservative',
        'restore',
        'body',
        'import',
        'resolve',
        'reinstate',
        'resume',
        'reconcile',
        'window',
      ].includes(args[0] ?? '')
        ? JSON.parse(await Bun.stdin.text())
        : undefined,
    );
    console.log(JSON.stringify(result));
    if (result === false) process.exitCode = 1;
    // A refused reinstate names the blocking stop; it carries no secrets.
    if (result && typeof result === 'object' && 'refused' in result) {
      console.error('Reinstate refused: ' + String(result.refused));
      process.exitCode = 1;
    }
  } catch {
    console.error(
      'Included administration refused. Check command, protected paths, inventory, evidence and statement schema.',
    );
    process.exitCode = 1;
  }
}
