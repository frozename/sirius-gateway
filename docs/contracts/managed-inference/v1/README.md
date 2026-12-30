# Included inference pilot · 12 December 2026

**Disabled by default.** One public, tool-free, pre-reviewed request per approval. This is an offline qualification branch. It does not configure accounts or certify paid-liability protections. No batch, prepaid, billed, automatic failover or background route is available. No new listener is needed.

## Reproduce the joined test

From the Sirius checkout with trusted built siblings and installed dependencies, set LLAMA, PEN and PI to the absolute checkout paths of llamactl, Penumbra and pi-acp. Use Bun 1.4.3. The fixture must use a disposable HOME. Only the three checkout arguments are passed from the calling environment besides PATH. The loopback preload restricts fetch, and the provider transport is replaced in-process.

```sh
d=$(mktemp -d)
f=./docs/contracts/managed-inference/v1/offline
env -i HOME="$d" PATH="$PATH" NODE_ENV=test SIRIUS_LOG_LEVEL=silent \
  bun --no-install --no-env-file --preload "$f/loopback.ts" "$f/joined.ts" "$LLAMA" "$PEN" "$PI"
```

Keep the disposable directory private and discard after inspection. It contains only test profiles, synthetic prompts, random test credentials and a disposable ledger. The driver first captures the synthetic request per protocol against a local substitute. It then repeats both via real StdioAcpAdapter and Pi, llamactl startAgentServer, Sirius Nest/Fastify using createE2eApp and the native handler, with synthetic terminal SSE. Only standard text events are tested for the public seats; a final agentic tool-loop phase replays a captured three-turn client-side tool loop per route on a second ledger against CONSERVATIVE pools and project-source `agentic` clients at the kit exposure (review tier, `maxOutput` 4096), settling every turn, then checks that an identical resend gets 409 and a secret-shaped tool result is redacted before transport and settles without leaving a hold. The legacy provider registry is mocked. The joined harness uses the Pi model/settings templates and directly constructs adapter options. The separate Penumbra tests exercise seat rendering and cancellation.

Observed on arm64 macOS, bases Sirius 7ff4c1d, llamactl bd565148, Penumbra 039c54c6f and Pi 88cedfdd, with worktree changes. Both returned APPROVED, two pools matched, six aliases loaded and both single-use permissions expired after consumption. Each mock settled 2,500 nanos and left zero held. A second synthetic consumer then exercises unique one-shot approvals on the same ledger. The harness asserts that no available alias remains after all approvals are spent.

|Sequential operation|Direct Sirius median / p95 ms|Via llamactl median / p95 ms|
|---|---:|---:|
|Synthetic Responses SSE with SQLite intent and settlement|1.152 / 1.782|1.366 / 1.708|
|Scoped capacity JSON|0.544 / 0.924|0.700 / 1.177|

One run, alternating order, 8 warmups then 40 measured synthetic sends per route and 20 warmups then 200 reads per route. Includes body consumption. Both servers share a Bun process, using separate loopback sockets. A lower relayed p95 in a small sample is noise. No evidence here for production network latency, TLS, throughput, local worker regression or quality improvement. Keep the one local hop. Re-test separate processes under realistic parallel load before expanding. Synchronous reads and per-lot scans are appropriate only for this bounded trial.

## Operator procedure for a later authorized pilot

1. Verify isolated, exclusive grant organizations with actual deposits, usable balances, grant IDs, issuance, expiry and provider-confirmed no paid liability. Confirm exact regional prices, cache field semantics and model IDs independently. No API key or organization membership follows from a subscription alone. Use official API keys only through the protected Sirius environment. Disable any other account access or spend path. A human statement is trusted evidence, not an automatic provider balance check.
2. Start with `disabled.yaml` via llamactl on an absolute shared local path. Configure `LLAMACTL_PROVIDERS_FILE` on Sirius. Use one Sirius authority, local durable storage, mode 0700 parent, umask 077, one absolute `SIRIUS_INCLUDED_DB` and a private absolute `SIRIUS_INCLUDED_POLICY`. Never share the database over a network filesystem or clone it for an active replica. All processes must point to the same file. Bind provider references only on Sirius, `SIRIUS_INCLUDED_O` and `SIRIUS_INCLUDED_A`. Admin projection uses its own `SIRIUS_INCLUDED_STATUS_TOKEN`. No real credentials belong in fixtures.
3. Restrict Sirius reachability and expose only llamactl to clients. Use the llamactl managed-inference runbook. Review the actual isolated serialized request, including system text, tool declarations and paths. The body command hashes JSON.parse followed by removal of the optional UUID prompt_cache_key and JSON.stringify in parsed property order. No other content is ignored intentionally. Never approve private context. Example policy structure with invalid placeholders below. Limit one client to one alias and digest for the first trial.

```json
{"schemaVersion":1,"clients":[{"name":"trial","tokenHash":"<sha256 of private relay-to-Sirius token>","classification":"public","aliases":["openai-fast"],"limitNanos":"1000000000","maxOutput":1024,"approvals":[{"resource":"openai-fast","digest":"<body command result>"}],"allowFunctions":false}]}
```

4. With sending still off, prepare the approved strict inventory revision through change control. Advance all generations together. Run the following local entry point as the dedicated operator with the protected environment, from the repository root. It makes no HTTP calls.

```sh
admin=apps/sirius-api/src/included/admin.ts
bun "$admin" body < reviewed-public-body.json
bun "$admin" init
bun "$admin" manifest
bun "$admin" import < reviewed-statement.json
bun "$admin" history review-a
```

