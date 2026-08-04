# Operations

Use Node 22 or later and pnpm 10.

Run `pnpm db:migrate`, `pnpm scenario:validate`, and `pnpm mock:smoke` for a
credential-free local check. Start the API with `pnpm tsx apps/api/src/index.ts`
and the web client with `pnpm --dir apps/web vite`.

Set `OPENCODE_GO_API_KEY` only to enable OpenCode Go. Set
`MUN_PROVIDER_ENDPOINT` for a non-default provider endpoint. Run
`pnpm tsx apps/cli/src/index.ts provider probe --provider opencode-go` before a provider run.
The adapter redacts authorization values from stored request material.

Back up the SQLite database while the API is stopped or with SQLite backup
tools. Run `mun-harness db check <run-id>` to check foreign keys, quick check, and step
continuity. Resume discards staged provider records and starts from the newest
committed snapshot.

The harness supports only a fixed local corpus. Scenario manifests reject
unsafe paths, duplicate IDs, changed hashes, late knowledge dates, and
non-HTTPS external sources. No run performs web research.
