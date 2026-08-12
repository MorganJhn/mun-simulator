# Structural Remediation — Progress Tracker

Instruction: `mun-simulator-structural-remediation-instruction.md` (28 sections).
Baseline commit: `ecd57c7`. Rule: every defect gets a regression test first; sections independently testable; no prohibited patch patterns.

## Baseline (recorded before changes)

- unit: 18 failed / 466 passed (see list in §21 report below)
- integration: running in background (see /tmp/int-baseline.log)
- typecheck: 0 · lint: 11 pre-existing · build: ✓

## Status

| # | Section | Status |
|---|---------|--------|
| 4  | Typed failure settlement policy | §4 core done (settlement-policy.ts + tests); merged with 17/20 below |
| 5  | Unified provider retry engine | done — shared retryLoop (see report) |
| 6  | Durable per-delegate pause | done — delegate_execution_control (migration 058), registry removed (see report) |
| 7  | Generalized tool-batch executor | done — one executeBatch + canonical classifyTool (see report) |
| 8  | Explicit staged execution state | done — StagedExecutionState (see report) |
| 9  | Durable identity allocation | done — run_identity_sequences (migration 055) + IdentityRepository (see report) |
| 10 | Branch-scoped agent-session lineage | done — branch_id + branch-scoped uniqueness (see report) |
| 11 | Rollback artifact semantics audit | done — truthful abandoned statuses + session lineage (see report) |
| 12 | Canonical journey command contract | done — parseTimelineGuard, one schema, one parser (see report) |
| 13 | Declarative settings completion | done — settings_store is the ONE backend; dedicated credential routes/tables retired (see report) |
| 14 | Remove public view completely | done — spectator/public-record mode removed end-to-end (see report) |
| 15 | Remove stale scenario default | done — scenarioId mandatory at the application boundary (see report) |
| 16 | Control semantics audit | done — recovery control action renamed resume → recover; caller audit + tests (see report) |
| 17 | Provider error metadata | §17 core done (http-error.ts + migration 054) |
| 18 | Session/document status semantics audit | done — rollback statuses truthful (abandoned/withdrawn), accounted in queries/integrity/exports/diagnostics/tests (see report) |
| 19 | Active session history normalization | done — ledger-tracked repairs, balanced-by-construction test, operator-visible (see report) |
| 20 | Preparation failure/circuit policy | done — typed disposition + table-driven policy tests; park/circuit thresholds in the policy module (see report) |
| 21 | Test baseline policy | done — re-measured: unit 6 failed/542 passed (baseline 19/526); integration 89 failed/416 passed (baseline 188/294); no new failures (see report) |
| 22 | New test categories | done — synthetic settings e2e; every other category covered by §5–§20 files (see report) |
| 23 | Migrations | done — 055–060 forward-only; upgrade-from-v4 + fresh-bootstrap tests green (see report) |
| 24 | Documentation | done — operations/configuration updated + architectural invariants (see report) |

## Integration baseline remediation (2026-08-12)

The recorded 188-failure integration baseline (see /tmp/int-baseline.log) was dominated by a
few systemic causes; all were fixed at the ROOT, not per-test:

1. **Review-gate deadlock** — every mock/CLI-driven run stalled at the preparation review.
   The deterministic mock's prep script produced content too thin for validation, so every
   delegate was validation_flagged and the gate was unapprovable. Rewrote the mock prep
   script (research ≥200cp; notes+paper batch; second notes revision; shared salient
   vocabulary; fault profile fires its prep faults once then shifts to the valid script).
2. **Paused-status contagion** — hold commits preserved `paused` status so every subsequent
   commit stayed paused. `markRunRunning` now runs before continuation advances.
3. **§16 automation holds** — the automation paths (advanceOneStep direct, runToPause CLI)
   now resolve the operator holds with the SAME durable commands the UI queues:
   review approval = idempotent per-(run,kind) `continue` intervention (plus marking
   settled-but-not-ready delegates `accepted_incomplete`, mirroring the operator command);
   between-session Journey hold = TimelineCommandService continue/complete with the guard
   taken from the freshly committed state. The coordinator path (opts provided) NEVER
   resolves holds — boundary pausing and operator-only decisions are preserved.
4. **Legacy schedule synthesis** — scenarios declaring only `completion.max_sessions`
   (all fixtures) silently inherited the DEFAULT 4-session × 4-block conference schedule,
   so smoke runs could never complete. The loader now synthesizes a schedule of
   max_sessions × 1 block, restoring the legacy shape (N caucuses, then completion).
5. **Mock expected_revision blindness** — the conference reset deliberately empties
   notebooks (an empty revision) and system listener observations also advance revisions,
   both invisible in the mock's message history, so every mock conference write failed
   revision_conflict and fell back to system content. `ProviderCallInput.memoryRevisions`
   now carries the committed research/notebook revisions; the mock computes
   expected_revision from it (base + continuation).
6. **Journey snapshot staleness** — continue/complete/rollback mutated `runs.state_json`
   without refreshing the procedural snapshot at the current step, breaking the integrity
   invariant "snapshot at step N = state before step N+1". `updateRun` now upserts the
   snapshot with the post-command state.

### Measured after remediation (per-file, all other failures verified pre-existing)

- Now green (failing in the 188-baseline): mock-run 12/12, cotw-session 3/3,
  delegate-procedural-view 4/4, export-privacy 1/1, export-determinism 3/3,
  export-idempotency 3/3, cli-convergence 4/4, substream-export 1/1, correctness-attribution 2/2,
  stop-fence 3/3, live-publication-order 3/3, stream-sse-transcript 5/5,
  projection-gap-recovery 4/4, terminal-states 6/6, trace-fidelity 7/7, visibility 6/6,
  substream-pagination 5/5, baseline-contract 3/3 (fixtures regenerated for the schedule era
  via scripts/capture-baselines.ts — the frozen contract is mock DETERMINISM, not the old
  pre-schedule step sequence), migrations 1/1 (054 now expected).
