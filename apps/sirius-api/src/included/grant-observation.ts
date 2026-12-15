import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, unlinkSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { hash, identifier, nanos } from '@sirius/policy/credits/ledger';
import { admin } from './admin';
import { ledgerPath } from './config';

const sources = {
  openai: 'https://platform.openai.com/settings/organization/billing/credit-grants',
  anthropic: 'https://platform.claude.com/spending/billing',
};
const usd = z.string().regex(/^(0|[1-9]\d{0,6})\.\d{2}$/);
const toNanos = (value: string) => String(BigInt(value.replace('.', '')) * 10000000n);
const observation = z.strictObject({
  pool: identifier,
  kind: z.enum(['openai', 'anthropic']),
  org: identifier,
  lot: identifier,
  revision: z.int().positive(),
  source: z.string(),
  observedAt: z.int().positive(),
  grantUSD: usd,
  remainingUSD: usd,
  prepaidUSD: usd,
  autoRecharge: z.literal(false),
  exclusive: z.literal(true),
  pricesConfirmed: z.literal(true),
  expiryConfirmed: z.literal(true),
});
const binding = z.object({
  poolId: identifier,
  kind: z.string(),
  org: identifier,
  lot: identifier,
  revision: z.int().positive(),
  observedAt: z.int().positive(),
  grantNanos: nanos,
  excludedPrepaidNanos: nanos.nullish(),
  manifestHash: hash,
  expiresAt: z.int().positive(),
  evidenceUntil: z.int().positive(),
});
type Binding = z.infer<typeof binding>;
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const proofHash = '[a-f0-9]{64}';
// The exact record names this module leaves beside the pending <pool>.json.
// consumeObservation claims it as <pool>-<uuid>.checking and keeps that name
// when the reading fails validation (<pool>-<uuid>.checking.rejected); a
// validated record is renamed with its sha256 proof to
// <pool>-<sha256>-<uuid>.accepted, or .refused when the ledger refuses it.
// A capture-time prepaid mismatch is kept as <pool>-<uuid>.refused. The
// advisory cost poll classifies directory entries through this matcher, in
// the module that writes them, so the two can never drift apart.
export function outcomeOf(
  pool: string,
  name: string,
): 'accepted' | 'refused' | 'rejected' | null {
  const outcome = new RegExp(
    '^' +
      pool.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
      '-(?:' +
      uuid +
      '\\.checking\\.rejected|' +
      proofHash +
      '-' +
      uuid +
      '\\.(?:accepted|refused)|' +
      uuid +
      '\\.refused)$',
  );
  if (!outcome.test(name)) return null;
  return name.endsWith('.accepted')
    ? 'accepted'
    : name.endsWith('.rejected')
      ? 'rejected'
      : 'refused';
}
function privateFolder(dir: string) {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0)
    throw Error('private folder required');
}