Run init only on a new ledger. The full form is `import [<pool>] < statement.json`. The pool argument is optional: the statement's poolId always selects the pool. When a pool argument is given and differs from that poolId, import prints a usage line on stderr, exits nonzero and imports nothing. More than one argument is refused like any other command. The statement schema is `grantSchema` in `libs/sirius-policy/src/credits/ledger.ts` excluding credentialHash, which the importer derives from the current provider binding. Required keys follow.

- poolId, kind, org, lot, generation and monotonic revision identify the entitlement. Keep stable identifiers through refreshes. One active lot per provider, no overlap.
- issuedAt, observedAt, expiresAt and evidenceUntil use Unix milliseconds. Maximum 24-hour evidence age, two-minute freshness guard, one-hour expiry guard. Renewal requires new evidence and no pending sends.
- grantNanos, remainingNanos, externalNanos, marginNanos and limitNanos use unsigned decimal strings, one billion per USD. The limit is the trial ceiling. Require a positive additional margin. Local debits count against both the reported remaining balance and internal ceiling, deliberately conservative when reporting overlaps. No automatic release at expiry.
- proof is the SHA-256 of retained restricted evidence. manifestHash is the reviewed manifest result binding inventory and policy. isolated, noPaidLiability, noPurchasedFunds, exclusive and pricesConfirmed must be true, autoRecharge false. Verify the selected credential belongs to that exact organization before import. Hashes cannot independently establish that fact.
- A false result or nonzero exit requires investigation. Failed imports do not revoke earlier statements. **Suspend first** if prior evidence becomes unreliable. A refreshed statement does not clear suspension.

5. Only when separately authorized, permit `SIRIUS_INCLUDED_ENABLE=1` for the intended process, verify matching status, then expose exactly one relay mapping. A single public Responses fixture with maximum 1,024 output tokens needs a 263,268,000 nano hold on the reviewed Luna tariff. Enforce a separate $1 ceiling. No automatic retries. Compare provider reports, ledger, output and zero paid delta before adding another approval. No public traffic until eligibility, live headers, rollback and logging redaction are checked. The request hash is unique per consumer across all lots, regardless of client retry key. A digest used once stays consumed.

## Incident handling

Run `bun "$admin" suspend review-a` before changing evidence or removing mappings. Verify refusal. Drain all in-flight clients. A transport failure, missing usage, validation failure, cancellation or process exit can leave a durable hold, which blocks the pool. Inspect history for the attempt ID, preserve evidence and compare independent final billing. A missing report is never proof of zero cost. For a suspended, drained pool only, `resolve review-a` takes stdin JSON with id, actualNanos and proof of final liability. A bound violation records the debit and stops the pool even when the command returns false. Inspect history before further action. Refresh the statement after stopping. `resume review-a` takes revision and proof on stdin and requires fresh evidence after the stop and no open attempts. Never clear holds by editing SQLite. Restrict the operator role and retain evidence separately. Preserve the database and its WAL using consistent backups. Disable the relay and runtime switch on rollback, then publish a higher disabled revision. Verify local inference independently.

Outstanding gates include live settlement and model validation, provider statement reconciliation, administrative audit hardening, isolated deployment and restore testing, verified task receipts, scheduler integration and paired quality evaluation. The included pools are independent of existing signed-in agent quotas.

## Reconcile a reporting cut

Use `bun "$admin" reconcile review-a < statement-cut.json` with a finalized, drained provider reporting cut. Example **synthetic** input below. Supply the actual org, lot and current evidence revision. Record exact values in nanodollars. Do not round displayed cents into a claim of exact equality.

```json
{"org":"offline","lot":"fixture","revision":1,"observedAt":1797094000000,"remainingNanos":"1999997500","paidDeltaNanos":"0","externalNanos":"0","proof":"<sha256 of independent report>"}
```

A match requires the opening balance minus this lot's settled amounts, no open attempts or changed external debits, and zero paid delta since enrollment. A mismatch suspends the pool. No balance is topped up by reconciliation. A duplicate identical report does not count twice. Observe distinct final reporting windows. A lagging or low-precision provider UI cannot certify this test. Retain the underlying evidence outside the repository. This command compares operator-supplied evidence and cannot verify its origin.

## Mini release rehearsal

Use `LLAMA`, `PEN` as above, and set `OUT` to a new absolute path. Run `sh docs/contracts/managed-inference/v1/offline/mini/package.sh` on arm64 macOS with Bun 1.4.3. The isolated test package includes the existing adapter's relative operator-paths dependency and native tokenizer. Production build mode avoids a development logger worker path tied to the build host. Check `shasum -a 256 -c SHA256SUMS` inside a private disposable copy on the target. From that directory run with absolute variables for the trusted Bun, existing resident gateway bundle and installed pi-fleet root containing bridge and runtime.

```sh
env -i HOME="$PWD" PATH=/usr/bin:/bin "$BUN" --no-install --no-env-file --preload ./loopback.ts rehearse.ts "$GATEWAY" "$PI_FLEET"
```