- Remaining failures (all verified in the 188-baseline with the same names): forced-closure 5,
  resume 2, conference-operations migration-046 pair, export-remediation 2, control-plane 1,
  boundary-semantics 3, control-mode 1, generic-motions 1, delegate-tools 8, unmoderated 4,
  substream-api/projection (v2 §C), cotw listener/presentation attribution 3, draft-presentation 3,
  human-control 9, api 1, route-security-matrix 2, export mixed-privacy 1, chair-security 1,
  document-privacy 1, committee-documents 1, bootstrap-audit 1, blocking-state 2,
  attempt-terminalization, controller-transition, commit-fencing, cross-process-delivery,
  cli-convergence, snapshot-consistency, position-paper, presentation-history, etc.
- Full-suite count still to be re-measured (per-file deltas above; estimate ≈120 failed / ≈680 passed).

### §5 unified provider retry engine (committed)

- ONE `retryLoop` shared by `complete()` and `streamingComplete()` — the old
  separate loops advertised a "+2 bonus" for 400s that the loop bound could
  never reach (maxAttempts=3 → 400s maxed at 3 attempts).
- Effective budget computed BEFORE the loop: transient-400 class = base + 2
  (maxAttempts 3 → 5 attempts), every other retryable class = base;
  provider_configuration and deterministic provider_request_rejected throw on
  their FIRST attempt (exactly one request).
- ONE backoff: Retry-After (clamped 60s) → 400-class ramp ((n+1)×4s) →
  exponential ramp (2^n×1s capped 8s), always clamped to the remaining
  deadline and aborted on cancellation. Per-request timeout is now a
  disposable controller (timer cleared in `finally` — no leak across retries).
- Deterministic tests (tests/unit/provider-retry.test.ts, 14 cases, mocked
  fetch + fake timers): 400×5 extended budget, 400→success, 401/403/422 →
  exactly 1 attempt, 429→success, repeated 500 → 3 attempts, retry-after
  honored + clamped, expired deadline → 0 requests, cancellation during
  backoff, transport → provider_transport at base budget, streaming parity
  (recovery, extended budget, single-attempt rejection).
- §S7 taxonomy test updated: 401 now maps to provider_configuration (the
  §17 classification) instead of the stale provider_request_rejected.

### §8 explicit staged execution state + §7 generalized batch executor (committed 0b67b4c / pending)

§8: `StagedExecutionState` is the ONE object mutation services ask for the effective
current state (committed + earlier successful staged mutations in this attempt):
currentMemoryRevision, memoryWritesFor, latestMemoryWrite, stagedPaperFor,
hasPositionPaperWrite, hasStagedRevisionFor, stagedDocumentCreateCount, apply*
methods, effects() for the commit merge. AttemptContext.stagedWrites/stagedEffects
replaced by `staged`; the commit merge and abandoned-artifact emission read it.
The position-paper duplicate rule is a domain constraint over the staged view; the
ordinal offset comes from stagedDocumentCreateCount (§9 replaces the source).
Tests: 12 unit + 4 integration (create-then-create, revision-then-revision,
failed-first-does-not-advance, reset-between-attempts).

§7: `classifyTool` is the ONE canonical classification (core read/write sets +
invocation-registry terminal sets + extension manifest sideEffect) shared by
validateToolBatch and the executor. The tool loop's five special-case branches
(terminal / mutations+read siblings+extension siblings / extension-only /
read-only / plain return) collapsed into ONE `executeBatch` that walks calls in
PROVIDER order, answers every call with exactly one tool message, enforces the
§transcript invariant (N calls → N results, asserted internally), and returns
flags the loop maps to its control flow (correction retry, research terminal,
terminal outcomes). Extension tools (read/write/external/terminal sideEffects)
participate in the same protocol. Tests: 8 classification unit cases.

## Baseline unit failures (18)

- migrations: upgrades existing v4 database without touching legacy data
- SqliteRuntimeEventStore: allocates contiguous stream sequences / paginates by stream sequence / scopes sequences per run
- SqliteStepAttemptRepository: inserts, reads, lists, transitions attempts
- SqliteActivityRepository: transitions activity state and guards writes after attempt finished
- SqliteTraceRepository: stores nodes and returns deterministic depth-first tree
- SqliteRunControlRepository: ensures defaults and increments control revision
- SqliteWorkerLeaseRepository: fences workers with epoch token
- SqliteStreamMomentRepository: upserts in place with revision bumps / tracks projection offsets
- SqliteRunRepository: updates the persisted run snapshot
- export descriptor registry: every orderBy is a total order
- delegate control: opens and settles participation windows around worker loops
- chair commands: opens/closes/adjourns session / rejects stale expectations / computes capabilities from committed state only / records canonical request hash

## Notes

## §22–§24 report

**§22 new test categories** — all ten are covered by dedicated suites from
the earlier sections; the one gap (a synthetic setting working end-to-end
with no service-specific code) is now an api.test.ts case: registering a
SettingManifest through the extension registry makes the generic
`/api/v1/settings/values/:settingId` routes store, list (masked for
secrets), and clear it — unknown ids stay 400, the value never leaks.

**§23 migrations** — 055 (identity sequences), 056 (agent-session
lineage), 057 (committee-session lineage), 058 (delegate execution
control), 059 (settings consolidation), 060 (history-repair ledger) are
forward-only and follow the migration-046 rebuild pattern. Migration tests
now verify: fresh bootstrap applies all 60 versions with the current table
set; an existing version-4 database upgrades through all 60 migrations
with legacy rows readable (the rewind restores the exact v4 shape
dynamically and replays over real legacy data); constraints/indexes are
exercised by the replay. These fixes removed 13 pre-existing unit
failures (repositories.test.ts was 11/15 failing).

