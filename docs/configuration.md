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
| `MUN_TRACE_RETENTION` | `lean` | `lean` or `full` | changes storage only |

`MUN_TRACE_RETENTION=lean` (default) stores provider wire requests without the
conversation body: every message is already persisted as its own
`provider_messages` row (`normalized_content`), so the duplicated `messages`
array inside `raw_request_json` is dropped and replaced by a `<key>_count`.
Envelope fields (adapter, endpoint, model, params) survive — the trace
inspector keeps resolving model/adapter. `full` captures requests verbatim.
Environment changes affect later runs only.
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

`phase=preparation` is always auto - `pause_after_step` and `remainingStepBudget` are ignored while preparation has working delegates and no provider safety block (`preparation_provider_state=open` or `blocked_provider`). The coordinator (`ensureRunning` + `runLoop`) and `PreparationSurface` both auto-issue `start_auto continuous` on the next round, so closed-tab runs also loop without the UI.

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

### Preparation monitor (LLM judge) defaults

The **Runtime → Monitor** section configures the preparation monitor. `monitor.mode` is `deterministic` by default (built-in task alternator, no model cost). The LLM judge is opt-in — `POST /api/v1/settings/monitor/apply-llm-defaults` (Runtime → Monitor → **Apply LLM judge defaults**) persists the canonical preset:

| Setting | Preset value | Meaning |
| --- | --- | --- |
| `monitor.mode` | `llm` | Use the LLM judge at trigger points; otherwise deterministic alternator |
| `monitor.trigger.every-tokens` | `0` | Off — percent rule alone fires the judge |
| `monitor.trigger.every-percent` | `20` | Fire a judge read after each additional 20% of the delegate token budget |
| `monitor.llm.format` | `brief_nudge` | Append “single short nudge, no preamble” to the system prompt; `freeform` passes the prompt verbatim |
| `monitor.llm.prompt` | `DEFAULT_JUDGE_PROMPT` (packages/application/src/execution/monitor-rules.ts) | System prompt — sees only meta-progress (status, task focus counts, token usage, artifact revisions), never delegate material |
| `model.monitor` | unset (falls back to `model.default` / `provider.model`) | Override per-run via **Create run → Role models → Monitor model** |

Unset trigger keys resolve to the LLM preset when `monitor.mode` is `llm`, so switching the mode to `llm` without saving triggers immediately behaves as `every 20% of budget` — an explicit `0` on both keeps the judge off (deterministic always). The first read fires once 20% is crossed from zero (~9600 tokens on a 48k budget), then again after each additional 20%. In `llm` mode deterministic `Focus:` is suppressed — only the initial preparation instruction (when `currentTask` is null) is deterministic in both modes; subsequent guidance in `llm` mode is `Monitor:` or nothing (on `mm.read.failed`/empty), never `Focus:`. Judge reads are recorded as `lifecycle` segments (`mm.read.tokens`/`percent`) and never count against the delegate's generated-token budget; only the monitor line reaches the delegate. The effective config is `packages/application/src/execution/monitor-defaults.ts#DEFAULT_LLM_MONITOR_SETTINGS` and `resolveMonitorConfig`.



## Roll call and General Speaker's List (GSL)

Every scheduled session instance (including the `conference_reset` opening) follows a mandatory `roll_call → gsl → motion_window` flow. The engine is `paused` at `roll_call:open` until the roll call is closed, then `paused` at `gsl:active` until the GSL threshold is reached, then the floor opens for motions. Per-session state is isolated in dedicated tables (`roll_call_sessions`, `roll_call_responses`, `gsl_queues`, `gsl_entries`, migrations 076/077) and services `RollCallService`/`GslService`; motion failure resumes the same GSL queue (spoken stays `spoken`, next approved position continues).

### Scenario configuration — `procedure.rollCall`

```ts
// packages/scenario/src/index.ts
export interface RollCallAttendanceType {
  id: string;              // e.g. 'present', 'present_and_voting'
  label: string;           // UI badge, e.g. 'Present'
  canAbstain: boolean;     // false => 'present_and_voting' cannot choose abstain
  canVote: boolean;        // false for observer-type attendance
  description?: string;
}
export interface RollCallConfig {
  attendanceTypes: RollCallAttendanceType[];
  defaultsByDelegationType?: Record<string, string>; // delegationTypeId -> attendanceTypeId
}
```