The exact gateway digest is required before making a **copy** with the included route inserted before the /v1 guard. The harness never replaces the installed file. It uses throwaway ports, an empty worker map and a missing test kubeconfig. No worker is asked to switch. The test provider preload intercepts outbound fetch in the test Sirius process, with synthetic credentials only. Never load the test preload or test profiles in production. These are rehearsal artifacts. The harness exercises both protocols, exact settlement, reconciliation, exhausted permissions, failure isolation and restart of the original bundle on the disposable port. Its last phase, `agentic.ts`, starts a second disposable instance of the packaged bundle on its own throwaway port, ledger and policy, enrols two opted-in agentic clients at the review tier with synthetic balances, and drives a three-turn tool loop per protocol directly against the private listener: every turn reserves and settles, an identical resend gets 409, a secret-shaped tool result is redacted and settles, and both pools end with zero open attempts. Only that instance sets `OFFLINE_AGENTIC=yes`, which lets the test provider preload answer tool-bearing bodies; the tool-free phases keep refusing them. The agentic phase needs no resident gateway and also runs on its own from the verified package directory: `env -i HOME="$PWD" PATH=/usr/bin:/bin "$BUN" --no-install --no-env-file --preload ./loopback.ts agentic.ts`. It leaves files private for inspection. Verify the independently running gateway's health before and after.

Production needs an independently installed runtime directory with only the intended artifacts, protected configuration, account evidence, service supervision and reviewed change window. The candidate's local fallback is inherited from the installed bundle unchanged. Do not regenerate the live wrapper from old benchmark sources as they can name a different fallback port. Never install this patch over a different digest.

## Optional background capacity

Use a separate approved client with `"background": true`. A client cannot request a different class over HTTP. This changes the policy hash, so provision it in the reviewed manifest. The dedicated identity has zero eligible requests by default. After matching the current statement via reconcile, review and submit the exact `backgroundWindow` object from the llamactl forecast to `bun "$admin" window < reviewed-window.json`. The opening amount must still match under the ledger write lock. All consumers draw from the same pool. Each send rechecks elapsed time, revision, quota and the protected floor. A new statement invalidates the window. Disabled or missing forecasts allow no additional background sends after the existing short window expires. Suspend the pool for immediate revocation. The admin feed reports aggregate availability, while clients must poll scoped capacity and honor its shared group. Automatic queue dispatch remains disabled.

The local joined test uses an isolated timing identity to verify initial refusal, reconciliation, forecast publication, atomic opening, synthetic sends and exhausted approvals. The mini rehearsal separately verifies basic delivery using the installed Pi runtime.

## Ledger monitoring, backup and recovery

Run `bun "$admin" audit review-a` and repeat for review-b. This local read reports ledger state, statement revision, held and settled amounts, remaining authorization, evidence and expiry deadlines, open attempts, last comparable report and its paid delta. A missing paid report is null. The reconciled flag goes false on later intents, settlements, statements and stops. Check the actual scoped route separately. A financially ready pool can still have no eligible principal, alias or unused approval. Alert immediately on paid delta, unexplained variance, unresolved holds past the transport timeout, missing archives or an unexpected suspension. Alert before the evidence or expiry guard. Avoid forwarding history, request digests or financial reports to consumer logs.

Use absolute paths under owner-only directories. The database name and all its SQLite sidecar names must be unused at the destination.

```sh
umask 077
bun "$admin" backup "$ARCHIVE" > "$RECEIPT"
SIRIUS_INCLUDED_DB="$NEW_DB" bun "$admin" restore "$ARCHIVE" < "$RECEIPT"
SIRIUS_INCLUDED_DB="$NEW_DB" bun "$admin" audit review-a
```

Use a new receipt path each time and retain the verified SHA-256 separately in trusted storage. Backup uses SQLite VACUUM INTO to include committed WAL data in one consistent snapshot. The archive stores all pools suspended under a non-serving schema version. Restore validates the digest, integrity and foreign keys and publishes to a new filename without replacement. It preserves open attempts and consumed IDs and appends a stop record to each pool. A checksum establishes integrity only relative to the supplied receipt.

For a real recovery, first fence every old writer and provider connection, drain or classify outstanding requests, and retain original database files for audit. Never operate two active copies. Verify every account and report since the backup cut including later requests, refunds and holds. An archive cannot recreate post-cut attempts. If any are missing, keep the replacement stopped until the exact history is recovered or the liability independently resolved and affected authorizations retired. Rotate all previously approved bodies and identities affected by the gap. A refreshed grant does not imply that older traffic was free. Every resume after any stop now requires a newer statement observed no earlier than the stop, a successful subsequent reconciliation of that revision, no open attempts and a separate resumption proof. Restore and monitor each pool independently. Never copy a live SQLite main file in isolation.

## Private listener profile

Set `SIRIUS_PROFILE=included-loopback` in the service environment at process start. Only `/health` and the four included routes are registered. Legacy providers, startup model discovery, CORS, Nest dotenv loading and the normal inference catalog stay out of this profile. The server forces IPv4 loopback. Specify an unused `SIRIUS_PORT` explicitly. The default profile retains existing behavior. A private profile health result shows the process switch, not a grant entitlement. It also reports `build.commit`, stamped from `git rev-parse HEAD` by the bundle build script and `unknown` when a bundle carries no stamp. Readers must treat health payloads as open objects: extra additive fields such as `build` must not fail a parse. Inspect the scoped capacity and ledger separately.

Run with a clean environment, a dedicated private working directory and `bun --no-install --no-env-file`. Pin the runtime and verify the release digest. Keep `SIRIUS_INCLUDED_ENABLE=0` at commissioning. Verify the launch supervisor owns the loopback socket, health reports `admissionEnabled=false`, both included status and capacity return HTTP 503 and `/v1/models` returns 404. Review logs for unexpected activity. Install only production bundles, no test preloads. Provision future credentials separately through protected service-only supply. Never place keys in a service definition. Stop and unload only this service on rollback, disable automatic loading, and preserve the state directory. Verify the existing fleet listener independently.