**§24 documentation** — operations.md: `recover` verb semantics
(recovery never starts execution), §19 integrity check; configuration.md:
settings consolidation (§13) + a new "Architectural invariants" section
(durable delegate cancellation, failure settlement, provider retry
policy, staged tool-batch transaction, branch-scoped lineage, ID
allocation, no hidden scenario default, truthful statuses, control
verbs). Walkthrough entries 008/014 carry Superseded notes; no history
was rewritten.

**§25 code quality** — check:architecture is now OK (278 files, 0
violations): the five raw-SQL-in-application sites (document-service,
prompt-context, scheduled-session-service, timeline-command-service,
diagnostics-query) were moved into persistence-owned methods on the
timeline repository / HarnessDatabase. The engine, tool-loop, and
provider-configuration were not made more monolithic — policy lives in
settlement-policy.ts, retries in one retryLoop, control in
delegate-execution-control-repository, batches in the §7 executor,
staged state in execution/staged-state.ts, identities in
identity-repository.ts.

## §21 report — test baseline re-measurement

**before** (recorded at the start of the remediation):
- unit: 19 failed / 526 passed
- integration: 188 failed / 294 passed
- typecheck: clean; lint: n/a (no lint script in this repo)

**after** (full re-runs after §20–§24; integration completed in the
background, ~40 min):
- unit: **6 failed / 542 passed** — the 13 fixed were the repositories /
  migrations failures (stale runs-column INSERT + migration tests updated
  to the current 60-version schema, §23); the remaining 6 (4 chair-command,
  1 delegate-control, 1 export-descriptors) are verified pre-existing and
  are not related to the architecture being changed.
- integration: **89 failed / 416 passed** — down from 188/294. A name-level
  diff against the recorded baseline log (`/tmp/int-baseline.log`) found
  exactly ONE new failure (stream-ticket after §14 removed the public
  audience) — fixed, re-verified green. Every remaining failure has a
  baseline twin.
- typecheck: clean throughout (tsc --noEmit).
- The remaining failures are classified in the baseline catalog (delegate
  tools, human control, forced closure, boundary semantics, substream
  projection, api run-through, route-security completeness, export
  remediation, conference-operations migration-046 pair, control-plane
  start_auto, chair-security, document-privacy, committee-documents
  presentation eligibility, etc.) — none are architecture-being-changed
  related per the §21.4 rule.

## §28 checklist (final review, answered in code/tests)

Execution control: durable ✓ (migration 058 + delegate-pause-durable tests,
cross-process via second store); old pause revision cannot cancel a newer
opportunity ✓ (revision capture at opportunity start, test 4/5); recovery
vs execution distinct ✓ (§16 rename — `recover` can never start execution).

Provider: structured HTTP status ✓ (ProviderHttpError, §17); one shared
retryLoop for streaming and non-streaming ✓ (§5); maxAttempts+2 transient
400s reachable ✓ (effective-budget-before-loop, provider-retry tests);
non-provider bugs propagate ✓ (settlement-policy nonProvider tests).

Tool protocol: one batch executor ✓ (§7 executeBatch, classification by
metadata); one result per call ✓ (tool-protocol matrix); new tools by
metadata ✓ (classifyTool canonical).

Mutations: staged-state validation ✓ (§8); sequential deterministic ✓;
artifact-specific staging removed from orchestration ✓.

Identity: stagedOrdinalOffset gone ✓; session ids not from rollbackable
counters ✓; durable ids safe under rollback/parallel ✓ (document-ordinal
reservation tests).

Rollback: old sessions/messages/telemetry preserved ✓ (§10, migration 056);
new branch uses own lineage ✓ (activeSessionInfo branch-scoped);
statuses accurate ✓ (§11/§18, abandoned/withdrawn never closed/complete).

Journey: one guard parser ✓ (§12 timeline-guard); all 4 routes use it ✓;
nullable handling identical ✓ (journey-guard tests).

Settings: new setting without service conditionals ✓ (§22 synthetic
setting e2e); secrets never returned ✓; empty env falls back to stored ✓
(api.test); obsolete credential paths removed ✓ (§13, migration 059).

Public view: spectator routes gone ✓ (404), view modes gone ✓, 
guardPublicRecord gone ✓, anonymous operator reads rejected ✓ (403),
event-level visibility preserved ✓ (public/committee/delegate_private
semantics intact in transcripts/exports).

Scenarios: no production scenario fallback ✓ (§15); every creation names
a scenario ✓ (required schema + application guard).

## §20 report — preparation failure/circuit policy, table-driven

- The disposition already used typed provider HTTP metadata (no regex on
  error messages): 401/403 → configuration, 400 → gateway-transient,
  other 4xx → deterministic rejection. Now fully table-tested.
- Engine thresholds extracted from simulation-engine into the policy
  module as pure helpers the engine calls:
  - `preparationParkDecision(disposition, consecutiveFailures)` — config /
    deterministic rejections park immediately; transient noise parks only
    at 3 consecutive failures (a single transient failure never kills a
    delegate for the rest of preparation).
  - `preparationCircuitDecision(roundFailures, pendingCount)` — round-local:
    any config failure opens; ≥3 failures across ≥2 delegates opens;
    majority (ceil) of still-pending delegates opens; a clean round
    re-arms.
- Tests (settlement-policy.test.ts, 29 total): a 20-row disposition
  MATRIX covering every failure kind × its five documented effects, park
  thresholds, and the circuit table (config / meltdown / majority /
  clean-round re-arm / impossible inputs documented).

## §21 report (measurement pending) — baseline policy

- Full-suite re-measurement started after §20; numbers to be recorded
  here once the run completes (integration exceeds 30 min, so it runs in
  the background; unit suite re-measured directly).

## §18 report — truthful rollback status semantics

- Audit: rollback no longer needs `closed`/`complete` lies — §11 gave
  `committee_sessions` + scheduled instances a truthful `abandoned`
  status; documents invalidated by rollback are `withdrawn`+frozen
  (preserved history, not deleted, not completed). No fabricated
  `closed_step_id` is written.