Validation (editor + normalizer): at least one `attendanceType`, unique `id`, every `defaultsByDelegationType` value must reference an existing type. Snake_case YAML (`attendance_types`, `can_abstain`, `can_vote`, `defaults_by_delegation_type`) is accepted and normalized to camelCase.

**Defaults (backwards compatible)** when `procedure.rollCall` is omitted or `null`:

```ts
DEFAULT_ROLL_CALL = {
  attendanceTypes: [
    { id: 'present', label: 'Present', canAbstain: true, canVote: true },
    { id: 'present_and_voting', label: 'Present and Voting', canAbstain: false, canVote: true },
  ],
  defaultsByDelegationType: {},
}
```

Existing scenarios without `rollCall` continue to load; `normalizeRollCallConfig()` injects the default so no migration of YAML is required. Per-delegation defaults are optional and fall back to the first type (`present`).

### Scenario configuration — `procedure.gsl`

```ts
export interface GslConfig {
  mode: 'percent' | 'fixed';
  percent?: number;        // 5–100, used when mode='percent' (default 30 when missing)
  fixed?: number;          // 1–20, used when mode='fixed' (default 5 when missing)
  minSpeakers?: number;    // optional lower bound for computed threshold
  maxSpeakers?: number;    // optional upper bound for computed threshold
  chairCanOverride: boolean; // chair may approve/remove and force positions
  speakerSeconds?: number; // per-speech time budget, default 60
}
```

**Threshold calculation** (`GslService.thresholdFor`):

- `mode=fixed`: `need = fixed` (clamped to `≥1`, then `max(minSpeakers)` and `min(maxSpeakers)` when set).
- `mode=percent`: `need = ceil(percent/100 * approvedCount)` where `approvedCount` is the count of entries with status `approved`+`spoken`. When `approvedCount === 0` the fallback is `ceil(percent/100 * rosterLength)` (prevents `0/0` deadlock). Same `minSpeakers`/`maxSpeakers` clamping applies. Result is always `≥1`.
- `canOpenFloor = spokenCount >= threshold`. Floor opens (transition to `motion_window`) only when reached; otherwise `gsl` stays `active`.

**Defaults (backwards compatible)** when `procedure.gsl` is omitted:

```ts
DEFAULT_GSL = { mode: 'fixed', fixed: 5, chairCanOverride: true, speakerSeconds: 60 }
// when mode is switched to 'percent' without a value, percent defaults to 30
```

`normalizeGslConfig()` injects the default, so old YAML without `gsl` loads unchanged.

### Scenario YAML examples

Extensible attendance types with per-delegation defaults and percent-based GSL:

```yaml
# scenarios/example/scenario.yaml
procedure:
  rollCall:
    attendanceTypes:
      - id: present
        label: Present
        canAbstain: true
        canVote: true
      - id: present_and_voting
        label: Present and Voting
        canAbstain: false
        canVote: true
      - id: observer_present
        label: Observer Present
        canAbstain: true
        canVote: false
        description: Observers are present but may not vote.
    defaultsByDelegationType:
      member-state: present_and_voting
      observer: observer_present
  gsl:
    mode: percent
    percent: 30          # 30% of approved speakers (ceil), floor = roster when no approvals yet
    minSpeakers: 2
    maxSpeakers: 10
    chairCanOverride: true
    speakerSeconds: 60
```

Minimal fixed-mode GSL (most scenarios):

```yaml
procedure:
  gsl:
    mode: fixed
    fixed: 5
    chairCanOverride: true
    speakerSeconds: 60
```

Legacy snake_case is accepted (normalized):

```yaml
procedure:
  roll_call:
    attendance_types:
      - id: present
        label: Present
        can_abstain: true
        can_vote: true
  gsl:
    mode: percent
    percent: 50
    min_speakers: 1
    chair_can_override: true
```

### API routes

All routes require `Authorization: Bearer …` and `resolvePrincipal`; no public view. `securityClass` is enforced by `config: { securityClass }` — `delegate` for participant actions, `operator` (chair) for privileged mutations.

