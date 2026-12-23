# AGENTS.md — sirius-gateway

Agent instructions for any AI coding tool (Claude Code, Cursor,
Codex, Copilot, Gemini, Jules) working in this repo. See
`README.md` for the user-facing overview.

## What this repo is

Unified OpenAI-compatible AI gateway. One endpoint fronting many
providers (OpenAI, Anthropic, Together, Groq, Mistral, a local
llama.cpp server via llamactl, and a file-backed stub for tests).
Routing + policy + observability + usage metering on top of the
`AiProvider` contract from `@nova/contracts`.

## Tech stack

- **Runtime**: Bun 1.3+.
- **Framework**: NestJS 11 + Fastify 5.
- **Language**: TypeScript 5.7+, strict, `"type": "module"`.
- **Validation**: Zod 4.3+ (`@nova/contracts`) + `class-validator`
  for DTOs at controller boundaries.
- **Logging**: pino + pino-http + pino-pretty (dev).
- **Nova**: `@nova/contracts` + `@nova/mcp-shared` via pinned npm aliases to `@novaproto/*`.

## Layout

```
apps/
├── sirius-api/                NestJS HTTP gateway on Fastify
│   └── src/
│       ├── controllers/       chat, embeddings, responses, models,
│       │                       health
│       ├── gateway.service.ts
│       ├── exception.filter.ts
│       ├── app.module.ts
│       └── main.ts
└── sirius-mcp/                stdio MCP server (@sirius/mcp)

libs/
├── sirius-core/               ProviderRegistry + shared types +
│                               UnifiedAi* interfaces
├── sirius-auth/               bearer auth module
├── sirius-compat-openai/      OpenAI wire-format parse + format
├── sirius-model-registry/     /v1/models aggregation
├── sirius-observability/      interceptor, latency tracker,
│                               streaming observer, usage recorder
├── sirius-policy/             retry / circuit-breaker / rate-limit
├── sirius-routing/            strategy-based selection
├── provider-*/                per-provider adapters implementing
                                AiProvider from @nova/contracts
```

## Commands

```bash
bun install
bun run dev            # watch mode on :3000
bun run start          # one-shot
bun run build          # bundle
bun run test           # bun:test across workspace
bun run typecheck      # tsc --noEmit project-wide
bun run lint
bun run format

bun apps/sirius-mcp/bin/sirius-mcp.ts    # MCP server
```

## Code style

- **TypeScript strict**; no `any` in new code; no `@ts-ignore`
  unless paired with a `// @ts-expect-error` justification in a
  test.
- **No comments explaining WHAT.** Reserve comments for WHY.
- **Module headers** are fine — one short paragraph over a file
  earns its keep when the module touches multiple concerns.
- **No backwards-compat shims** when deleting things. Delete and
  update consumers.
- **Fail loud at boundaries**, silent in the hot path. Controllers
  return structured error envelopes with an `X-Request-Id`; the
  policy layer logs + retries; usage recording swallows errors (never
  blocks a response on telemetry).

## NestJS conventions

- **Providers registered via `@Module({ providers, exports })`**.
  Exports are explicit — if a service is used across modules, it's
  listed in `exports` or it doesn't cross.
- **`@Injectable()`** on every service, obviously.
- **Interface-typed constructor params need `@Optional() @Inject(TOKEN)`.**
  NestJS DI resolves via class metadata; an interface (`UsageRecorderDeps`)
  has no runtime representation. Example in
  `libs/sirius-observability/src/usage-recorder.service.ts` —
  `USAGE_RECORDER_DEPS` symbol token + `@Optional()` keeps tests
  constructible without wiring DI.
- **Controllers are thin.** Parse → service call → format → send.
  Record usage alongside the send on the non-streaming success path.
- **Streaming controllers** (`stream: true`) bypass the observer
  interceptor (they write directly to `res.raw`). Usage for
  streaming is deferred to N.3.3 — upstream must be configured with
  `stream_options: { include_usage: true }` before we can capture
  totals.
- **Exception filter** lives at `apps/sirius-api/src/exception.filter.ts`;
  every error surfaces with a `code` + `message` + `X-Request-Id`.

## Provider adapters

Every provider lives in `libs/provider-<name>/` and implements
`AiProvider` from `@nova/contracts`. Adding a provider:

