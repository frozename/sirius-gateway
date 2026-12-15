# Conservative grant observations

The existing Sirius ledger owns admission. A user-level service runs the bundled apps/sirius-api/src/included/grant-observation.ts without arguments once a minute and when an input appears. Set SIRIUS_INCLUDED_DB, LLAMACTL_PROVIDERS_FILE and SIRIUS_INCLUDED_POLICY like the included admin process. Use the same service user and a private observations directory beside the ledger. Bundle for Bun with class-validator and class-transformer external. Pin and verify the bundle digest before every invocation. No provider credential is needed for the observation command.

## Reading a grant

Run the same entry point with `--observe` from a trusted interactive terminal. Use the approved host and local observer wrapper for your deployment. Press Enter to skip a pool. For a fresh measurement select the matching organization, check its grant dates, current model prices, account isolation and auto-recharge settings. Type read, reload the displayed official page and enter remaining grant, original amount and separately purchased funds with two decimals each. Use the individual grant row. A project limit, combined balance, organization usage or monthly plan amount cannot replace it. Confirm only unchanged terms. A new grant needs its own reviewed import. If another request settles during the reading, recheck the evidence after the pool drains.

The command does not renew admission directly. The watcher checks the new record and archives it. Check observations/status.json, the archive and the result of `llamactl credits audit`. The latest event returns to waiting on subsequent idle scans. Verify the revision increment, new cutoff and ready state. Refused or rejected files require investigation. A refused capture keeps the mismatched reading beside the ledger, so the advisory cost poll raises a grant-versus-prepaid drift alert for that pool before the operator confirms the correction. Preserve any .checking file after a crash and compare its hash with the ledger history before considering a new observation. Never redate or replay an old one. Exit 2 signals refusal, rejection or a cutoff within an hour. Exit 1 signals an unavailable collector.

## Input boundary

Only a trusted local observer may publish a single-link 0600 JSON file named after the pool in the private directory. See the strict observation schema and fixture in grant-observation.test.ts. The record binds provider, source URL, organization, lot, revision, original and remaining grant USD, excluded prepaid USD, observedAt in milliseconds and explicit confirmations. The watcher cannot authenticate the human or upstream data behind a file. Protect its producer and do not accept model-generated observations or files from an intake workspace. The sha256 proof establishes content identity, not provider attestation.

Refresh applies only to the existing authorization through refresh-conservative. It cannot clear unresolved execution, replace the grant, include prepaid funds, prove an exact paid delta or automatically renew a subscription. Keep the initial one-day evidence window and the earlier expiry guard. Stop the watcher to roll back and retain the database, history and archives. Missing new evidence naturally closes cloud access. Local routing does not depend on this service.

## Optional current-grant authorization

A conservative pool can use its existing grant through the guarded cutoff without daily readings. The default stays observation-bound. The operator must first verify that the current grant has actually been issued, the original statement is still fresh, the account has exclusive use, prices still apply and the grant is isolated with no new spending authority. A project cap, an expected subscription renewal or a forecast cannot establish this. The administrator should suspend the pool immediately if any of these conditions change. External debits after a reading can otherwise go unnoticed.

The included admin entrypoint accepts `authorize-lot POOL` with one JSON document on stdin using these fields.

| Fields | Required value |
|---|---|
| org, lot, revision, generation | Exact active statement and policy identities |
| manifestHash, statementProof | Current inventory digest and evidence digest already registered in the ledger |
| remainingNanos, expiresAt | Exact original observation in integer nano-USD as a string and the conservative expiration in Unix milliseconds |
| monthlyNanos | Independently approved subscription ceiling in nano-USD as a string, at least as large as this issued grant |
| excludedPrepaidNanos, extraSpendNanos | Exact excluded purchased amount or "0", and always "0" for additional spending |

The immediate transaction requires an active conservative authorization, zero open attempts, available funds, the existing reserve of at least $5 or 10% plus one cent, and a remaining term of at most 32 days. This is a single authorization for the identified revision. It appends a history event. It never rewrites the provider observation, reconciles paid charges, resets spending, allows paid fallback or creates a later grant. A previously issued daily authorization cannot be upgraded after its cutoff.

Use `lot-status POOL` to distinguish the original observation time and observationUntil from the effective cutoff and basis. The v1 status and supervision evidenceUntil field conveys effective authorization validity. The grant expiry guard closes admission one hour before expiration. Admission still serializes conservative calls, reserves the uncached upper bound and refuses unresolved execution. Background and ordinary strict requests gain no eligibility. An intervening statement replaces this authorization. A new statement is not required each day. Do not schedule synthetic readings.

Use `revoke-lot POOL` with the exact revision in a JSON object on stdin to return to the original daily window. Repeating the same approval cannot re-enable a revoked revision. Use `suspend POOL` for an immediate stop, including when evidence is disputed. Revocation alone can still leave time on the original observation. An older binary ignores the additional authority and enforces the original deadline. Revoke before a planned downgrade to prevent it taking effect again on upgrade. Preserve all statements, attempts and history. Use normal reconciliation and new grant intake at renewal. Unreconciled spent lots remain fenced from rollover.
