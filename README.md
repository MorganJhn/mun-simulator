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
The application redacts credentials from provider records and exports.

Use the web **Settings** page to view API-key readiness, test the provider, and
save provider and simulation defaults for new runs. The API key stays in the
API server environment and never enters the browser.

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