export function consumeObservation(
  dir: string,
  context: Binding,
  apply: (data: unknown) => boolean,
) {
  privateFolder(dir);
  const g = binding.parse(context);
  const path = join(dir, g.poolId + '.json');
  const claim = join(dir, g.poolId + '-' + randomUUID() + '.checking');
  try {
    renameSync(path, claim);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'waiting';
    throw e;
  }
  let state = 'rejected';
  let name = claim;
  try {
    const st = lstatSync(claim);
    if (
      !st.isFile() ||
      st.uid !== process.getuid?.() ||
      st.nlink !== 1 ||
      st.mode & 0o077 ||
      st.size > 4096
    )
      return state;
    const raw = readFileSync(claim, 'utf8');
    const r = observation.parse(JSON.parse(raw));
    const now = Date.now();
    const prepaid = toNanos(r.prepaidUSD);
    if (
      r.pool !== g.poolId ||
      r.kind !== g.kind ||
      r.org !== g.org ||
      r.lot !== g.lot ||
      r.revision !== g.revision ||
      r.source !== sources[r.kind] ||
      r.observedAt <= g.observedAt ||
      r.observedAt > now ||
      r.observedAt < now - 900000 ||
      now + 3600000 >= g.expiresAt ||
      toNanos(r.grantUSD) !== g.grantNanos ||
      prepaid !== (g.excludedPrepaidNanos ?? '0')
    )
      return state;
    const proof = createHash('sha256').update(raw).digest('hex');
    name = join(dir, g.poolId + '-' + proof + '-' + randomUUID());
    // Only a trusted observation supplies the time. The ledger independently
    // refuses in-flight sends, newer settlements, variance and replay.
    state = 'refused';
    const accepted = apply({
      org: r.org,
      lot: r.lot,
      revision: r.revision,
      manifestHash: g.manifestHash,
      proof,
      observedAt: r.observedAt,
      remainingNanos: toNanos(r.remainingUSD),
      autoRecharge: r.autoRecharge,
      exclusive: r.exclusive,
      pricesConfirmed: r.pricesConfirmed,
      ...(g.excludedPrepaidNanos == null ? {} : { excludedPrepaidNanos: prepaid }),
    });
    if (accepted) state = 'refreshed';
  } catch {
    return state;
  } finally {
    renameSync(claim, name + '.' + (state === 'refreshed' ? 'accepted' : state));
  }
  return state;
}

export function captureObservation(
  dir: string,
  context: Binding,
  ask: (message: string) => string | null,
) {
  privateFolder(dir);
  const g = binding.parse(context);
  const kind = observation.shape.kind.parse(g.kind);
  const source = sources[kind];
  if (
    ask(
      '\n' +
        kind +
        ' / ' +
        g.org +
        ' / ' +
        g.lot +
        ' (admission expiry ' +
        new Date(g.expiresAt).toISOString() +
        ')\n' +
        source +
        '\nType read to start a new dashboard reading or press Enter to skip',
    ) !== 'read'
  )
    return false;
  // Start before the reload so any intervening settlement invalidates this reading.
  const observedAt = Date.now();
  const remainingUSD = ask('Reload now. Enter remaining grant USD (0.00), excluding purchases');
  const grantUSD = ask('Original amount on that same grant row (0.00)');
  const prepaidUSD = ask('Purchased balance kept separate (0.00)');
  if (
    !remainingUSD ||
    !grantUSD ||
    !prepaidUSD ||
    !usd.safeParse(remainingUSD).success ||
    !usd.safeParse(grantUSD).success ||
    !usd.safeParse(prepaidUSD).success
  )
    return false;
  if (toNanos(prepaidUSD) !== (g.excludedPrepaidNanos ?? '0')) {
    // Keep the refused reading beside the ledger so the advisory cost poll
    // sees the mismatch as a drift signal. This never reaches admission,
    // reservation or settlement and the ledger stays read-only.
    try {
      writeFileSync(
        join(dir, g.poolId + '-' + randomUUID() + '.refused'),
        JSON.stringify(
          observation.parse({
            pool: g.poolId,
            kind,
            org: g.org,
            lot: g.lot,
            revision: g.revision,
            source,
            observedAt,
            remainingUSD,
            grantUSD,
            prepaidUSD,
            autoRecharge: false,
            exclusive: true,
            pricesConfirmed: true,
            expiryConfirmed: true,
          }),
        ) + '\n',
        { flag: 'wx', mode: 0o600 },
      );
    } catch {
      // A failed record write must not abort the --observe loop over the
      // remaining pools; the operator simply sees this pool skipped.
      console.error(g.poolId, 'refused reading could not be kept');
      return false;
    }
    return false;
  }
  if (toNanos(grantUSD) !== g.grantNanos || BigInt(toNanos(remainingUSD)) > BigInt(g.grantNanos))
    return false;
  if (
    ask(
      'Remaining ' +
        remainingUSD +
        ' of ' +
        grantUSD +
        ' with ' +
        prepaidUSD +
        ' excluded. Type confirm only for the correct org and unchanged grant, verified expiry and prices, exclusive access, auto-reload off and no new paid liability',
    ) !== 'confirm' ||
    Date.now() - observedAt > 900000
  )
    return false;
  const value = observation.parse({
    pool: g.poolId,
    kind,
    org: g.org,
    lot: g.lot,
    revision: g.revision,
    source,
    observedAt,
    remainingUSD,
    grantUSD,
    prepaidUSD,
    autoRecharge: false,
    exclusive: true,
    pricesConfirmed: true,
    expiryConfirmed: true,
  });
  const tmp = join(dir, randomUUID() + '.tmp');
  writeFileSync(tmp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    linkSync(tmp, join(dir, g.poolId + '.json'));
  } finally {
    unlinkSync(tmp);
  }
  return true;
}