| Method | Path | Auth | Body / Query | Description |
| --- | --- | --- | --- | --- |
| `GET` | `/api/v1/runs/:runId/roll-call` | `delegate` | — | `RollCallSessionView` for the active scheduled session (`activeBranch` → `activeScheduledSession`); `null` if none |
| `POST` | `/api/v1/runs/:runId/roll-call/responses` | `delegate` | `{attendance_type_id: string, delegate_id?: string}`. `delegate_id` is inferred from `X-Represented-Delegate` / bearer principal when impersonating; explicit body fallback | Submits one attendance response per delegate per session (`UNIQUE`). Validates `attendance_type_id` exists |
| `POST` | `/api/v1/runs/:runId/roll-call/close` | `operator` | — (uses active session) | Closes the open roll call; `canClose` requires every roster delegate has responded; otherwise chair override may still close via tool |
| `GET` | `/api/v1/runs/:runId/gsl?sessionInstanceId=…` | `delegate` | optional `sessionInstanceId` query; falls back to active scheduled session | `GslQueueView` (`id`, `status`, `entries[]`, `spokenCount`, `threshold`) |
| `POST` | `/api/v1/runs/:runId/gsl/request` | `delegate` | `{delegate_id?: string}` delegated via header | `request` → `pending` (unique per `queueId`+`delegateId`) |
| `POST` | `/api/v1/runs/:runId/gsl/cancel` | `delegate` | — (resolved delegate) | Sets own `pending` entry to `removed` |
| `POST` | `/api/v1/runs/:runId/gsl/approve` | `operator` | `{delegate_id: string, position?: integer ≥1}`. Auto-appends `max(approved.position)+1` when `position` omitted | `pending` → `approved` with ordered `position` |
| `POST` | `/api/v1/runs/:runId/gsl/remove` | `operator` | `{delegate_id: string}` | `→ removed` (approved/pending) |
| `POST` | `/api/v1/runs/:runId/gsl/recognize` | `operator` | `{delegate_id: string}` | Acknowledges current speaker (sets recognition; persisted as plain `ok` marker, speaker speaks via `speech`) |
| `POST` | `/api/v1/runs/:runId/gsl/speech` | `delegate` | `{text: string}` (speech body) | Approved delegate delivers GSL speech; entry `approved → spoken` (`spoken_step_id` set). Increments `spokenCount`; `canOpenFloor` is re-evaluated |
| `POST` | `/api/v1/runs/:runId/gsl/close` | `operator` | — | Sets queue `status='closed'` at session end |

Views:

```ts
type RollCallSessionView = { id:string; runId:string; scheduledSessionInstanceId:string|null; status:'open'|'closed'; responses:{delegateId:string; attendanceTypeId:string; createdAt:string}[]; createdAt:string; closedAt:string|null };
type GslQueueView = { id:string; runId:string; scheduledSessionInstanceId:string; status:'open'|'active'|'closed'; entries:{id:string; delegateId:string; country:string; status:'pending'|'approved'|'spoken'|'removed'; position:number|null; createdAt:string}[]; spokenCount:number; threshold:number };
```

### Tool permissions

Delegate agent tools are filtered by `InvocationReason` and by delegation rights (`packages/domain/src/scenario-policy.ts:TOOL_RIGHTS` + `toolPolicy`). The 8 roll-call/GSL tools are:

| Tool | Required right | Who | Phases |
| --- | --- | --- | --- |
| `submit_roll_call` `{attendance_type_id}` | `procedural_vote` | any delegate (`speak` not required; `cast_vote` equivalent) | only during `roll_call:open` (`toolsFor('roll_call')`) |
| `request_gsl` `{}` | `speak` | any delegate | `gsl:active` |
| `cancel_gsl_request` `{}` | `speak` | requester only | `gsl:active` |
| `give_gsl_speech` `{text, references?}` | `speak` | recognized approved delegate | `gsl:active` after `recognize_gsl_speaker` |
| `approve_gsl` `{delegate_id, position?}` | `chair` | chair/LLM chair | `gsl:active` |
| `remove_gsl` `{delegate_id}` | `chair` | chair | `gsl:active` |
| `recognize_gsl_speaker` `{delegate_id}` | `chair` | chair | `gsl:active` |
| `close_roll_call` `{}` | `chair` | chair | `roll_call:open` |
| `close_gsl` `{}` | `chair` | chair | `gsl:active` (session end) |

