# Included tier raise

A project-source client's tier is its single alias in the included policy. Raising clients to a higher tier is a policy change, and every policy change moves `manifestHash`, so it is applied as a kit at a new generation with re-enrolment. The tier table and the starting tier are in the [managed-inference contract](contracts/managed-inference/v1/README.md#tiers-and-the-tier-raise): start at the review tier with `maxOutput` 4096 and go no higher until one supervised call at that tier settles cleanly.

This repository carries only the generic tooling and this note. The kit (candidate policy with token hashes, inventory revision, manifest, statements and balances) is assembled by the owner in an operator area outside the repository and never committed.

## Who does what

Commands below use `admin=apps/sirius-api/src/included/admin.ts` from the repository root with the protected environment, as in the contract.

- The owner assembles the kit, applies it at a terminal, re-enrols clients, enters balances and places tokens. No agent applies a kit, enters a balance or edits the live ledger, live policy or service manager.
- Agents may prepare and rehearse: run `policy:check` on a candidate and `rehearse:tier-raise` on a ledger copy, with synthetic balances and test credentials only.

## Before the change

1. Check the candidate against the current binary. Pass the candidate policy and the inventory revision it is meant to run with:

   ```sh
   bun run policy:check <candidate-policy-file> --tiers <tier-inventory-file>
   ```

   Exit 0 prints the would-be `manifestHash`. Any other exit names the offending path (for example `policy:clients[1].aliases[0]` or `inventory:managedProviders[0].models[2].upstreamModelId`) and means the gateway would refuse the pair: `loadIncluded()` throws and every included route answers 503 `included_unavailable`. The check uses the gateway loader itself and adds one stricter rule, that every client tier is served by the inventory. Without `--tiers` it reads `LLAMACTL_PROVIDERS_FILE`.

2. Rehearse on a copy. Take a backup with `bun "$admin" backup "$ARCHIVE" > "$RECEIPT"` as described in the contract, then:

   ```sh
   bun run rehearse:tier-raise --ledger "$ARCHIVE" --receipt "$RECEIPT"
   ```

   Without `--ledger` it rehearses on a new ledger. It restores the archive into a fresh private directory and works only there, on synthetic pools alongside the stopped pools of the copy. It refuses the ledger configured in `SIRIUS_INCLUDED_DB` (by path or by file identity), a file that is not an `admin backup` archive matching its receipt, a receipt file it cannot read as JSON, a file with SQLite sidecars, and an environment carrying provider credentials. It runs baseline, promote, config-only rollback and forward-revert rollback, prints one line per phase and ends with `result PASS  open attempts 0` or `result FAIL` and a non-zero exit. It removes its directory unless `--keep` is given.

## Promote: generation bump and re-enrolment

1. Suspend each affected pool with `bun "$admin" suspend <pool>` and let in-flight calls drain. Confirm with `audit` that no attempt is open.
2. Install the kit's inventory with every managed provider at the next generation (all generations advance together) and the raised policy. `bun "$admin" manifest` must print the hash `policy:check` printed.
3. Re-enrol each pool against the new manifest: import a fresh statement at the new generation and a higher revision, with `manifestHash` set to the new hash, then `authorize-conservative` with that revision, hash and a new proof digest. The ledger refuses a reservation whose generation or `manifestHash` differs from the current statement, so until this step every included call for the pool is refused rather than served under the old binding.
4. Place the clients' tokens if the kit re-issues them.
5. Run one supervised call at the starting tier. Proceed only when it settles cleanly and `audit` shows zero open attempts.

## Rollback

`admin restore` is never used as rollback. Restore recovers a ledger from an archive after loss; it cannot undo a promotion and would drop history recorded since the backup.

- **Config-only rollback.** Put the previous inventory and policy back unchanged. The manifest hash returns to the previous value, but the ledger is bound to the newer generation and never accepts a lower one, so admission for those pools is refused and nothing spends. Suspend the pools to make the stop explicit. This is the immediate off switch; it does not restore service.
- **Forward-revert rollback.** To serve the previous tier again, publish the previous policy content at a generation higher than the promoted one and re-enrol exactly as for a promotion: suspend, install, import a statement at the new generation, `authorize-conservative`, one supervised call.

## Holds

A provider error, timeout or network failure after reservation keeps a durable hold. Nothing auto-releases it, and it occupies one of the pool's in-flight slots (a conservative pool has one unless it opts in). A higher tier reserves a larger hold per call, and a call that runs into the 90 s upstream limit can leave that hold behind. This is current behaviour; admission-side validation and hold-resolution tooling are later mitigations, and the hold tolerance accepted for a tier belongs to the go-live exposure decision.

- The maestro lists every held reservation (`audit` state `held` or `openAttempts` above zero, or a `supervise` alert) in the daily status.
- The owner resolves it at a terminal. `admin resolve <pool>` is used only on a stopped pool: suspend first, compare independent final billing, then pass the attempt id, the actual amount and the proof. A missing provider report is never proof of zero cost.
- If the supervision timer stopped the pool (a hold unconfirmed after 120 s), the pool ID returns to conservative dispatch without change control: after `resolve`, import a fresh statement (higher revision, same generation and `manifestHash`, observed after the stop and imported after every `resolve`), run `admin reinstate <pool>` with `{"reason": ..., "proof": <sha256 of the owner's evidence>}` on stdin, then `authorize-conservative`. `reinstate` never authorizes, records an auditable event in `history` (also shown by `audit` as `lastReinstate`) and refuses, naming the blocking stop, after a bound or settlement conflict, a variance or a restore; those still need a new pool ID. The full rules are in the [hold-resolution steps](contracts/managed-inference/v1/README.md#agentic-client-kit).