The mini harness builds the Penumbra adapter registry, AgentChat schema and full worker configuration schema. It renders the same seat, launch command, profile and settings intended for the worker with a synthetic token, empty working directory, explicit split SDK path, loopback test origin and test-only preload. It invokes the standard adapter factory twice per protocol for capture and replay. This verifies the runner configuration. The live worker's claim, prompt enrichment, permission handling and acceptance record remain separate gates.

### Included-first Anthropic accounts with a separate prepaid balance

For an isolated, provider-confirmed no-new-liability account with an older prepaid balance, set `noPurchasedFunds` to false and include the exact positive `excludedPrepaidNanos` in both the statement and every reconciliation. The balance is excluded from grant size, limit and availability. A mismatch at reconciliation stops the pool. A refresh of the same lot cannot change the excluded amount. Omit this field for pure grants and retain `noPurchasedFunds: true`. OpenAI cannot use the exception. The importer still requires auto-recharge off, exclusive access, confirmed pricing and no paid liability.

Require a reviewed eligible API body, a completion guard and a conservative ceiling inside the actual included balance and the remaining calendar-month limit. Exclusion alone cannot control the provider's billing order. Do not use the excluded funds to replenish a grant. A later purchase, debit or change to the linked account requires investigation. Suspend, reconcile and archive before downgrading. Older binaries cannot parse the new statement, so roll back to disabled admission with the durable ledger preserved.

### Scheduled supervision

Bundle the admin entrypoint as in offline/mini/package.sh. Place the verified admin.js beside supervise.ts under a private supervision directory adjacent to state. Supply SIRIUS_INCLUDED_DB and SIRIUS_SUPERVISOR_DIGEST (the pinned SHA-256 of admin.js). Pass pool IDs as positional arguments. Run under Bun with --no-install --no-env-file, a private HOME and no inherited credentials. The mini profile uses StartInterval 60 with RunAtLoad and no KeepAlive. It checks local health on 7947 and private Sirius health on 17967. It neither sends prompts nor reads keys.

The new admin command supervise takes one pool ID. Unlike audit it may suspend a pool. A single immediate transaction checks unconfirmed intents at least 120 seconds old and suspends the pool without releasing liability. Repeated checks do not repeat the stop. Later settlement cannot resume a stopped pool. The command never refreshes grant evidence. Atomic state/supervision.json is derived telemetry valid for three minutes. Treat missing, stale or malformed results as unknown. Exit 2 indicates an alert such as unreconciled usage or unreachable health. A missing paid amount is unknown. A healthy listener does not imply eligible capacity. To remove the timer unload only dev.sirius.included-supervision and retire its LaunchAgent plist. Keep the database and suspended state.

### One explicitly authorized public review

An operator suspension leaves ordinary traffic closed. The separate local admin command authorize-review takes a pool and a strict JSON receipt on stdin with revision, manifestHash, consumer, model, key (the approved normalized request digest), proof (distinct approval digest), ceiling (nano-USD string) and until (epoch milliseconds). Only use after separate explicit authorization of the exact body, model, consumer and ceiling. It does not reconcile previous transactions. No consumer can issue it.

A review requires fresh evidence, an operator stop, no financial stop or variance in history, no outstanding attempt, sufficient remaining authorization including all prior debits, and a validity window of at most 15 minutes. A review reservation still goes through the ordinary manifest, pricing, identity, input, allowance and quota gates. The permit must be the last pool event. A committed intent consumes it atomically. Any intervening event invalidates it. A new stop revokes it. Shared capacity stays unavailable. Never automatically issue another permit or turn these receipts into a standing release process.

### Operator and scheduler reads

Upgrade the llamactl status reader before enabling the extended Sirius response. Older strict readers will treat unfamiliar fields as unavailable. The authenticated status projection includes a reconciliation object for registered pools. Its expectedRemainingNanos is derived from the first statement for the current lot less all settled debits. An open attempt, missing opening or negative result gives null. The latest reportedPaidNanos can describe a previous cut. Only reconciled=true binds it to the current statement and all subsequently settled activity. Never copy the estimate into an operator proof.

The scoped capacity endpoint exposes no ledger amounts. Once spending is positive it withholds new advertisements until an independent cut covers that spending. The original explicitly approved body, rate, principal, deadline and transactional reservation checks remain authoritative for execution. Discovery provides no authority to run a task. The three-project loopback fixture checks independent disappearance of the two model aliases at the next Penumbra probe TTL and cover for the protected background window.

## Conservative grant-only dispatch

The separately authorized CONSERVATIVE_INCLUDED_ONLY mode permits single-turn project-source clients. Each has exactly one alias, an explicit nonempty projects allowlist, no function calls or background execution and an empty approvals array. Public clients still require exact body digests. Bind the credential to the trusted local caller. The caller supplies the project from the verified dispatch context. No externally supplied cache namespace, caller system context or project label is forwarded. The request digest covers the project and normalized payload. Identical payloads on the same seat are rejected even in a fresh conversation.

### Opt-in agentic tool-loop seats

A project-source client may carry `"agentic": true`, which requires `"allowFunctions": true` on the same client. Both fields default to false; a policy that sets one without the other, or sets `agentic` on a public client, fails to load and the included routes answer 503. An agentic seat sends a native multi-turn tool loop — client-side function tools only — through the same `/included/v1/responses` and `/included/v1/messages` routes. Admission, the worst-case reservation, settlement, the single in-flight limit, terminal-frame withholding, the identical-payload refusal and the ledger are unchanged. Each turn is a separate request and a separate reservation; turns are bound by the caller supplying the prior transcript.

