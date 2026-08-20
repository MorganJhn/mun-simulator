# MUN Agent Simulation Harness

Run deterministic mock mode without provider credentials:

```sh
pnpm install
pnpm scenario:validate
pnpm mock:smoke
pnpm dev:api
```

The API binds to `127.0.0.1:4310`. Start the web workspace with `pnpm dev:web`.

Provider runtime is Pi-native (`@earendil-works/pi-ai` 0.84.2). Every built-in provider invocation runs through Pi; the simulator owns the agent/tool loop, not the model transport.

**Provider selection:** `GET /api/v1/providers` lists installed providers (curated Pi builtins + `custom-openai`). The default provider/model/reasoning level for new runs is stored server-side via Settings (`provider.default.id` / `provider.default.model` / `provider.default.reasoning-level`) and set from the web Settings page. Each run snapshots `provider` + `provider.customProvider { baseUrl, protocol }` at creation; later settings changes do not affect existing runs.

**Credentials — env wins, server-held, never echoed:** set provider keys in the API server environment (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`, `OPENCODE_GO_API_KEY`, etc. — see `providerEnvironmentKey` for the exact env name per provider, or `OPENCODE_GO_API_KEY` for `opencode-go*`). Or `PUT /api/v1/providers/:providerId/credential` from Settings to store a restart-safe key in SQLite; the server never echoes it back, exports and audit logs are redacted via `redactProviderAudit`, and snapshots store no secrets. If both are present, the environment value is used (credentials are redacted in all payloads).

**Custom OpenAI-compatible provider:** `PUT /api/v1/providers/custom-openai` with `{ baseUrl, modelId, protocol: 'auto'|'openai-responses'|'openai-completions' }`. Security: HTTPS everywhere; HTTP is allowed only for `localhost`, `127.0.0.1`, or `::1` (loopback). Redirects are locked with `redirect: 'error'` — an inference request never leaves its configured origin (`originLockedFetch` / `originLockedApi`, `provider_origin_forbidden`). `baseUrl` may not contain query/fragment; the provider's `GET {baseUrl}/models` is not probed until you explicitly call `POST /api/v1/providers/custom-openai/probes` or the explicit model-reasoning probe.

**Probes are explicit and may be billable:** only `POST /api/v1/providers/:providerId/probes` (or `POST /api/v1/providers/custom-openai/probes`, or the legacy `POST /api/v1/provider-probe` compatibility route) touches the provider network for inference. Listing providers (`GET /api/v1/providers`), listing models (`GET /api/v1/providers/:providerId/models`), refreshing catalogs (`POST /.../models/refresh`), and fetching reasoning levels (`GET /.../reasoning-levels`) never run inference; refresh failures keep the last-known catalog and report a stale state. The Settings UI warns before running an explicit probe because it may incur provider charges. Probes run with a deterministic mock profile when in mock mode.

**Aliases:** `opencode-go-v1` resolves to the canonical `opencode-go` builtin, and `generic-openai` resolves to `custom-openai` — existing runs and configs remain readable. No separate `opencode` or `generic-openai` catalog entries are exposed.

**Boundary:** Pi supplies provider I/O (auth, catalog, request construction, reasoning mapping, streaming, tool-call transport, and retries). The harness retains the opportunity loop, deadlines/scheduling, persistence, recovery, visibility, and audit semantics. See `docs/customization/providers.md` for the `registerPiModelProvider` contract and `packages/providers/src/pi/` for the bridge.

The bundled `web_search` delegate tool supports multiple live-web providers
(Exa, Tavily, Brave, Serper, Firecrawl, or a self-hosted SearXNG). Set the
corresponding provider key in the API server environment (`EXA_API_KEY`,
`TAVILY_API_KEY`, `BRAVE_API_KEY`, `SERPER_API_KEY`, `FIRECRAWL_API_KEY`, or
`SEARXNG_BASE_URL`), or store it from the Settings page → Web search (a
restart-safe server-held credential, environment still wins when both are
set). Then enable the tool per scenario via `tool_policy.enabled_tool_ids`
and configure it under `tool_policy.configurations.web.search-provider`.
Search credentials are read at call time and are never logged, echoed, or
exported.

## Customization

The harness supports declarative scenario composition and trusted server-installed extensions. Start with [the customization guide](docs/customization/README.md) for delegation types, conference procedure components, tools, external tool providers, and model-provider adapters.
The application redacts credentials from provider records and exports.

Use the web **Settings** page to view per-provider API-key readiness (`GET /api/v1/providers`), explicitly probe a provider (may be billable), and save provider and simulation defaults for new runs. Any provider key may be supplied either in the API server environment (e.g. `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENCODE_GO_API_KEY` — per `providerEnvironmentKey`) or server-side from Settings via `PUT /api/v1/providers/:providerId/credential` (stored in SQLite, restart-safe, env wins). It never enters the browser beyond the operator's input field and is never echoed back — the API only reports `{ configured, source, updatedAt }`.

The SQLite database is authoritative. The stream projection is the
public committee stream; operator observability (activity lifecycle,
invocations, tool calls, traces) is served by the typed activity/trace API
(§STREAM-01) — the operator console composes both and never reconstructs
provenance by id-parsing.

The API server is operator-first: no Public View UI, no view switching, no
user-selectable spectator mode, and the browser app fails closed at
bootstrap when operator authentication is not configured. There is no
anonymous `public_record` route class and no spectator principal: `GET
/health` is the only route that accepts anonymous callers, and every other
surface requires an operator or an authenticated delegate. Committee-public
EVENT visibility (the run's public transcript/projection used for exports,
context assembly, and the official record) lives at the domain/projection
layer and is served through authenticated operator/delegate surfaces — it is
not exposed as an anonymous web route.

## Verification gate

Run the full gate before merging audit-remediation work:

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm test:integration
pnpm build
pnpm scenario:validate
pnpm stream:verify
pnpm substream:verify
pnpm documents:verify
pnpm mock:smoke
pnpm test:e2e:prod
node scripts/bundle-budget.mjs
```

The audit remediation report lives at `docs/remediation-2026-08-report.md`;
the corrective pass is documented in `docs/architecture.md` (stream
division), `docs/operations.md` (delegate control), and the commit messages
of the remediation series.

The SQLite database is authoritative. Runs execute through a durable runtime
event spine; committed steps, step attempts, activities, and their persisted
trace trees are stored per run. Export files are deterministic audit views
(`schema_version: 2`) of the committed records. Run `pnpm db:migrate` before
using a persistent database. The `integrity` CLI command validates SQLite
checks and committed step continuity, and `pnpm stream:verify` verifies the
latest run's stream projection in a temporary copy.

Run control uses short-lived control intents and fenced worker leases.
Recovery preserves failed and cancelled attempts as inspectable but
non-authoritative records — it never deletes them.

The first build ends after one moderated caucus. It does not model drafting,
amendments, substantive votes, or remote access.

The CLI uses the same application layer as the API:

```sh
pnpm tsx apps/cli/src/index.ts scenario list
pnpm tsx apps/cli/src/index.ts run create --scenario paros-2024 --mode mock --profile happy_path --seed local-seed
pnpm tsx apps/cli/src/index.ts run step <run-id>
pnpm tsx apps/cli/src/index.ts run auto <run-id>
pnpm tsx apps/cli/src/index.ts run boundary <run-id>
pnpm tsx apps/cli/src/index.ts run pause <run-id>
pnpm tsx apps/cli/src/index.ts run stop <run-id>
pnpm tsx apps/cli/src/index.ts run resume <run-id>
pnpm tsx apps/cli/src/index.ts run export <run-id>
pnpm tsx apps/cli/src/index.ts run export <run-id>
pnpm tsx apps/cli/src/index.ts db integrity <run-id>
pnpm tsx apps/cli/src/index.ts verify
```

Read [architecture](docs/architecture.md), [operations](docs/operations.md),
[configuration](docs/configuration.md), and [exports](docs/exports.md) for the
runtime boundaries, provider setup, scenario rules, context limits, and audit
format.