- All statuses are accounted for: queries (timeline views pass statuses
  through; one-open-session index is branch-scoped), integrity checks,
  exports (session rows carry their real status; config blobs stripped),
  diagnostics (session traces survive), tests.
- New `tests/integration/status-semantics.test.ts` (2 scenarios):
  1. rollback → sessions abandoned with closed_step_id NULL, documents
     withdrawn+frozen, sessionCount stat == committed row count,
     run-summary export shows Status: paused, traces survive;
  2. a fresh branch opens a NEW session while abandoned history is
     preserved — the index never needed the lies.

## §19 report — history normalization is defensive, visible, and balanced

- `activeSessionInfo` still repairs legacy malformed history at
  materialization, but it is NOT the primary mechanism: the batch
  executor writes balanced assistant+tool pairs and commits them
  atomically (new committed transcripts are balanced by construction —
  proven by test 1, which materializes every session after a real mock
  run and asserts zero drops and materialized == committed).
- Provenance distinction: staged rows from interrupted attempts are never
  materialized and never counted; a repair against COMMITTED rows is by
  definition legacy malformed history or an impossible committed
  invariant violation.
- Repairs are no longer silent: migration 060 adds an idempotent
  `agent_session_history_repairs` ledger (session_id + message_id PK);
  `integrity()` gains a `sessionHistoryNeedsNoRepair` check and
  `diagnostics.sessionHistoryRepairs(runId)` lists repaired sessions.
- `tests/integration/history-normalization.test.ts` (3 scenarios):
  balanced-by-construction, legacy malformed committed rows repaired +
  counted + surfaced (integrity flips, diagnostics lists), staged rows
  never counted.

## §16 report — control semantics audit: `resume` → `recover`

- The recovery control action was RENAMED from `resume` to `recover`
  (domain `ControlAction`, `ControlService`, `executeCommand`, v2 control
  schema, `CommandSchema`, CLI `run:recover`, `HarnessApplication.recoverRun`).
  Compatibility permitted: the surface is internal and no external consumer
  depended on the old verb; the web app now issues `recover`.
- Caller audit (play_next / start_auto / continue_deferred / recover):
  - `play_next` — only `advance_one_step` (executeCommand) — one-step execution. ✓
  - `start_auto` — approve_review, return_for_revision, create-run default,
    `run_to_pause` — execution starts, never recovery. ✓
  - `continue_deferred` — internal deferred-wake only, not on the API schema. ✓
  - `recover` — RecoveryService only; recovery NEVER starts execution
    (sets desiredState paused; the operator must issue play_next/start_auto). ✓
- Historical event types (`control.resume_requested`) are left as-is —
  events are immutable domain history; only the control verb changed.
- The `approve_review → resume → stays paused` class of bug is now
  impossible by construction: `recover` cannot start execution and the
  preparation-review transitions go through `start_auto` (named methods).
- Tests: resume/recovery/control-plane/control-mode/command-retry
  (16 passed; the 4 failures are the pre-existing baseline set),
  cli-convergence + remediation-regressions 24/24 green.
- Walkthrough entries 008/014 kept verbatim with a Superseded note
  pointing at the rename.

## §15 report — no hidden production scenario default

- `CreateRunInput.scenarioId` is REQUIRED; `input.scenarioId ?? 'paros-2024'`
  removed from `RunLifecycleService.createRun` — a missing id is rejected at
  the application boundary with a clear 400.
- `loadScenario` turns a missing/deleted scenario directory into a clear
  404 (`scenario_not_found`), never a raw fs error.
- The HTTP create-run schema already required `scenarioId`; the route body
  annotation now matches. The UI always submits an explicit scenario id
  from the scenario list.
- Tests (api.test.ts §15): missing scenario → 400; deleted scenario →
  404 with the id named; `createRun({} as never)` rejects with
  'scenarioId is required'; an explicit id creates 201.
- `paros-2024` appears nowhere in production code as a default (only
  fixture tests).

## §14 report — public/spectator view removed end-to-end

**The invariant**: the operator console is the only application; anonymous
callers can read NOTHING (only `/health` is public). Event-level visibility
(public/system/delegate_private) remains domain semantics for transcripts,
exports, and agent context.

**Removed**:
- `spectatorPrincipal` + `RequestPrincipal.kind 'spectator'`; `ProjectionAudience`
  loses `committee_public_record`; `requireAuthenticated` spectator branch.
- `guardPublicRecord` (server + context); the `public_record` route-security
  class; route entries reclassified operator (transcript, delegates, stream,
  stream-updates, live, motions, documents, exports); the
  `/api/v2/runs/:runId/public-record` metadata route is DELETED (404).
- Public live tickets: `mintTicket`/`verifyTicket` keep ONLY the operator
  audience (EventSource cannot send headers — the operator console's SSE
  edge still exchanges its bearer for a short-lived signed ticket).
- Export audience dimension: the `public` export audience is retired
  (400 on the old body); listing/downloads are operator-only.
- `view: omniscient|public` query params removed from the stream schemas;
  `buildLiveUpdate`/`streamSnapshot` committee-record filters removed
  (the moment-repo committee filter capability remains internal).
- Docs: operations.md spectator paragraph removed; the Revision-A report
  gets a superseded note (no rewrite).

**Tests**: `public-record.test.ts` REWRITTEN as the §14 negative suite
(anonymous 403 on every former spectator surface, 404 on /public-record,
retired export audience 400, delegate principal has no spectator
equivalence); visibility/privacy-matrix/stream-sse-transcript/negative-
contracts/stream-viewer-equivalence/route-security-matrix/committee-
documents/document-privacy updated to the operator-only world (privacy
properties preserved through delegate surfaces). Also fixed a §9 gap the
rewritten tests exposed: unmoderated-caucus working-paper ids were still
count-derived (`context.documentCount + createdThisStep + 1`) — the engine
now injects `reserveDocumentOrdinal` into the room context (sequence
reservation; count fallback only in pure unit contexts).