The opt-in flag name `agentic` is final, fixed here before any kit writes it into a policy. The field name enters the manifest hash, so the name is part of the reviewed contract: renaming it is a policy change, not a refactor.

Tool-call frames stream before settlement exactly as text frames do: the pass-through forwards every non-terminal frame uninspected and withholds only the terminal chunk until settlement has been recorded. Reservation gates spend. The seat profile — write fence, no MCP, worktree-only writes — gates side effects. Settlement is bookkeeping. A provider error, timeout or network failure after reservation leaves a durable hold, exactly as it does for every other included seat today; there is no auto-release of a provider error without usage, and hold behaviour is unchanged by the opt-in.

The schema stays a strict allowlist. Messages accepts `text`, `tool_use` and `tool_result` blocks, plus a contiguous replayed run of one to eight `thinking` (`type`, `thinking`, `signature`) or `redacted_thinking` (`type`, `data`) blocks only as the leading blocks of an assistant message whose remaining content is limited to `text` and `tool_use` blocks and includes at least one `tool_use` block, in the bounded shape Pi echoes; `tool_result` content is text or `text` blocks. Responses accepts a leading `system` item, `user`/`input_text`, `assistant` `message`/`output_text` (optional `status: "completed"`, `phase` limited to `commentary`/`final_answer`), `function_call` (optional `status: "completed"`), `function_call_output`, and the bounded replayed `reasoning` item Pi emits; the reasoning item is validated and then dropped before forwarding because its encrypted content cannot be inspected, with dependent item ids removed. Tool calls must be paired: a `tool_result`/`function_call_output` without a preceding matching call fails, as does a call with no result in the next user turn; a user turn that carries results must open with them, before any text; Messages roles must alternate and open and close on `user`. Hosted or server-side tools, non-text media, `metadata`, `betas`, `tool_choice` values beyond `auto`/`none` and any unknown key fail closed. No top-level `thinking` configuration is added or forwarded on Messages. Tool declarations are client-side function tools only, with duplicate names refused and the schema root required to be `type: "object"`: at most 32 per request, plus 256 Messages turns or 512 Responses items, 32 content blocks per turn, 96,000 characters per text or result field. `function_call.arguments` is capped at 96,000 characters before parsing and must decode to a non-null, non-array JSON object without duplicate keys; an empty string is refused because Pi always replays `JSON.stringify` of the parsed tool input, so a parameterless call arrives as `{}`. Field grammars are split per provider and per field: Anthropic tool names allow 1-128 characters of `[A-Za-z0-9_-]` (documented) and tool ids 1-64 (the bound Pi cites from Anthropic); OpenAI item ids carry the `fc_`/`msg_` prefixes Pi enforces. The OpenAI 64-character ceiling for tool names and opaque call ids is a chosen fail-closed assumption, unconfirmed upstream. The caller system text is replaced with a gateway-fixed instruction and no project label is forwarded. For an agentic seat, the credential scan redacts every match it can remove safely: matches in forwarded message text, tool-result content, `function_call_output`, object keys and decoded keys and values inside `function_call.arguments` become `[REDACTED:credential]`, with decoded arguments re-serialized. Matching is decided on the NFKC scan form while redaction replaces the original span. Arrays of strings, adjacent text blocks and adjacent text/tool_result runs are scanned as joined text; an exact cross-element span is replaced in place when the surrounding elements remain valid, otherwise each affected element becomes the placeholder. A complete armored private-key block is replaced as one span. Thinking text, opaque thinking `signature`/`data`, credential-shaped constrained tool names and ids, key-renaming collisions and missing or mismatched key armor cannot be redacted without corrupting the wire and are refused before reservation with 403 `unapproved_input`; clean signed replay blocks remain byte-identical. Non-agentic scoped seats keep refuse-on-match behavior. One count-only log line is emitted per redacting request. The 768 KiB wire cap is measured on the exact serialized bytes after redaction, both at admission and again after the upstream model id substitution in `prepare`, before the ledger reserves. The scoped context v1 segmentation is skipped for agentic seats; prompt reuse for tool loops is unqualified.

```json
{"schemaVersion":1,"clients":[{"name":"agent-a","tokenHash":"<sha256 of private relay-to-Sirius token>","classification":"project-source","aliases":["anthropic-fast"],"projects":["approved-project"],"limitNanos":"9000000000","maxOutput":4096,"approvals":[],"agentic":true,"allowFunctions":true},{"name":"agent-o","tokenHash":"<sha256 of private relay-to-Sirius token>","classification":"project-source","aliases":["openai-fast"],"projects":["approved-project"],"limitNanos":"9000000000","maxOutput":4096,"approvals":[],"agentic":true,"allowFunctions":true}]}
```

Captured request shapes for both routes live in `offline/fixtures/agentic-*.json`, sanitized from a real Pi runtime. Because every turn re-reserves at the worst-case bound, an agentic seat needs usable headroom per turn on the same pool; the joined harness settles a three-turn loop per provider at the review tier and asserts zero held after every turn.