function collect() {
  const file = ledgerPath(),
    dir = join(dirname(file), 'observations');
  privateFolder(dirname(file));
  privateFolder(dir);
  const db = new Database(file, { readonly: true });
  try {
    const get = () =>
      db
        .query(
          `SELECT pool AS poolId,
 json_extract(statement,'$.kind') kind,json_extract(statement,'$.org') org,json_extract(statement,'$.lot') lot,
 json_extract(statement,'$.revision') revision,json_extract(statement,'$.observedAt') observedAt,
 json_extract(statement,'$.grantNanos') grantNanos,json_extract(statement,'$.excludedPrepaidNanos') excludedPrepaidNanos,
 json_extract(statement,'$.manifestHash') manifestHash,json_extract(statement,'$.expiresAt') expiresAt,
 json_extract(statement,'$.evidenceUntil') evidenceUntil FROM pools ORDER BY pool`,
        )
        .all()
        .map((row) => binding.parse(row));
    if (process.argv.length > 2) {
      if (
        process.argv.length !== 3 ||
        process.argv[2] !== '--observe' ||
        !process.stdin.isTTY ||
        !process.stdout.isTTY
      )
        throw Error('Interactive terminal required');
      for (const g of get()) {
        console.log(
          g.poolId,
          captureObservation(dir, g, (msg) => prompt(msg))
            ? 'submitted for validation, check credits audit'
            : 'skipped or mismatched',
        );
      }
      return;
    }
    const events = get().map((g) => ({
      pool: g.poolId,
      result: consumeObservation(
        dir,
        g,
        (data) => admin(['refresh-conservative', g.poolId], data) === true,
      ),
    }));
    const at = Date.now();
    const pools = get().map((g) => {
      const policy = z
        .object({
          revision: z.literal(g.revision),
          basis: z.enum(['current-grant', 'observation']),
          monthlyNanos: nanos.nullable(),
          cutoff: z.int().positive(),
          observationUntil: z.int().positive(),
        })
        .parse(admin(['lot-status', g.poolId]));
      return {
        pool: g.poolId,
        kind: g.kind,
        org: g.org,
        lot: g.lot,
        revision: g.revision,
        observedAt: g.observedAt,
        basis: policy.basis,
        monthlyNanos: policy.monthlyNanos,
        cutoff: policy.cutoff,
        observationUntil: policy.observationUntil,
        paidAttribution: null,
      };
    });
    const tmp = join(dir, randomUUID() + '.tmp');
    writeFileSync(tmp, JSON.stringify({ at, events, pools }) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(tmp, join(dir, 'status.json'));
    if (
      events.some((e) => e.result === 'refused' || e.result === 'rejected') ||
      pools.some((g) => g.cutoff <= at + 3600000)
    )
      process.exitCode = 2;
  } finally {
    db.close();
  }
}
if (import.meta.main) {
  try {
    collect();
  } catch {
    console.error('Grant evidence unavailable');
    process.exitCode = 1;
  }
}
