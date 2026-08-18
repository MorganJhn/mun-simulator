# MUN Agent Simulation Harness

Run deterministic mock mode without provider credentials:

```sh
pnpm install
pnpm scenario:validate
pnpm mock:smoke
pnpm dev:api
```

The API binds to `127.0.0.1:4310`. Start the web workspace with `pnpm dev:web`.

Use `OPENCODE_GO_API_KEY` only for the OpenCode Go adapter. Set
`MUN_PROVIDER_ENDPOINT` to an HTTPS endpoint, or to an HTTP localhost endpoint.
Run a provider probe before a provider run. Each run stores its resolved seed,
provider settings, and limits. The observer and export summary show these values.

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

Use the web **Settings** page to view API-key readiness, test the provider, and
save provider and simulation defaults for new runs. The provider API key may
be supplied either to the API server environment (`OPENCODE_GO_API_KEY`) or
server-side from the Settings page (stored in the local SQLite database,
restart-safe). It never enters the browser beyond the operator's input field
and is never echoed back.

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