Import a verified statement with the existing admin entrypoint. The deployment must explicitly authorize the manifest and statement revision using authorize-conservative with the pool ID and a proof digest. The margin must cover the greater of USD 5 and ten percent of the whole grant plus one cent. Prior local debits remain deducted. A stop, a variance, an unconfirmed attempt, an expired statement or a changed manifest prevents use. Authorization needs the fresh statement to be the latest event (or followed only by an owner `reinstate` for that same revision), no variance in the pool's history, and every stop either an operator suspension observed before the statement or a supervision timer stop covered by an owner `reinstate` (see the hold-resolution steps under the agentic client kit). `reinstate` itself never authorizes. A successful reservation precedes transport. Partial, missing or ambiguous usage leaves a durable hold. Local settlement alone leaves the provider paid delta unknown.

For subsequent observations on the same lot, refresh-conservative accepts a protected JSON record on stdin, referencing the current revision and manifestHash. Supply the unchanged org and lot, observedAt in UTC milliseconds, remainingNanos as a decimal string, explicit autoRecharge false, exclusive true, pricesConfirmed true and proof as the digest of the new observation. Include excludedPrepaidNanos when applicable. Require a fresh observation after the last settlement. Never resubmit a previous observation with a newer timestamp. The updated revision has an evidence window of at most 24 hours from observation. The existing completion guard still applies. This does not renew an expired grant or reconcile an exact invoice.

Check real provider balances and funding controls separately. No automated access to a consumer browser session is required or permitted by the service. Stop at a reporting gap. A paid route is never selected by this module.

### Agentic client kit

Opted-in agentic clients reach a pool only through a kit that swaps the bundle and the policy together, at a generation above the tier-raise kit. The kit itself (the policy with token hashes, client ids, projects and limits, the statements and balances, the relay entries) is assembled in the operator area outside this repository and applied by the owner at a terminal. This repository carries only generic tooling: the template `offline/agentic-kit/policy.template.json`, which encodes the reviewed exposure and leaves every owner value as a `<owner: ...>` placeholder, and the rehearsal below.

Go-live exposure (owner decision, 17 December 2026):

- Tier: the review aliases, `anthropic-review` and `openai-review`, at `maxOutput` 4096. `maxOutput` is raised only after one supervised agentic call settles cleanly, and a raise is a policy change shipped as a new kit.
- Call cap: 25 POSTs per agentic process. The client side enforces it (the agentic seat profile caps inference POSTs per process); the gateway does not count calls. The gateway bounds spend through each client's `limitNanos` and the worst-case reservation of every turn.
- Hold tolerance: small. Nothing auto-releases. The maestro reports durable holds daily and the owner resolves them at a terminal.
- Kit clients: `"agentic": true`, `"allowFunctions": true`, one review alias each, `maxOutput` 4096, `approvals` empty. Token hashes, balances, client ids, projects and limits are never committed.

At `maxOutput` 4096 every review-tier turn reserves its worst-case bound before transport: 5,311,440,000 nanodollars on `openai-review` and 2,540,960,000 on `anthropic-review`. The pool's usable amount and the client's `limitNanos` must cover one such hold at a time, and every turn of a tool loop needs it again.

One agentic dispatch holds the provider's single in-flight slot for its whole duration. The limit stays 1: the kit changes neither `maxActive` nor `conservativeConcurrency`, and the capacity route keeps reporting `maxConcurrency` 1. Each turn holds the slot from its reservation until its settlement, and the turns of one dispatch run back to back, so while an agentic dispatch runs every other client of that pool, agentic or not, sees `freeSlots` 0 and its POST gets 409 `admission_refused`. Others can only slip in between turns. A turn that ends in a durable hold keeps the slot until the owner resolves it. Schedule agentic dispatches one at a time per provider.

Durable holds. A provider failure after the reservation never settles and never releases:

| Upstream outcome after reservation         | Caller sees                | Ledger                                               |
| ------------------------------------------ | -------------------------- | ---------------------------------------------------- |
| error status (for example 500)             | 502 `upstream_unconfirmed` | one open attempt holding the turn's worst-case bound |
| 429                                        | 429 `provider_limited`     | one open attempt holding the turn's worst-case bound |
| no answer within the 90 s transport limit  | 503 `included_unavailable` | one open attempt holding the turn's worst-case bound |
| network failure                            | 503 `included_unavailable` | one open attempt holding the turn's worst-case bound |
| refused before reservation (403, 409, 422) | the refusal                | nothing written                                      |

The hold occupies the pool's only slot, so every later call on that pool gets 409 until it is resolved. A missing provider report is never proof of zero cost.

Resolving a hold (owner at a terminal):

1. `bun "$admin" suspend <pool>` and stop the agentic seat for that provider.
2. `bun "$admin" history <pool>` to find the attempt ID; obtain the provider's final liability evidence for it.
3. `bun "$admin" resolve <pool>` with `{"id":"<attempt>","actualNanos":"<final liability>","proof":"<sha256 of the evidence>"}` on stdin.
4. Import a fresh statement observed after the suspension (higher revision, same generation and `manifestHash`) with `import`.
5. Only when the supervision timer stopped the pool (`history` shows a `stop` with detail `unconfirmed after transport deadline`): `bun "$admin" reinstate <pool>` with `{"reason":"<why the pool may serve again>","proof":"<sha256 of the owner's evidence>"}` on stdin. Skip this step after a plain operator suspension.
6. Run `authorize-conservative <pool>`.
7. `bun "$admin" audit <pool>` must show `state` `ready` and `openAttempts` 0.