Additional enforcement:

- `cast_vote` with `choice='abstain'` checks `roll_call_responses.attendance_type_id → attendanceTypes[].canAbstain`; rejects with `abstain_not_allowed` when `canAbstain===false` (e.g. `present_and_voting`).
- LLM delegates receive `ROLL_CALL_CONTEXT` (available types + defaults) and `GSL_CONTEXT` (queue, spoken/threshold) in the provider prompt; unavailable tools are omitted from `toolsFor`.
- Extension tool catalog overlays (`ToolCatalogView`) do not grant roll-call/GSL rights; they are gated purely by core `TOOL_RIGHTS`.

### UI behavior

**Scenario Editor** (`apps/web/src/components/ScenarioEditor.tsx` → Procedure tab):

- *Roll Call* block (`aria-label="Roll Call"`): editable table of attendance types — `id`, `label`, `canAbstain` toggle, `canVote` toggle, add/remove (≥1 required). Per-delegation-type default dropdown (one select per `delegationTypes[]`, options = `attendanceTypes[].label`, value stored in `defaultsByDelegationType`). Validation guards duplicate `id`, empty `id/label`, and orphan defaults; normalization fills missing `rollCall` with `DEFAULT_ROLL_CALL` on load.
- *General Speaker's List* block (`aria-label="GSL"`): radio `Percent | Fixed`, number inputs `GSL percent (5-100)` or `GSL fixed count (1-20)`, optional `Min speakers`, `Max speakers`, `Speaker seconds`, and `Chair can override threshold` switch. Percent default shown as `30` when mode is `percent` without a stored value.
- Persisted verbatim into the scenario snapshot; `ProcedureConfiguration` shows the resolved per-run configuration in the Precision Workspace and export trace. No extra scenario migration needed — old YAML loads with defaults.

**Committee workspace** (`apps/web/src/components/workspace/*`):

- `useRollCall(runId)` and `useGsl(runId)` poll the overviews (react-query, 2 s intervals via `workspaceKeys.rollCall/gsl`).
- When `proceduralPhase === 'roll_call'` or an open roll-call exists for the active `scheduledSessionInstance`, `RollCallStrip` renders above `SessionBar` (`data-testid="roll-call-strip"`): delegate avatar grid with badges `P` (`present`), `P&V` (`present_and_voting`), or clipped id, progress `responded/roster` and `pending` count, `Close roll call` button (operator only, disabled until all responded; title explains). Loading skeleton when fetching.
- When `proceduralPhase === 'gsl'` and the queue is `active`, `GSLQueuePanel` (`data-testid="gsl-panel"`) renders in the left column: ordered list (`pending → approved by position → spoken` sorted by `position` then `createdAt`) showing `position / —`, `country`, `status` badge. Top bar shows `spokenCount/threshold speakers` and `<progress>` element. Empty state says “No speakers in the queue. Delegates may request the floor.”
  - Delegate view: `Request GSL` / `Cancel` / `Speak` (when recognized) buttons.
  - Chair view: `Approve` (computes `nextPos = count(approved|spoken)+1` if no position given), `Remove`, `Recognize` buttons. Buttons disable while mutations are pending; queries are invalidated on success.
- `SessionBar` surfaces the current stage (`Roll call`, `GSL: 2/5`) via `selectCurrentSessionStage`.
- `ProceedingsStream` renders moments for `roll_call.response`, `roll_call.closed`, `gsl.requested`, `gsl.approved`, `gsl.speech_delivered` via `eventLabel`.
- `GslService.canOpenFloor` drives the `roll_call → gsl → motion_window` transition; on `motion_ballot failed` / `no_speakers` / `time_expired` / `motion_rejected` the engine keeps the same queue `active` so the next approved speaker (e.g. position 3 after two `spoken`) resumes without clearing spoken history.

Backwards-compat callout: scenarios stored before roll-call/GSL was introduced need no edit — missing blocks fall back to the defaults above. YAML written by the old builder (no `rollCall`/`gsl` keys) is still valid. Existing runs without `roll_call_sessions`/`gsl_queues` rows continue; `SimulationEngine.advance()` ensures sessions/queues lazily on first encounter, so pre-existing paused runs advance through `roll_call → gsl` on next step rather than erroring.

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
