import { backup, restore } from './recovery';
import { existsSync, lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { hash, identifier, Ledger, grantSchema, nanos } from '@sirius/policy/credits/ledger';
import { approvedBody, digest, ledgerPath, loadIncluded } from './config';
import { formatSimpleUsd, parseSimpleAmount, SimpleStore, simplePath } from './simple';

const SIMPLE_RELEASE_WARNING =
  'Use release only for a call known not to have been billed; a live call that later completes is still charged.';
const IMPORT_USAGE =
  'usage: admin import [<pool>] < statement.json (a pool argument must equal the statement poolId)';

class UsageError extends Error {}

function simpleAdmin(args: string[]) {
  const [sub, pool, argument, ...extra] = args;
  if (!sub || extra.length) throw Error('invalid simple command');
  if (sub === 'status') {
    if (argument !== undefined) throw Error('invalid simple command');
  } else if (sub === 'pause' || sub === 'resume' || sub === 'reservations') {
    if (!pool || argument !== undefined) throw Error('invalid simple command');
  } else if (sub === 'set-cap' || sub === 'add' || sub === 'charge' || sub === 'release') {
    if (!pool || argument === undefined) throw Error('invalid simple command');
  } else throw Error('invalid simple command');
  const pools = loadIncluded()
    .providers.filter((p) => p.mode === 'SIMPLE_CAP')
    .map((p) => p.poolId);
  const target = pool === undefined ? undefined : identifier.parse(pool);
  if (target && !pools.includes(target)) return false;
  const value = sub === 'set-cap' || sub === 'add' ? parseSimpleAmount(argument!) : undefined;
  const db = new SimpleStore(simplePath());
  try {
    if (sub === 'reservations') {
      const at = Date.now();
      return db.openReservations(target!).map((reservation) => ({
        id: reservation.id,
        ageMs: Math.max(0, at - reservation.startedAt),
        estimateNanos: reservation.estimateNanos,
        estimateUsd: formatSimpleUsd(reservation.estimateNanos),
      }));
    }
    if (sub === 'charge' || sub === 'release') {
      const reservation = db.reservation(argument!);
      if (!reservation || reservation.poolId !== target) return false;
      if (sub === 'charge') {
        if (reservation.state === 'released') return false;
        db.settleReservation(reservation.id, BigInt(reservation.estimateNanos), 'charge-estimate', {
          reservedNanos: reservation.estimateNanos,
          reason: 'admin_manual',
        });
      } else {
        if (reservation.state === 'settled') return false;
        db.releaseReservation(reservation.id, { reason: 'admin_manual' });
      }
      return {
        ...db.status(target!),
        reservationId: reservation.id,
        reservationState: db.reservation(reservation.id)?.state,
        estimateNanos: reservation.estimateNanos,
        estimateUsd: formatSimpleUsd(reservation.estimateNanos),
        ...(sub === 'release' ? { warning: SIMPLE_RELEASE_WARNING } : {}),
      };
    }
    if (sub === 'set-cap') db.setCap(target!, value!);
    else if (sub === 'add') db.addCap(target!, value!);
    else if (sub === 'pause') db.setPaused(target!, true);
    else if (sub === 'resume') db.setPaused(target!, false);
    if (target) {
      const status = db.status(target);
      if ((sub === 'set-cap' || sub === 'add') && value !== undefined)
        return {
          ...status,
          amountNanos: value,
          amountUsd: formatSimpleUsd(value),
        };
      return status;
    }
    return pools.map((id) => db.status(id));
  } finally {
    db.close();
  }
}

export function admin([cmd, target, ...rest]: string[], input?: unknown): unknown {
  if (cmd === 'simple') return simpleAdmin(target === undefined ? [] : [target, ...rest]);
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
        if (target !== undefined && target !== g.poolId) throw new UsageError(IMPORT_USAGE);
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
  const args = process.argv.slice(2);
  try {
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
  } catch (error) {
    console.error(
      error instanceof UsageError
        ? error.message
        : args[0] === 'simple'
          ? 'Simple pool administration refused. Check command, inventory, amount and protected database path.'
          : 'Included administration refused. Check command, protected paths, inventory, evidence and statement schema.',
    );
    process.exitCode = 1;
  }
}