`authorize-conservative` refuses a pool whose history holds a variance or any stop other than an operator suspension, unless that stop is a supervision timer stop (a hold unconfirmed after 120 s) covered by a later owner `reinstate`. A bound or settlement conflict, a variance and a restore stay permanently non-reinstatable; bringing such a provider back needs a new pool ID through change control.

`reinstate <pool>` is owner-only, never authorizes by itself and fails closed. It refuses, naming the reason, unless all of these hold:

- the pool is stopped and its history has no variance;
- every stop since the last conservative authorization is an operator suspension or a supervision timer stop, at least one is a timer stop, and every other stop in the history is already cleared (a refused stop is named, for example `stop #41 (bound exceeded) is permanently non-reinstatable`);
- the pool has zero open attempts, and every hold that was open when the timer stopped the pool was closed through `resolve` with proof (a late settlement does not count);
- a fresh statement was imported after the latest stop, with a higher revision and the same generation and `manifestHash` as the statement in force at that stop, observed no earlier than the stop, and still the newest event in the pool's history (import it after every `resolve`; a statement imported while a hold was open is refused and must be imported again);
- not every supervision stop since the last authorization is already covered by an earlier `reinstate` (a second reinstate before `authorize-conservative` is refused);
- stdin is exactly `{"reason": non-empty string, "proof": sha256 hex}` and the proof was not used by an earlier reinstate.

On success it appends a `reinstate` event to the pool's history with the reason, the proof, the covered stops (sequence numbers, times and reasons), the statement revision and a timestamp, and prints `{"reinstated":true,...}`. `history` shows the event and `audit` reports it as `lastReinstate`. From then on `authorize-conservative` treats the covered timer stops as cleared; any later stop still blocks. A refusal prints `{"reinstated":false,"refused":"..."}`, repeats the reason on stderr and exits 1. The rehearsal exercises both paths: an operator suspension, and a supervision stop returned to service through `reinstate`.

Applying the kit (owner at a terminal):

1. Rehearse it on a backup copy of the live ledger (below) and keep the PASS record.
2. Confirm the tier-raise kit is applied at generation N, the cost verdict or a named waiver, and the relay entries for the new clients.
3. Install the bundle together with the kit inventory and policy at generation N+1. Until the next step every included reservation is refused, because the generation and manifest no longer match the ledger.
4. For each pool: `manifest`, then `import` a fresh statement at generation N+1 carrying that `manifestHash`, then `authorize-conservative`.
5. Place the agentic tokens and relay entries and enable the agentic seats.
6. Run one supervised agentic call per provider and confirm it settled (`audit`: `openAttempts` 0) before wider use or any `maxOutput` raise.

Rollback never uses `admin restore`:

- Config-only: put back the generation N bundle, inventory and policy. The ledger stays at N+1, so every included reservation is refused with 409 and the agentic tokens get 401; nothing is written to the ledger. This is a fail-closed stop, not a return to service.
- Forward revert: republish the prior policy at generation N+2, import a fresh statement at N+2 and run `authorize-conservative`. The prior clients are served again and the agentic tokens get 401. A pool with an open hold is not re-authorized until the hold is resolved.

Rehearsal:

```sh
bun run rehearse:agentic-kit --ledger "$COPY" --live "$LIVE"
```

`$COPY` is a quiescent copy of the ledger, normally an `admin backup` archive. The rehearsal never writes to it: it copies it into a fresh private temporary directory, resets the archive's non-serving marker on that private copy only (this is not a restore), and runs in one process with synthetic provider credentials and a fake upstream in place of the provider transport, with network access refused. It refuses the configured live ledger (`SIRIUS_INCLUDED_DB` or `--live`, also through a symlink or hard link), a copy with SQLite sidecars beside it, a run where the live path is unknown, relative or does not exist (a mistyped live path protects nothing), and an environment that carries provider credentials. The paths are compared after expanding a leading `~` and resolving linked directories, so the refusal does not depend on the live file existing. On an existing copy it rehearses exactly one serviceable pool per provider kind; pool IDs held out by a variance or by a non-operator stop that no owner `reinstate` covers (which cannot return to conservative dispatch as they stand) are ignored and counted in the record as retired, and a second serviceable pool of one kind stops the run with FAIL. It renders synthetic kit clients from the template, keeps the lot balances found on the copy and stops with FAIL when they cannot cover a review-tier hold. `--synthetic --ledger <new path in an owner-only directory>` first builds a synthetic post-tier-raise ledger and writes its `admin backup` archive to that path, then rehearses on it. `--keep` keeps the private working directory.

It prints one line per pass criterion, a `RECORD` JSON line and `RESULT PASS` or `RESULT FAIL`, and exits non-zero on any failure:

1. promote at generation N+1, then config-only rollback, then forward-revert rollback at N+2;
2. each turn of a three-turn tool loop per protocol reserves and settles;
3. an identical resend gives 409;
4. a secret-shaped tool result is redacted before upstream transport, reserves and settles, and leaves no hold;
5. each faulted upstream mode (500, 429, transport timeout, network failure), each on its own fork of the promoted copy, leaves exactly one open attempt holding the turn's worst-case bound, and the pool refuses the next call; the 90 s transport deadline is compressed inside the rehearsal process only;
6. the rehearsal ledger ends with zero open attempts and each fault fork with exactly its documented hold.

Two supporting drills are part of the record: S checks that one streaming agentic turn takes the pool's single slot from every client until it settles, and R runs the owner's resolution steps above, including, after a supervision stop, the refused re-authorization without `reinstate` and the return to service through `reinstate`, `authorize-conservative` and a settled call.