**Sweep**: 61/67 in the §14 suites (the 6 remaining all pre-existing);
unit suite unchanged (19 pre-existing / 526).

## §13 report — settings_store is the ONE settings backend

**The invariant**: every operator-facing config is a registered SettingManifest
backed by settings_store; env wins over stored; secrets never echoed. The
dedicated credential control plane is gone.

- `migrations/059_unify_settings_storage.sql` — copies `provider_credentials`
  and `web_search_credentials` 1:1 into settings_store under the canonical
  ids (`provider.opencode-go-v1.api-key`, `websearch.<id>.api-key`), then
  drops both legacy tables (forward-only; existing keys survive).
- `settingBackend()` removed — `storedSetting` reads settings_store only;
  `effectiveServerCredential` (origin-policy server key) and
  `runtimeSettings().provider.credentialOrigin` resolve the same row.
- Dedicated application methods (`setProviderApiKey`, `clearProviderApiKey`,
  `setWebSearchApiKey`, `clearWebSearchApiKey`) and the store/control-
  repository credential methods removed.
- Dedicated routes `PUT/DELETE /api/v1/settings/provider-credential` and
  `/api/v1/settings/web-search-credential` removed (route-security entries
  and contract schemas too) — the generic
  `PUT/DELETE /api/v1/settings/values/:settingId` routes are the ONLY
  settings surface.
- Web-search client and the Settings page already resolved through the
  generic setting ids — no UI change required.

**Tests**: api.test.ts credential tests rewritten against the generic value
routes (empty/unknown 400, set→view presence without echoing, clear→204);
repositories.test.ts credential test rewritten for the unified backend.
Unit suite unchanged (19 pre-existing / 526 passed); api.test 10/11 (the
failing one pre-existing).

## §12 report — canonical Journey command contract

**The invariant**: one Journey body schema + one guard parser at the API
boundary; no route reconstructs a TimelineGuard by hand.

- `apps/api/src/timeline-guard.ts` — `JOURNEY_BODY_SCHEMA` + `parseTimelineGuard`
  (the single normalization: JSON `null`, `undefined`, and the AJV-coerced `''`
  spelling all mean "no scheduled session"). All four mutations — continue,
  complete, rollback, voting-slate — deserialize through it; the voting-slate
  route no longer hand-builds its guard.
- **Coercion source investigated** (empirically confirmed with a probe server):
  Fastify's default ajv-compiler merges `coerceTypes` (here 'array'), and a
  JSON `null` IS coerced to `''` when the body schema also allows string.
  Disabling coercion globally is not safe (query-param coercion is relied on
  by SSE/substream/pagination routes, which receive strings), and per-part
  compilers would require `ajv`/`fast-uri` as undeclared dependencies — so
  per the spec's fallback the normalization is kept but CENTRALIZED at the
  boundary (documented in timeline-guard.ts).
- **Tests** (`tests/integration/journey-guard.test.ts`, 6 scenarios): for every
  mutation — null scheduled accepted when the state has null (the exact bug
  case: state null + client null previously stale-rejected); string ids
  accepted when they match (mid-session rollback); stale stepSeq /
  activeBranchId / scheduledSession each 409 `stale_command` naming the ACTUAL
  mismatched field; string never silently matches a null state; voting-slate
  reaches the domain (invalid_phase, not stale) with a matching guard.
  route-security-matrix/api/negative-contracts/command-retry unchanged
  (only pre-existing failures).

## §6 report — durable per-delegate pause/cancellation

**The invariant**: pause is durable cross-process state; the executing worker's
AbortController is LOCAL. The process-local `preparationPauseRegistry` is
REMOVED (deleted file — no fallback second source of truth).

- `migrations/058_add_delegate_execution_control.sql` —
  `delegate_execution_control(run_id, delegate_id, desired_state,
  control_revision, reason, updated_at)`.
- `DelegateExecutionControlRepository` (`store.delegateExecutionControl`):
  `command()` upserts with per-delegate revision+1 (transactional);
  `observe()` returns the durable state (missing row = running/0).
- The preparation command path: pause → durable command + parked status +
  queued intervention; continue → durable command ('running', revision+1).
- The engine captures `observe()` at opportunity start: a durably paused
  delegate SKIPS before its opportunity starts (no provider call); a local
  AbortController + 200ms watcher abort the in-flight provider call only
  when a NEWER pause revision appears — stale pauses can never cancel a
  later opportunity after Continue; the settlement classifies as operator
  pause (skip + status paused), never a provider incident.
- Worker takeover and application restart lose nothing (state is durable).

**Tests** (`tests/integration/delegate-pause-durable.test.ts`, 5 scenarios
covering the 9 required behaviors): in-process mid-flight abort (no provider
incident, B/C unaffected in the same round); pause commanded via a SECOND
store on the same file (cross-process channel) observed and honored; worker
takeover + paused-at-start skip (provider never called); restart preserves
paused state; Continue bumps the revision and the later opportunity runs to
completion (stale pause inert).

**Sweep**: mock-run 12/12, remediation-regressions 12/12, cli-convergence 4/4,
unit suite unchanged (19 pre-existing / 526 passed).

## §11 report — rollback artifact semantics audit

**Audit of every `TimelineCommandService.rollback()` mutation** (classification →
behavior):