1. `bun init` a new workspace package under `libs/provider-<name>/`.
2. Re-export `createOpenAICompatProvider(...)` from `@nova/contracts`
   if the upstream speaks OpenAI-compat — zero adapter code. See
   `libs/provider-openai/src/openai.adapter.ts` for the pattern.
3. If the upstream speaks a different dialect (Anthropic-native),
   implement `AiProvider` directly — chat, streamResponse, embeddings,
   health, listModels. Follow
   `libs/provider-anthropic/src/anthropic.adapter.ts`.
4. Register in `apps/sirius-api/src/app.module.ts` via
   `ProviderRegistry`.
5. Add adapter tests: build a real `UnifiedAiRequest`, stub the
   HTTP layer, assert request + response shape end-to-end.

## Usage metering (N.3.2)

- Every non-streaming chat / embedding / responses path calls
  `this.usageRecorder.record({ provider, model, kind,
  promptTokens, completionTokens, totalTokens, latencyMs,
  requestId, route? })`.
- The record ultimately lands via `@nova/mcp-shared`'s
  `appendUsageBackground` under
  `~/.llamactl/usage/<provider>-<YYYY-MM-DD>.jsonl` (override:
  `LLAMACTL_USAGE_DIR`).
- **Never** add prompt content to the record. Tokens + timestamps +
  provider/model/route/requestId only.
- Pricing join (dollar amounts) is llamactl's N.3.4 — leave
  `estimated_cost_usd` blank here.

## Reload endpoint contract (cross-repo)

`POST /providers/reload` (see `apps/sirius-api/src/controllers/health.controller.ts`)
is the canonical hot-reload path for `sirius-providers.yaml`. Both
operators-via-CLI and the llamactl sirius gateway workload handler
(`packages/remote/src/workload/gateway-handlers/sirius.ts` on the
llamactl side) call this endpoint.

```
POST /providers/reload
Authorization: Bearer <token>
Content-Type:  application/json
Body:          {"source":"llamactl-workload","name":"<workload-name>"}

200 → {ok:true, path, added:[...], removed:[...], kept:[...], skipped:[...]}
```

`FromFileReloadService.reload()` re-scans the YAML, reconciles the
ProviderRegistry (add new, unregister deleted, keep unchanged), and
returns the diff. The llamactl handler parses this body to decide
whether to mark the manifest Running/Failed. Keep the response shape
stable; breaking it without a coordinated bump on the llamactl side
silently drops workload-status fidelity.

## sirius-mcp tool inventory (M.2, M.4)

`apps/sirius-mcp` exposes 6 MCP tools via `McpServer.registerTool`.
All tools share a single bearer auth envelope and emit one audit
entry per invocation via `@nova/mcp-shared`'s `appendAudit`
(written under `~/.llamactl/mcp/audit/sirius.jsonl` by default).

Read-only tools:

- `sirius.providers.list` — lists registered providers + reload
  source.
- `sirius.models.list` — aggregated `/v1/models` catalog across
  providers.
- `sirius.health.all` — rolled-up health per provider adapter.

Mutation tools (dry-run previews + wet-run paths):

- `sirius.providers.deregister` — deregisters a named provider.
  Dry-run returns the preview; wet-run performs the mutation.

Chat + embeddings tools (M.4 passthrough):

- `sirius.chat` — POST `/v1/chat/completions` through sirius. Input
  is validated with `@nova/contracts`' `ChatMessageSchema`; if the
  caller passes `stream: true` it is coerced to `false` in the
  forwarded body (MCP tools are one-shot in the pinned SDK). The full
  OpenAI-compatible response is returned in the tool envelope.
- `sirius.embed` — POST `/v1/embeddings` through sirius using the
  `UnifiedEmbeddingRequestSchema` shape from `@nova/contracts`.

Nova-side pickup: nova-mcp's facade proxy (M.4) snapshots sirius-mcp
at boot and re-exposes every tool under its original namespace, so
`sirius.chat` and `sirius.embed` appear on the facade with no
nova-side code change.

SDK defaults the server relies on (details in `README.md` under
"MCP SDK defaults"):