### Organization cost reports

Run the cost-poll.mjs companion under Bun with --no-install and --no-env-file from a private release directory two levels below the service root. Bundle apps/sirius-api/src/included/cost-poll.ts as cost-poll.js and the existing llamactl core config/secret.ts resolver as secret-ref.js with --target=bun. Pin their digests. Schedule every 900 seconds using launchd, with HOME set to the service user's home and PATH limited to /usr/bin and /bin. Use a dedicated process with no inference credentials. Configure separate generic password items in the service user's login keychain, account sirius-billing, services sirius-billing-openai and sirius-billing-anthropic. Never supply keys as command arguments. Only use organization reporting credentials for the intended dedicated organizations.

The process uses GET on the fixed [OpenAI Costs](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs) and [Claude Analytics Cost](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api) endpoints. It compares whole-organization costs to the local lot's send times, from a UTC midnight issuance up to the last whole hour for at most 31 days. OpenAI numeric USD is decoded from decimal source. Claude decimal cents are pre-credit and may lag by a day. The two reports are independent. Partial pages, unsupported windows, invalid currency and ambiguous data cannot generate a successful comparison. A dedicated reporting identity must be mapped to exactly one pool per provider. The service cannot verify this identity from an aggregate alone.

The ledger connection is read-only. Snapshot state/costs.json is replaced atomically. Exit 2 means inspection needed including missing credentials or a timing difference. Exit 1 means the collector could not write a valid report. The reader rejects snapshots over 30 minutes old. Even aligned rows have null grant balance and paid attribution. Investigate differences against the provider before correcting the ledger. Never use this report to renew a grant, extend freshness, clear holds, or infer zero liability.

Each successfully collected report row also carries an advisory `grant_vs_prepaid` verdict: `ok`, `drift` or `unknown`. It is computed only from the grant-observation comparison, never from the billing cost data: for a pool whose statement carries `excludedPrepaidNanos`, the latest observation of that pool's own files in the observations directory beside the ledger is compared with the statement value. Only exact names written for that pool count, because pool ids may contain dashes, and an observation must be fresh (observed within one report interval by default, overridable through the environment) and bound to the current statement's org, lot and revision. Equal and accepted is `ok`; a fresh mismatched reading is `drift` and adds a snapshot-level `alerts` entry, which exits the job 2 like a supervision alert within one report interval. A reading refused at capture or consume time because its prepaid balance differs is kept as a `.refused`/`.rejected` record and also drifts. A pool without `excludedPrepaidNanos`, without a fresh bound observation of its own, with a missing billing credential or with a billing API error reports `unknown` and never `ok`; a missing verdict field on a failed row is read as `unknown` too. The field is additive and read-only, with no flag, and changes no admission, reservation or settlement behaviour. Release gates treat `unknown` as blocking unless a named owner waiver records the prepaid exposure. A `drift` alert is an inspection trigger only: verify against the provider, never infer grant or paid attribution from it, and never block admission on it.

## Tiers and the tier raise

A project-source client's tier is its single alias. The aliases come from the inventory (`disabled.yaml` ships them); the upstream model behind each alias and its price come from the inventory and `libs/sirius-policy/src/credits/pricing.ts`. Each call reserves the worst-case hold for the client's `maxOutput` before transport. Holds below are at the `-global-standard-20261212` tariff with `maxOutput` 4096, in nano-USD.

| Tier | OpenAI alias | Hold | Anthropic alias | Hold |
|---|---|---|---|---|
| fast | `openai-fast` | 265,572,000 | `anthropic-fast` | 635,240,000 |
| standard | `openai-standard` | 2,655,720,000 | none | |
| review | `openai-review` | 5,311,440,000 | `anthropic-review` | 2,540,960,000 |
| frontier | none | | `anthropic-frontier` | 5,081,920,000 |

**Starting tier for the raise.** The raise starts at the review tier with `maxOutput` 4096. Nothing goes higher, neither a higher tier nor a larger `maxOutput`, until one supervised call at that tier settles cleanly: the settlement is recorded and `audit` shows zero open attempts and no held reservation. A higher tier or a larger `maxOutput` raises the per-call hold, and a provider error after reservation keeps the full hold.

Any policy edit changes `manifestHash`, which invalidates the grant binding, so a raise is a generation bump with re-enrolment, applied by the owner at a terminal as a kit. Check every candidate first with `bun run policy:check <candidate-policy-file> --tiers <tier-inventory-file>`: it runs the gateway loader, prints the would-be `manifestHash` and exits non-zero naming the offending path on an unknown key, a model outside the tariff or a tier missing from the inventory. Rehearse the promote and both rollbacks with `bun run rehearse:tier-raise`, on a fresh ledger or with `--ledger <admin-backup-archive>`; it never writes to the supplied archive or the live ledger. The full procedure is in [`docs/tier-raise.md`](../../../tier-raise.md). Kits themselves (policy with token hashes, manifest, balances) never enter this repository.

## Scoped prompt reuse

When a project-source client supplies a validated scoped context v1 handoff, the two qualified fast profiles can reuse earlier inspection records. Responses uses explicit short-lived breakpoints and Messages uses ephemeral blocks. Turn controls and new source on a final or fully read review turn have no write marker. The gateway still reserves the full miss and write bound. Use the observed token classes for settlement. Account for reasoning within output once. Longer retention, warming traffic and changes to funding eligibility are outside this feature.

Enable the gateway before opting in the consumer. During rollback, remove the consumer opt-in first. No ledger reset is required.