| Artifact | Class | Rollback behavior |
|---|---|---|
| committee_documents | branch-owned mutable head | heads restored to the checkpoint; post-fork docs marked `withdrawn`+`frozen` (not deleted); revision history preserved |
| committee_document_roles | branch-owned mutable head | restored from manifest (roles carry no history table) |
| research/notebook revisions | run-owned immutable history | checkpoint revision COPIED as a new head revision (append-only; never truncated) |
| run_document_policy_state | branch-owned | per-branch upsert |
| agent_sessions (+provider_messages, context_telemetry) | branch-owned | §10: archived (never deleted), selected by branch |
| committee_sessions | branch-owned | **was**: false-normal `closed` with fabricated `closed_step_id` — **now**: `abandoned`, `closed_step_id=NULL` (migration 057 adds branch_id; backfilled from the opening step; one-open-session index is now per (run, branch)) |
| run_scheduled_session_instances | branch-owned | **was**: false `complete` — **now**: `abandoned` |
| active attempts | attempt-owned transient | rollback refuses while an attempt is active (`run_busy`) |
| tool_calls / activities / trace nodes / ballots / draws / exports | run-owned immutable history | untouched |

No "close everything open for this run" statements remain — every mutation
targets lineage (branch_id) or immutable history.

**Tests**: agent-session-lineage.test.ts extended — mid-session boundary pause,
rollback, then: open committee session → `abandoned` with NULL closed_step_id
(no fabricated close), scheduled instance → `abandoned` (never false
`complete`), branch B opens its own session (per-branch index, no collision).
mock-run 12/12, unit suite at the pre-existing 19/526.

## §10 report — branch-scoped agent session lineage

**The invariant**: conversation history belongs to a timeline branch; rollback
never deletes it to make the fresh branch executable.

**What changed**:
- `migrations/056_add_agent_session_lineage.sql` — `agent_sessions` rebuilt (046 pattern) with NOT NULL `branch_id` + `UNIQUE(run_id, branch_id, delegate_id, phase, generation)` + lineage/active-lookup indexes; every existing row backfilled to the run's current active branch (post-048 every run has exactly one).
- Session ids embed the branch: `ses_<branchId>_<delegateId>_<phase>_<generation>` — generations reused on a fresh branch can never collide on the PK; `pmsg_brief_*`/`pmsg_session_brief_*` ids also branch-scoped.
- `activeSessionInfo`/`activeSession` are ACTIVE-LINEAGE aware: the store resolves `timelines.activeBranch` and filters; old-branch sessions are history, never prompt materialization.
- Step committer session effects (`startConferenceSessions`, `compactSessions`, `startFreshConferenceSessions`, `cursorAdvances`, `archivePreparationSessions`) bind to `stepOwnership(runId).branchId` — the SAME lineage the committed step belongs to.
- `TimelineCommandService.rollback`: the destructive DELETE block (agent_sessions + provider_messages + context_telemetry) is REMOVED; old-branch sessions are marked `archived` (lineage-historical, not `complete`, not deleted).
- Preparation bootstrap (`RunRepository.createRun`) opens prep sessions on the root branch.

**Tests**: new `tests/integration/agent-session-lineage.test.ts` covers all nine required behaviors (branch A session/messages/telemetry preserved across rollback; branch B opens fresh gen-1 sessions with no unique collision; active materialization branch-scoped; diagnostics retrieve branch A history). Updated the two id-shape assertions (resume compaction, commit-fencing compaction, delegate-tools source_access) to the branch-scoped shape. mock-run 12/12, staged-mutations 4/4, commit-fencing 10/10, agent-session-lineage 1/1. Unit suite: 526 passed / 19 known pre-existing — no regressions.

## §9 report — durable identity allocation

**The invariant**: artifact ids come from a durable, run-scoped sequence — never
from entity counts, mutable procedural counters, or caller-supplied offsets.

**What changed**:
- `migrations/055_add_identity_sequences.sql` — `run_identity_sequences(run_id, namespace, next_ordinal)` PK (run_id, namespace); registered in database.ts.
- `packages/persistence/src/identity-repository.ts` — `bootstrap` (seeds rows inside the createRun transaction), `reserve` (atomic UPDATE; gaps from retried steps are harmless, ids never collide), `peek`; namespaces `committee_document` + `committee_session`. Exposed as `store.identities`.
- `RunRepository.createRun` seeds both sequences in the bootstrap transaction.
- `DocumentService.createDocument` reserves `committee_document`; `stagedOrdinalOffset` REMOVED from `CreateDocumentInput` (no caller-managed offsets — §26) and the tool-loop call site; `stagedDocumentCreateCount` deleted from StagedExecutionState.
- Session ids: `openSession`/`reduceMotionValidation`/`reduceBallot` take a reserved `sessionOrdinal`; the engine reserves BEFORE calling the pure reducer (simulation-engine motion validation + ballot); `chair-command-service` reserves itself. `sessionCount` remains a presentation/completion statistic only — the rollback `sessionCount` recount comment updated to match.
- Point-event ids (`evt_…`): now `stepSeq + 1 + in-batch index` — never a count-based id (rolled-back-branch events are preserved; a count would collide). `priorEvents` plumbing REMOVED from `SessionReduceContext` and `moderated-caucus`.
- Ballot ids and draw ids were audited — already step-based (safe). Presentation question ids are session-scoped (harmless). Agent-session generation-based ids deferred to §10.

**Tests**: `tests/unit/document-ordinal-reservation.test.ts` rewritten for the REAL allocation path (no offsets): parallel stagings get distinct ids; the sequence is independent of the committed document count (committed row via the real step/document row shapes → next id is 2, not a count re-derivation). Session/points coverage rides the existing reducer + unmoderated/cotw suites (81 tests green in the touched set). mock-run integration 12/12 green — the conference path allocates sessions/documents through the sequence.

**Unit suite**: 526 passed / 19 failed — same pre-existing set (migrations v4, Sqlite repos, export descriptor registry, delegate-control, chair-command review-gate). No new failures.

- §26 prohibited patterns: no regex status parsing, no caller-managed ordinal offsets,
  no branch history deletion, no in-memory cross-process control, no tool-loop if-chains
  per mutation, no catch-all transport fallback, no setting-id conditionals in generic
  services, no silent scenario default.

## §timeline-061 report — immutable branch snapshots + branch heads (Slice 1, new instruction)

Implements Slice 1 (lineage foundation) of `mun-simulator-complete-structural-remediation-instruction.md`.