- `StdioServerTransport` closes on one incoming line over 10 MiB
  (since SDK 1.30). Keep that default. `src/transport-failure.ts`
  turns the close into one stderr line naming the cause (never request
  content) and exit status 1. It sets `process.exitCode` rather than
  calling `process.exit`: the close only aborts the requests' signals,
  which the handlers ignore, so an in-flight call still finishes and
  writes its audit entry; a five-minute unref'd timer bounds a hung
  one. `test/stdio-transport.test.ts` spawns the bin to pin both.
- HTTP client transports follow same-origin redirects only (since
  SDK 1.32); `redirectPolicy: 'follow'` restores the old behaviour.
  Nothing in this repo uses an MCP HTTP client today.
- A `tools/call` without `arguments` is validated as `{}` (since SDK
  1.32), so the three tools without required fields run; a rejected
  call lists each failing field as `<message> at <path>` (since SDK
  1.30) and never reaches the handler, sirius-api or the audit log.
  `test/tool-input.test.ts` pins both.
- `maxToolInputElements` (since SDK 1.32) stays unset, matching the
  SDK default.

## Dependency overrides

The root `package.json` `overrides` move two transitive dependencies
of `@modelcontextprotocol/sdk` to patched releases, to clear published
advisories:

- `hono` `^4.13.26` — 4.12.14 carried 32 advisories; 4.13.26 is the
  first release that fixes all of them.
- `@hono/node-server` `^2.1.6` — 1.19.14 carried 3, including
  GHSA-frvp-7c67-39w9; GHSA-rmxm-3fg6-px4f has no patched 1.19.x
  release, so this moves to the 2.x line the SDK also accepts
  (`^1.19.9 || ^2.0.5`).

An override replaces the version for every dependent, whatever range
that dependent declares, so a stale one can quietly hold a newer SDK on
a version it no longer supports. Whenever `apps/sirius-mcp` bumps
`@modelcontextprotocol/sdk`, compare its declared `hono` and
`@hono/node-server` ranges with these overrides: change or remove an
override the new range no longer admits, remove one the lockfile no
longer needs to reach a patched release, then refresh `bun.lock` and
compare `bun audit` before and after.

## Testing

- `bun:test`. Controller tests use manual mocks
  (`mockGateway = { createResponse: mock() }`) — no `@nestjs/testing`
  `TestingModule` required for the thin controller surface.
- **Controller test fixtures must include realistic shapes.** A
  `UnifiedAiResponse` needs `usage`, `latencyMs`, and `_gatewayMeta`
  — the usage recorder reads those. Use:
  ```ts
  const gatewayRes = {
    id: 'res-1',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    latencyMs: 100,
    _gatewayMeta: { provider: 'x', model: 'y', strategy: 'round-robin' },
  };
  ```
- **E2E tests** under `apps/sirius-api/src/__tests__/e2e.test.ts`
  boot a real `NestFactory.create` + Fastify. Require
  `SIRIUS_API_KEYS` env var.
- Provider adapter tests stub `fetch` — don't hit real upstreams.

## Cross-repo discipline

This repo depends on Nova. After any Nova schema change:

```bash
bun install      # refresh lockfile after updating pinned Nova versions
bun test         # sirius must stay green
```

Before shipping a sirius change that touches the `UsageRecord` shape
or the `AiProvider` interface, lift the schema into `@nova/contracts`
first, then bump every consumer's lockfile.

Keep sirius, llamactl, embersynth, and nova all green. Current
baseline: sirius ≥ 250 tests.

## What to avoid

- Importing framework deps (Nest, Fastify) into `libs/provider-*`.
  Adapters should stay runtime-agnostic so they work in an MCP
  server or a CLI.
- Writing Anthropic-specific fields into `UsageRecord`. The record
  shape comes from `@nova/contracts`; if you need a field sirius
  can't already emit, add it to Nova first.
- Direct Prisma / DB access from a controller. Sirius has no DB
  yet; if one appears, it goes through a repository layer.
- Hardcoded API keys in tests. Use `process.env` with an explicit
  `beforeEach` setup.
- Portuguese / non-English identifiers. English throughout.

## Key references

- `README.md` — overview + quick start.
- `docs/nova-migration.md` — how the pre-Nova schemas mapped to
  `@nova/contracts`.
- `../nova/AGENTS.md` — Nova SDK rules (schema discipline).
