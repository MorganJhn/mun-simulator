# Configuration

`POST /api/v1/runs` accepts optional `provider` and `limits` objects. The
application validates these values, resolves defaults, and stores the complete
result in `runs.config_json`. A later environment change never alters a run.

| Setting | Default | Range or rule | Comparability |
| --- | --- | --- | --- |
| `MUN_DB_PATH` | `./var/mun-harness.sqlite` | local SQLite path | changes storage only |
| `MUN_SCENARIO_ROOT` | `./scenarios` | local scenario root | changes scenario set |
| `MUN_EXPORT_ROOT` | `./var/exports` | local export root | changes storage only |
| `MUN_HOST` | `127.0.0.1` | loopback only by default | deployment only |
| `MUN_PORT` | `4310` | valid local port | deployment only |
| `MUN_LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, or `silent` | observability only |
| `MUN_PROVIDER_ENDPOINT` | `https://opencode.ai/zen/go/v1` | HTTPS, or HTTP only on localhost | changes provider boundary |
| `OPENCODE_GO_API_KEY` | unset | required only for provider runs and probes | server-held credential; may be supplied instead from the Settings page (stored restart-safe in the local database) |
| `EXA_API_KEY` | unset | required only for the `web_search` tool when using the Exa provider | server-held; read from the process environment at call time (environment wins); may be supplied instead from the Settings page → Web search (stored restart-safe in the local database); never logged, echoed, or exported |
| `TAVILY_API_KEY` | unset | required only for the `web_search` tool when using the Tavily provider | server-held; read from the process environment at call time (environment wins); may be supplied instead from the Settings page → Web search; never logged, echoed, or exported |
| `BRAVE_API_KEY` | unset | required only for the `web_search` tool when using the Brave provider | server-held; read from the process environment at call time (environment wins); may be supplied instead from the Settings page → Web search; never logged, echoed, or exported |
| `SERPER_API_KEY` | unset | required only for the `web_search` tool when using the Serper provider | server-held; read from the process environment at call time (environment wins); may be supplied instead from the Settings page → Web search; never logged, echoed, or exported |
| `FIRECRAWL_API_KEY` | unset | required only for the `web_search` tool when using the Firecrawl provider | server-held; read from the process environment at call time (environment wins); may be supplied instead from the Settings page → Web search; never logged, echoed, or exported |
| `SEARXNG_BASE_URL` | unset | required only for the `web_search` tool with a self-hosted SearXNG instance | server-held; optional `SEARXNG_API_KEY` adds bearer auth |

Settings are a first-class extension feature: every item the Settings page
renders is a registered `SettingManifest` (extension registry). Values are
stored server-side in the generic `settings_store` (migration 053; migration
059 consolidated the legacy `provider_credentials`/`web_search_credentials`
tables into it and dropped them) and written through the generic routes
`PUT/DELETE /api/v1/settings/values/:settingId` — there are no dedicated
credential routes or service-specific settings code.
Secret values are never echoed to the browser or exports — the settings view
reports presence/source/updated-at only. Environment variables always win
over stored values. Adding a new config is a single manifest registration. |
| `MUN_PROVIDER_CONCURRENCY` | `5` | integer from 1 through 50 | changes timing only |
| provider endpoint | OpenCode Go endpoint | HTTPS, or HTTP only on localhost | changes provider boundary |
| provider model | `deepseek-v4-flash` | 1–256 characters | changes model behavior |
| reasoning effort | `high` | 1–64 characters; provider probe must support it | changes model behavior |
| provider response timeout | 120 seconds | 1–600 seconds | changes provider behavior |
| complete opportunity timeout | 480 seconds | 1–3,600 seconds | changes provider behavior |
| provider concurrency | 5 | 1–50 | changes timing only |
| preparation continuations | 16 | 0–64 | changes experiment |
| source reads | 12 | 0–64 | changes experiment |
| research bank | 16,000 code points | 1–64,000 | changes experiment |
| conference notebook | 8,000 code points | 1–32,000 | changes experiment |
| conference continuations | 8 | 1–32 | changes experiment |
| speech rate | 130 words/minute | 1–400 words/minute | changes experiment |
| roster size | scenario roster | at least 3 delegates | changes experiment |
| seed | scenario default seed | 1–128 characters when supplied | changes experiment |
| recall ceiling | 300,000 tokens | fixed v0 ceiling; warnings at 70/80/90% | changes experiment |
| execution mode | `manual` / `boundary` / `continuous` | control intent (`run_control.execution_mode`) | changes run pacing |