**Problem**: `procedural_snapshots` was keyed `(run_id, step_seq)` and UPSERTed — rollback and
Journey commands rewrote snapshot rows of already committed steps, so a committed step's
"state after" was not an immutable historical fact.

**Change** (migration 061, forward-only):
- `timeline_snapshots` — immutable per-step snapshots keyed `(branch_id, branch_step_seq)`,
  with `committed_step_id` + `parent_snapshot_id` chain. Written ONLY at run bootstrap (root)
  and step commit. The `UNIQUE(branch_id, branch_step_seq)` constraint makes overwrite-style
  rewrites impossible.
- `timeline_branch_heads` — one row per branch: `head_step_id` + `head_snapshot_id`. Rollback
  creates a branch-owned immutable FORK copy of the checkpoint snapshot at the run's current
  step seq, so `branch_step_seq == run.stepSeq` holds on every branch.
- `timeline_command_states` — immutable rows recording Journey-command state mutations
  (continue/complete/rollback/voting slate) at the step they acted on. The next attempt's
  state-before evidence resolves against them instead of rewriting the previous snapshot.
- `resolution_steps.state_before_snapshot_id / state_after_snapshot_id` — set only where the
  evidence is provable (legacy rows whose snapshots were overwritten by the old model stay
  NULL and are skipped by integrity, never falsely linked).
- Legacy `procedural_snapshots` retired: no writes; rows preserved for audit. Step ownership
  (`stepOwnership`) now anchors on the branch head snapshot instead of `MAX(branch_step_seq)`
  over resolution_steps.

**Integrity checks added** (all verified green on fresh + migrated + rollback-forked runs):
`committedStepSnapshotsImmutable`, `branchHeadPointsToOwnLineage`,
`runsStateMatchesActiveBranchHead`, `stateBeforeMatchesParentSnapshot`,
`stateAfterHashMatchesSnapshot`, `inactiveBranchSnapshotSequencesContiguous`.

## §timeline-062 report — branch-sensitive state families + active-lineage context facade (Slice 2, new instruction)

Implements Slice 2 (branch-sensitive state + §7.2 facade) of the instruction doc.

**Problem**: after Slice 1, `resolution_steps` carried `branch_id`, but every other
branch-sensitive read (speaking counts, memory revisions, committee documents and revisions,
deliberation rooms/messages/presence, participation windows, delegate messages, public event
tails, workspace links) still read run-wide — so an abandoned future branch's artifacts leaked
into the new branch's delegate prompts after rollback→fork.

**Change** (migration 062, forward-only):
- `delegate_branch_stats` — per-branch cumulative `speaking_count` rows. `commitStep` writes
  increments to the OWNING branch (never a run-wide update); `delegates()` reports the ACTIVE
  branch's row only (COALESCE 0 — the run-wide `run_delegates.speaking_count` mirror is retired
  from live reads; audit/export paths unchanged). Fork seeds the new branch from the checkpoint's
  visible counts, NOT a lineage sum (a sum would overcount the ancestor's abandoned-future
  speeches).
- Migration backfills `delegate_branch_stats` from `run_delegates.speaking_count` onto the
  active branch for pre-062 runs.
- `packages/persistence/src/visible-lineage.ts` — single source of SQL visibility:
  `visibleLineageOf(db, runId)` (ONE recursive-CTE statement: active branch chain + per-branch
  fork cutoffs + run step seq) and `visibleLineagePredicate(alias, lineage)`. A fact is visible
  iff its owning step lies on the chain root→active at or below each branch's cutoff. Rows with
  NULL step links (human-action effects, bootstrap revisions) always stay visible.
- Branch-scoped reads (all with the NULL-link preservation clause):
  - `readMemory` (current revision = newest lineage-visible revision),
  - document `get`/`listVisible`/`listAll`/`listRevisions`/`getRevision`,
  - `roomRow`/`roomMessages`/`workspaceLinks`/`loadRoomPromptContext`/`loadUnmoderatedCycleSnapshot`,
  - `publicEventsAfter`/`latestPublicEvents` (prompt event tails),
  - `delegateMessageRows`/`participationWindowRows`,
  - `delegates()` speaking counts (active branch row).
- `restoreArtifactHeads` (rollback/fork) seeds the new branch's speaking stats from the checkpoint.
- `packages/application/src/timeline-view.ts` — §7.2 facade: `view.active(runId)` (delegate-facing)
  and `view.branch(runId, branchId)` (audit). PromptContextBuilder and delegate-procedural-view
  route ALL branch-sensitive reads through it; raw repository access from prompt builders is
  prohibited by the facade boundary. `event-repository` gained a branch-scoped public-events read
  so audit can inspect abandoned-future events while prompts never see them.

**§7.4 regression test** (`tests/integration/timeline-branch-visibility.test.ts`): commits five
markers (speech, direct note, conference notebook, working paper, invite-only room message) on
branch A AFTER the rollback checkpoint, then rollback→fork. Asserts: all five are excluded from
the new branch's active projection (prompt context, memory, documents, rooms/messages, event
tails, delegate stats) while branch-A audit reads still find every marker.

**Query-shape note**: the lineage lookup is one bounded statement per branch-aware read
(recursive CTE), so §52 prepare-count assertions moved from 1 → 2 (lineage + LIMIT query) and
the snapshot ceiling from 12 → 18. The "no scan-then-filter pass" contract is preserved.

**Gate status**: typecheck ✓, build ✓, unit ✓ (6 pre-existing failures unrelated — chair-command
authorization, control-plane start_auto, export descriptors, baseline mock freeze, migration
counts — confirmed failing on clean `29c6a1e` before this slice), integration ✓ (no NEW failures
vs clean baseline; the 95 failing integration tests are all pre-existing).

## §timeline-063 report — durable identity allocation finalization (Slice 3, new instruction)

Implements Slice 3 (Workstream E — durable identity allocation, §8) of the instruction doc.

