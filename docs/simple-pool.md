# Simple included pools

`SIMPLE_CAP` is an opt-in included-provider mode for owner-operated
project-source seats. It replaces statements, evidence expiry, lots,
proof digests, authorization commands and supervision holds with one
local spending cap. Ledger-backed `STRICT_INCLUDED_ONLY` and
`CONSERVATIVE_INCLUDED_ONLY` pools keep their existing semantics.

## Configure

Use a private directory owned by the Sirius operator (mode `0700`) and
an absolute simple-database path. Sirius creates the SQLite file and its
WAL sidecars with owner-only `0600` permissions. The simple database
must not be the same file as `SIRIUS_INCLUDED_DB`, including through a
symlink or hard link.

```sh
export SIRIUS_SIMPLE_DB=/private/operator/simple.db
export SIRIUS_SIMPLE_MAX_ACTIVE=2   # optional; default 1
```

`SIRIUS_SIMPLE_MAX_ACTIVE` sets how many turns may hold an open
reservation in one simple pool at the same time. It defaults to `1`,
which keeps every simple pool single-flight. It accepts a plain decimal
integer from `1` to `32`; any other value, including padded, signed,
hexadecimal or exponent forms, is ignored and the default of `1`
applies. Set it in the gateway's environment; it applies to every
simple pool the process serves. Raising it does not loosen the money
control: each open reservation holds its worst-case estimate against the
pool cap, so a turn is admitted only when settled spend plus every open
estimate, including its own, still fits under the cap.

Simple pools do not use the provider's `maxActive` inventory field,
which only ledger-backed pools honour. A non-default `maxActive`
changes the manifest hash that ledger-backed grants are bound to, so
simple-pool concurrency is set through this environment variable
instead, leaving the manifest, the generation and existing grants
unchanged.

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
still apply. `maxOutput` may be as high as `32768`. A simple client's
`limitNanos` is ignored: the pool cap is the sole money control. The
field remains required for schema compatibility. Changes to a simple
client's aliases, `maxOutput` or agentic settings take effect when the
policy file is reloaded; they do not change the ledger manifest and do
not need a generation bump or re-enrolment.

## Operate

The existing admin entrypoint has a `simple` subcommand. Amounts must
carry an explicit unit: use `usd` for dollars or `nanos` for exact
nanodollars. `$5.25`-style input is also accepted. Bare integers and
unitless decimals are rejected. Mutation results include the normalized
`amountNanos` and `amountUsd` in addition to pool status.

```sh
admin=apps/sirius-api/src/included/admin.ts

bun "$admin" simple set-cap simple-openai 5usd           # set a $5 cap
bun "$admin" simple set-cap simple-openai 5.25usd        # set a $5.25 cap
bun "$admin" simple add simple-openai '$0.50'            # add $0.50
bun "$admin" simple add simple-openai 500000000nanos     # add $0.50 exactly
bun "$admin" simple pause simple-openai
bun "$admin" simple resume simple-openai
bun "$admin" simple status simple-openai
bun "$admin" simple status                               # all simple pools
bun "$admin" simple reservations simple-openai
bun "$admin" simple charge simple-openai <reservation-id>
bun "$admin" simple release simple-openai <reservation-id>
```

Status is JSON containing `capNanos`, `spentNanos`, `heldNanos`,
`remainingNanos`, `openReservations`, `paused`, `updatedAt`, and the
five most recent events. One billion nanos are one dollar. Event history
keeps the newest 1000 rows per pool; repeated admission refusals update
one counted row rather than filling the table.

`simple reservations` lists each open reservation's `id`, `ageMs`,
`estimateNanos` and `estimateUsd`. `charge` and `release` are the
owner's last-resort repair operations for an open reservation. Charge
settles it at its estimate. Release drops the open hold without an
immediate debit, but use it only for a call known not to have been
billed: if that live call later completes, the completion is still
charged and recorded as `late-settle`. Both print the normalized
estimate and refreshed pool status as JSON; release also includes a
`warning` field repeating that caution.

## Failure behavior

Before transport, Sirius writes a persistent reservation intent in the
same database transaction that admits the call. Admission accounts for
settled spend plus every open reservation's estimate and refuses with:

- `429` / `pool_cap_reached` when the worst-case reservation for the
  requested output would exceed the cap;
- `503` / `pool_paused` while paused;
- `409` / `pool_busy` while `SIRIUS_SIMPLE_MAX_ACTIVE` turns (one by
  default) already hold open reservations in the pool. The open
  reservation rows in the database are authoritative even when another
  process shares the database.

The `status` and `capacity` routes report the same limit: a simple pool
is available only while fewer than `SIRIUS_SIMPLE_MAX_ACTIVE`
reservations are open, and capacity reports that value as
`maxConcurrency` with `freeSlots` equal to the unused slots, further
limited by how many worst-case holds the remaining cap can fund.

Only an explicit non-2xx upstream response releases the reservation
without a charge. Once Sirius has handed the request to the transport,
a rejected or reset fetch, client disconnect, or the 90-second upstream
abort cannot prove that the provider did not receive and bill the
request; the reservation is charged at its estimate once as
`charge-estimate` with reason `transport_uncertain`. After a 2xx
`text/event-stream` is accepted, every termination without terminal
usage—client cancellation before the first chunk, an upstream cut, a
stream error, or missing terminal usage—also charges the reserved
estimate once. A response with terminal usage settles at the reported
usage. The response uses the existing `provider_limited` /
`upstream_unconfirmed` mapping for explicit upstream rejections.

If a settlement or estimate-charge write cannot be committed, Sirius
retries it with bounded backoff. If it still cannot be committed, the
reservation is deliberately left open, an error is written to stderr,
and the reservation keeps its slot and its held estimate (at the default
of one slot, the pool stays busy) rather than making the debit
disappear. Every upstream call is hard-bounded to 90 seconds, so an open
reservation older than 150 seconds is dead. Sirius settles that
reservation at its estimate once and records `crash-recovered` when
opening the database, inside admission before returning `pool_busy`, and
when pool status or capacity is read. A fresher open reservation still
occupies its slot and holds its estimate normally.

The simple database is expenditure accounting for the local cap, not a
provider statement or proof of final billing.

## Upgrades and process ownership

Exactly one gateway process should own a simple database in normal
operation. SQLite admission transactions and the 150-second age rule
make accidental overlap safe from a permanent wedge or a double charge,
but sharing is not an operating mode: never intentionally run two
gateway binaries against one simple database.

Before upgrading the gateway, stop new admission (for example with
`simple pause`), wait 150 seconds for any in-flight reservation to pass
the recovery bound, and then replace the binary. Do not run the old and
new binaries together on the same database during the upgrade.
