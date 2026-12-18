# Simple included pools

`SIMPLE_CAP` is an opt-in included-provider mode for owner-operated
project-source seats. It replaces statements, evidence expiry, lots,
proof digests, authorization commands and supervision holds with one
local spending cap. Ledger-backed `STRICT_INCLUDED_ONLY` and
`CONSERVATIVE_INCLUDED_ONLY` pools keep their existing semantics.

## Configure

Use a private directory owned by the Sirius operator (mode `0700`) and
an absolute simple-database path. Sirius creates the SQLite file and its
WAL sidecars with owner-only `0600` permissions.

```sh
export SIRIUS_SIMPLE_DB=/private/operator/simple.db
```

Mark the provider in `sirius-providers.yaml`:

```yaml
managedProviders:
  - schemaVersion: 1
    name: simple-openai
    kind: openai
    apiKeyRef: $SIRIUS_INCLUDED_O
    poolId: simple-openai
    generation: 1
    mode: SIMPLE_CAP
    models:
      - upstreamModelId: gpt-6-luna
        publicModelIds: [openai-fast]
        protocol: responses
        priceVersion: gpt-6-luna-global-standard-20261212
```

Bind a project-source client to the public alias in the included policy.
The usual scoped admission schema, agentic redaction and wire-size cap
still apply. `maxOutput` may be as high as `32768`. Changes to a simple
client's aliases, `maxOutput`, `limitNanos` or agentic settings take
effect when the policy file is reloaded; they do not change the ledger
manifest and do not need a generation bump or re-enrolment.

## Operate

The existing admin entrypoint has a `simple` subcommand. Amounts are
nanos when written as a plain integer, or USD when written with a decimal
point (up to nine decimal places) or a `usd` suffix. A `nanos` suffix is
also accepted for explicitness.

```sh
admin=apps/sirius-api/src/included/admin.ts

bun "$admin" simple set-cap simple-openai 5.00       # set a $5.00 cap
bun "$admin" simple add simple-openai 0.50           # add $0.50
bun "$admin" simple add simple-openai 250000000nanos # add $0.50 exactly
bun "$admin" simple pause simple-openai
bun "$admin" simple resume simple-openai
bun "$admin" simple status simple-openai
bun "$admin" simple status                           # all simple pools
```

Status is JSON containing `capNanos`, `spentNanos`, `remainingNanos`,
`paused`, `updatedAt`, and the five most recent events. One billion
nanos are one dollar.

## Failure behavior

Before transport, Sirius refuses a call with:

- `429` / `pool_cap_reached` when settled spend plus the worst-case
  reservation for the requested output would exceed the cap;
- `503` / `pool_paused` while paused;
- `409` / `pool_busy` while another turn is using the pool. Simple
  pools are single-flight.

A successful upstream response is charged at the usage the upstream
reports. A non-2xx upstream response or a transport failure releases
the reservation without charging it; the response uses the existing
`provider_limited` / `upstream_unconfirmed` mapping. If the outcome is
unknown after upstream acceptance—for example a stream is cut after
bytes arrive or terminal usage is missing—the reserved estimate is
charged once, the event is logged, and the pool keeps serving later
calls.

The simple database is expenditure accounting for the local cap, not a
provider statement or proof of final billing.