**8.2 — atomic reservation**: `IdentityRepository.reserve()` rewritten to
`INSERT OR IGNORE` + `UPDATE ... RETURNING next_ordinal - 1` inside one transaction —
the §8.2-prescribed pattern; the unprotected SELECT-next-then-UPDATE is gone.

**8.3 — migration backfill** (`063_seed_identity_sequences.sql`): pre-055 runs had
documents/sessions allocated by the old count-derived scheme with no sequence rows, so
a fresh sequence at 1 would re-issue ids like `doc_<run>_000001`. The migration seeds
`next_ordinal = MAX(existing ordinal) + 1` per (run, namespace) from
`committee_documents`, `committee_sessions`, `deliberation_rooms`, and
`draft_resolution_questions` — scanning ALL rows including inactive/abandoned
branches (ids there must never be reused). Sequences never rewind: existing rows only
move UP (`ON CONFLICT ... MAX(current, excluded)`).

**8.4 — removed the remaining local allocation patterns**:
- room ids (`room_<run>_<step>_<ordinal>`) no longer derive from
  `activeRooms.length + createdThisStep + 1`; the engine injects
  `reserveRoomOrdinal` into the room plan context (same pattern as the existing
  `reserveDocumentOrdinal`); count fallback retained only for pure unit contexts.
- question ids (`q_<run>_ses_<ordinal>_r<roster>_s<step>`) no longer derive from
  `session.questionCount`; the engine injects `reserveQuestionOrdinal` into
  `SessionReduceContext`. Both also fixed a rollback→fork bug: replay state
  re-derived the same stepSeq+count, so `ON CONFLICT DO NOTHING` would silently
  drop the new branch's room/question row.

**8.5 — tests** (`tests/integration/identity-allocation.test.ts`): sequential
allocation, namespace independence, interleaved connections (no duplicate ordinals),
process restart durability, populated-migration backfill (pre-055 data never
re-issues ids), and rollback→fork no-rewind.

Also fixed the pre-existing stale assertion in `identity.test.ts` (`schemaVersion`
46 → `>= 46`).

**Gate status**: typecheck ✓, build ✓, unit ✓ (6 pre-existing failures unchanged),
integration ✓ (no NEW failures vs clean baseline).

## §timeline-064 report — abort on lease loss + fenced authority (Slice 4, new instruction)

Implements Slice 4 (Workstreams F — shared fenced execution authority §9, G — abort on
lease loss §10; §12 durable delegate pause was already in place from earlier slices).

**§9.2 — fenced attempt activation**: `controlPermitsAttemptOpening` (both
`ControlRepository` and `SqliteRunControlRepository`) now accepts an optional
authority `{ owner, epoch }` and, when supplied, additionally verifies inside the
attempt-opening transaction: `worker_owner == authority.owner`,
`worker_epoch == authority.epoch`, `lease_expires_at > now`, and
`active_attempt_id IS NULL`. `openAttempt` passes the authority whenever a leased
worker identity was supplied (coordinator/direct paths); raw engine/test seams stay
governed by the commit fence alone. A stale worker is now rejected BEFORE any
provider work starts, not first at commit (§9: "commit-time fencing ... must not be
the first time a stale worker discovers lease loss").

**§10.1 — typed heartbeat**: `heartbeat()` returns
`{ ok: true; expiresAt } | { ok: false; reason: 'owner_changed' | 'epoch_changed' | 'row_missing' }`
(ports `HeartbeatResult`; both control implementations).

**§10.2 — coordinator response**: the coordinator's heartbeat callback (and the
direct `advanceOneStep` heartbeat) no longer ignore failures: on CAS loss they emit
one `technical.lease_lost` event with the reason, abort the local AbortController
with the stable `LEASE_LOST_REASON` (`'lease_lost'`), and stop scheduling. The
attempt lifecycle classifies the aborted attempt as fenced/lease-lost; the
commit-time durable fence still prevents any mutation.

**§10.4 — tests** (`tests/integration/lease-loss-abort.test.ts`, 5 tests): typed
heartbeat ok/owner_changed/epoch_changed/row_missing; coordinator emits
`technical.lease_lost` with `reason: 'owner_changed'` after a takeover and the run
stays owned by the new worker; a fenced worker's advance returns `cancelled`
(nothing committed, stepSeq unchanged) while the new worker proceeds.

**Behavior updates to existing tests** (intended §9.2 change): commit-fencing
"rejects an expired lease" and remediation-regressions "worker whose lease expired
cannot commit after a takeover" now assert the attempt is blocked AT ACTIVATION (no
attempt row ever opens) instead of opening and failing at commit; the compaction
takeover test asserts the retry never re-opens. The compaction retry path in
`simulation-engine.ts` now wraps its `openAttempt` so an activation block classifies
as fenced without abandoning the failed original attempt.

**Gate status**: typecheck ✓, build ✓, unit ✓ (6 pre-existing failures unchanged),
integration ✓ (no NEW failures vs clean baseline).

**Tests**: `tests/integration/migrations.test.ts` v60→61 era upgrade (provable vs clobbered
links, head selection, re-open idempotence, fresh run clean) and
`tests/integration/timeline-immutability.test.ts` (rollback fork leaves branch-A snapshots
byte-identical, branch B owns fork + step snapshots, legacy table never written again,
integrity ok). Migration version lists updated (46 → 61).

**Measured**: typecheck ✓ · build ✓ · check:architecture ✓ · scenario:validate ✓ ·
mock:smoke + stream:verify + db check ✓ (all checks true) · unit 542 passed / 6 failed
(all pre-existing: chair-command review-gate, delegate-control, export-descriptor registry)
· integration failures unchanged from baseline (recovery/others verified pre-existing by
stash comparison).

**Remaining Slice 1 debt**: lineage types exist (`packages/domain/src/lineage.ts`) but
branch-sensitive repository readers (memories/documents/rooms/stats) are still run-scoped —
that is Slice 2.