Each run stores its resolved configuration in `runs.config_json`. Environment
changes affect later runs only. The Precision Workspace and export trace show
the resolved per-run configuration.

Run pacing is not a configuration value: control actions
(`play_next`, `pause_after_step`, `start_auto`, `stop_now`, `resume`) set
`run_control.desired_state`/`execution_mode` and are applied by the
coordinator at the next boundary. `resume` recovers and pauses; it never
silently continues a run.

## Settings page

The web application includes a **Settings** page. It shows the API host,
provider endpoint, credential readiness, and — when no environment key is
present — lets the operator save the provider API key server-side. The key is
persisted in the local SQLite database (`provider_credentials`), never in the
browser; API responses only ever report its presence, source, and updated-at.

The environment credential (`OPENCODE_GO_API_KEY`) takes precedence over the
settings-stored credential. Both resolve through the same origin allowlist
(SEC-01): the credential is only ever sent to approved provider origins.

The page lets an operator save provider defaults and simulation limits in the
browser. These defaults apply to new runs only. The page can also run a provider
probe with the selected endpoint, model, and reasoning effort.

Set environment credentials and API host values before starting the API; restart
the API after a change to its environment variables. A key saved from the
Settings page needs no restart.


## Architectural invariants (structural remediation)

- **Durable delegate cancellation**: per-delegate execution control lives in
  `delegate_execution_control` (migration 058), not in a process-local
  registry. The engine captures the control revision at opportunity start;
  a durable pause skips the delegate before its opportunity, and a pause
  watcher aborts the in-flight call only on a NEWER revision — a stale
  pause can never cancel a later opportunity after Continue. Cross-process
  workers observe the same table.
- **Failure settlement**: preparation failures are classified by a typed
  policy (`preparationFailureDisposition` + `preparationParkDecision` +
  `preparationCircuitDecision`). Auth/capability rejections park a delegate
  immediately; transient provider failures increment a consecutive count
  and park only at 3; deterministic 4xx rejections park (retrying cannot
  fix a refused request); non-provider failures propagate loudly. The
  round-local circuit opens on any configuration failure, on ≥3 failures
  across ≥2 delegates, or on a majority of still-pending delegates, and a
  clean round re-arms it. HTTP statuses come from structured
  `ProviderHttpError` metadata — never from regex against `Error.message`.
- **Provider retry policy**: one `retryLoop` handles complete and streaming
  calls; the effective attempt budget is computed before the loop
  (transient-400 class = base + 2; provider_configuration/deterministic
  4xx throw on attempt 1); one Retry-After-clamped backoff; deadline and
  cancellation aware.
- **Staged tool-batch transaction**: a provider batch's messages, tool
  calls, document operations, memory writes, and source accesses are
  staged against the owning attempt and become committed/abandoned as one
  transaction with the step. `StagedExecutionState` is the single view of
  pending mutations.
- **Branch-scoped conversation lineage**: `agent_sessions` and
  `committee_sessions` are branch-owned (migrations 056/057). Rollback
  marks old-branch sessions `archived`/`abandoned` — it never deletes them
  and never rewrites them as normally completed. Active prompt
  materialization uses only the active branch.
- **ID allocation**: document and session ids come from durable
  run-scoped sequences (`run_identity_sequences`, migration 055) reserved
  inside the committing transaction — never from mutable counters or
  committed-row counts. Gaps from unused reservations are harmless.
- **No hidden scenario default**: `scenarioId` is mandatory at the
  application boundary; a missing or deleted scenario is a clear 400/404.
- **Truthful statuses**: rollback invalidated artifacts are `abandoned` or
  `withdrawn` — persistent history never lies (`closed`/`complete`) merely
  to satisfy an index.
- **Control verbs**: `recover` = recovery (never starts execution);
  `start_auto`/`play_next` = execution. There is no `resume` control
  action.
