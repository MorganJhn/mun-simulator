# Phase 0 Remediation Gate — Handoff for GPT Sol

Branch `main`, Phase 0 committed and pushed (`58590cf`). This document
lists what is done, what is verified, and the problems debugged since.

## Context

Repo: `/projects/mun-simulator` (MorganJhn/mun-simulator), Node 22.17.0
(`export PATH=/opt/node-v22.17.0-linux-x64/bin:$PATH && hash -r`), pnpm 10.
WSL2 with 3.7 GB RAM — typecheck can hang on memory pressure; close browsers
and stop hub servers first.

Phase 0 (archive `procedure-expansion-phases`, `phase-0-remediation-gate.md`)
implements: worker fencing without an `'engine'` bypass (leases mandatory),
run-scoped delegate/motion IDs, operator-authenticated omniscient views
(header/query never elevate), schema migrations 018/019, and a regression
matrix. Phase 0 must be green before Phases 1–7 begin.

## Verified green (as of this push)

- `pnpm typecheck` — clean
- `pnpm lint` — clean
- `pnpm test` (unit) — 12 files, 70 tests
- `pnpm test:integration` — 30 files, 183 tests (includes the new
  `remediation-regressions.test.ts` 19-test matrix, `stream-ticket.test.ts`,
  and `projection-generation.test.ts`)
- `pnpm build` — clean
- `pnpm scenario:validate` — both scenarios valid
- `pnpm mock:smoke` — run completes, exports written
- e2e full suite (`pnpm test:e2e -- --workers=1`) — 52/52 pass in ~5 min
  (shell, inspector, diagnostics, committee, controls, all specs)
- `pnpm stream:verify` — exit 0 (Problem 1 fixed, see below)

## What was completed in this session (in addition to the prior worker's work)

1. **E3 gap-free SSE replay** (`apps/api/src/server.ts`): both `/stream` (v1)
   and `/live` (v2) handlers previously replayed a fixed 2000-event cap
   (`store.list(runId, lastEventId, 2000)`), so a client >2000 events behind
   missed events. Both now subscribe first (buffer), page the full backlog
   (500/page), then flush buffered appends; `emit()` dedupes by streamSeq.
   Covered by `remediation-regressions.test.ts` (4500-event backlog tests).
2. **Real bug found and fixed**: the commit gate's open-activity and
   open-trace-node rejections were plain `new Error(...)` with no `code`, so
   `toExecutionError` classified them as `activity_failure` and
   `advanceOneStep` FAILED THE RUN instead of returning a fenced outcome.
   Fixed in `packages/persistence/src/index.ts` `preflightCommit`: both now
   throw with `code: 'stale_execution'` → fenced. Covered by
   `remediation-regressions.test.ts` "an open trace node at commit time fences
   the attempt".
3. **F2 stream ticket** (`apps/api/src/server.ts`): the live stream no longer
   carries `?view=omniscient`. New `POST /api/v1/runs/:runId/stream-ticket`
   (operator principal required; `X-MUN-View: omniscient` + `Authorization:
   Bearer <MUN_OPERATOR_TOKEN>`) returns an HMAC-signed, run-scoped,
   expiring (default 120 s) ticket. The `/live` handler verifies `?ticket=`;
   tampered/expired/wrong-run tickets silently degrade to public (never
   elevate). Covered by `tests/integration/stream-ticket.test.ts`.
4. **F1 operator UI** (`apps/web/src/lib.ts`, `apps/web/vite.e2e.config.ts`,
   `apps/web/src/App.tsx`): the React app reads `import.meta.env.VITE_OPERATOR_TOKEN`
   (defined only in the e2e vite config); when present it sends
   `Authorization` + `X-MUN-View: omniscient` on every fetch, and the live
   stream effect exchanges the token for a ticket (EventSource cannot set
   headers) with reconnect-on-error refreshing the ticket. A build without the
   define FAILS CLOSED at bootstrap (`apps/web/src/main.tsx` operator-config
   gate, corrective revision §3.5): it renders a configuration error and
   never mounts a spectator/public workspace.
5. **Regression suite** `tests/integration/remediation-regressions.test.ts`
   (19 tests) replaces the deleted `tests/integration/known-defects.test.ts`.
   Covers: pause-vs-lease, lease-takeover fencing, late staged writes,
   stale control pointers, distinct coordinator owners, budget accounting,
   stop-flag clearing, open-trace-node fencing, active-attempt authority,
   parallel single-wins, append-only runtime events (byte-identical across
   reopen; step_committed payload keeps zero ranges; resolution_steps owns
   the range), SSE backlog >2000, listener disposal, export audience,
   create-run reservation lifecycle, run-scoped uniqueness constraints.
6. `tests/e2e/shell.spec.ts`: export-list fetches now send operator headers
   and poll for the async export command to land.
7. `tsconfig.json`: `"lib": ["ES2022", "ES2024.Promise", "DOM", "DOM.Iterable"]`
   added so `Promise.withResolvers` (required by repo lint rules) typechecks.
8. Server error handler logs the stack when `MUN_LOG_LEVEL=debug`
   (`[api error]` line) — useful for debugging, gated off by default.

## Problem 1 (RESOLVED) — `projectionVersionMatches` integrity check fails

**Fixed** in the Phase 0 generation commit (see git log): the projection generation is now part
of the normal moment-write contract.

- `SqliteStreamMomentRepository.upsert(moment, generation)` takes the
  generation explicitly (was hardcoded `0` for every write).
- `claimRebuild()` atomically claims the lease AND allocates the next
  generation (single `UPDATE … SET rebuild_in_progress=1,
  projection_generation=projection_generation+1 WHERE … AND
  rebuild_in_progress=0`; row ensured by `INSERT … ON CONFLICT DO NOTHING`).
- `releaseRebuild()` only clears `rebuild_in_progress` — no generation bump.
- `stream-projector.ts`: a private `write(moment)` wrapper resolves the
  active generation from `stream_projection_state` (0 before any rebuild) and
  passes it to `upsert`; all 8 moment-write sites go through it, so live
  writes after a rebuild inherit the rebuilt generation.
- `rebuild()` now performs claim + wipe + replay + offset advance + release
  inside ONE transaction; a refused (competing) claim returns
  `alreadyInProgress: true` without wiping or bumping.

Covered by `tests/integration/projection-generation.test.ts` (4 tests):
generation 0 before any rebuild, generation 1 everywhere after the first
rebuild (state + every moment), a live write after a rebuild still writes
generation 1, a second rebuild allocates generation 2 everywhere, and a
competing claim neither wipes nor advances the generation; `integrity(runId).projectionVersionMatches`
true after each stage.

`pnpm stream:verify` exits 0.

## Problem 2 (RESOLVED) — full e2e suite now green

Full suite `pnpm test:e2e -- --workers=1`: **52/52 pass in ~5 min** (the
operator-UI/ticket changes actually made the suite faster). One test was
fixed: `controls.spec.ts` "resume during a live worker is rejected (§20.2.7)"
still asserted the pre-Phase 0 behavior (resume of an unexpired-lease run
succeeds, 202 + PAUSED). Lease liveness is checked before the attempt
pointer, so an unexpired lease with no active attempt is a live worker:
resume is refused with HTTP 409 `run_worker_alive` and the run is untouched.
The test now asserts that rejection (the behavior its title promises; the
live-worker rejection itself is integration-covered in
`tests/integration/recovery.test.ts`).

## Notes / minor

- `apps/api/src/e2e.ts` sets `MUN_OPERATOR_TOKEN ??= 'e2e-operator-token'`;
  the vite e2e config defines `VITE_OPERATOR_TOKEN` with the same value.
- `packages/test-support/src/leased-advance.ts` (new): shared helper that
  acquires a real worker lease for engine-direct tests (the `'engine'`
  bypass is gone).
- Migrations 018/019 are new untracked files; migration tests cover fresh +
  v11-upgrade paths.
- e2e `helpers.ts` drives commands over the API; the UI learns about
  progress via the live stream, so the ticket flow is load-bearing for pbp
  updates (verified by "run_to_pause queues and stops at a pause boundary").

## Recommended next steps

1. Commit the generation fix (this handoff update + the two source files +
   the two tests) and push; Phase 0 gate is green.
2. Proceed to Phase 1 (migrations start at 020).

---

## Phase 1 status (session kernel) — DONE, pushed `d08b160`

- Caucus run phases are gone; the procedure runs as **committee sessions**.
  Run phase stays `session_execution` across all stages; the stage machine
  lives in `packages/application/src/sessions/moderated-caucus.ts`
  (opening → floor_window → recognition → speech → listener_batch →
  formal_point_window → point_response → … → closing) with pure plan/reduce
  handlers dispatched by `session-registry.ts`.
- Runs close into `motion_window`; `run_complete` + status `completed` are
  reached only after the **second** session closes
  (`SESSION_COMPLETION_BUDGET = 2` in `packages/domain/src/session.ts`).
- `migrations/020_add_committee_sessions.sql`: durable session rows +
  `one_open_session_per_run` partial unique index; commitStep applies
  session effects in-transaction with status guards (`changes !== 1` throws).
- `activity-executor.ts` `executePlan(ctx, plan, run)` is the activity
  executor for delegate/system activities with settle-activities barrier;
  `terminalAction` captures the full tool call.
- Web: `displayPhase(run, state)` renders `kind:stage`; clock, delegate
  status, diagnostics, roster all read `state.activeSession`.
- Tests: unit 82, integration 188 (incl. `session-kernel.test.ts` 5 tests),
  e2e 52, stream:verify/mock:smoke/scenario:validate/lint/build green.
  Baselines regenerated with run-identity normalization
  (`normalizeRunIdentities`: RUN_ID/RUN_HASH).
- e2e `helpers.ts` `completeRun` budget raised to 90 attempts (two-session
  runs are ~60 steps).
- Next: Phase 2 (migrations start at 021).

---

## Phase 2 status (generic motion system) — DONE, pushed

- Contracts: `MotionType`/`MotionInput` tagged union (4 kinds) +
  `MotionInputSchema`; `raise_motion` = union of complete objects
  (an `additionalProperties:false` intersection rejects variant fields —
  verified, don't reintroduce Intersect).
- `packages/domain/src/motions.ts`: per-kind validator registry
  (`MotionValidationContext` with scenario-configurable
  `ProcedureConfiguration` bounds + precedence), deterministic
  `orderMotions` (priority → duration key → submission; ties by
  `motion_order_tie_break` draw), canonical payload hashing, type-matched
  public event text.
- `migrations/021_add_generic_motions.sql` (motions_v2 + indexes); the
  migration runner backfills legacy `motions` rows with canonical JSON +
  sha256 inside the migration transaction (SQL can't hash).
- `MotionRepository` port + persistence impl (`insertMany`/`get`/
  `listValidForWindow`/`listMotions`); commitStep writes motions_v2.
- Reducer: generic motion window (PendingMotion effects with
  rulingCode/rulingSummary), precedence-based validation ordering, ballot
  opens `sessionFromPassedMotion` (moderated; other kinds throw
  `SessionKindNotImplementedError` explicitly).
- API: `GET /api/v2/runs/:runId/motions[/:motionId]` typed payloads.
- Web: motion cards enrich the public event with the v2 motion view —
  type-specific fields (duration/speaker/turns) + ruling line; rejected
  motions render a card too (`chair.motion_rejected` carries motionId).
- Scenario: `allowed_motions`/`allowed_motion` (legacy), `precedence`,
  `bounds` all optional with defaults matching the old chair bounds.
- Tests: unit 89 (motions validator/precedence suite), integration 192
  (incl. generic-motions.test.ts 4 tests), e2e 55 (motion card fields,
  ballot payload, invalid ruling), stream:verify/mock:smoke/lint/build.
- vitest.integration.config.ts caps forks at 3: 7 default forks starve the
  engine tests on this box (random timing flakes across baseline-contract,
  control-mode, mock-run); 3 forks = 3 consecutive full green runs.
- Next: Phase 3 (migrations start at 022).

---

## Phase 3 status (collaborative document foundation) — DONE, pushed

- `packages/domain/src/documents.ts`: document model (3 types, 8 statuses,
  4 edit modes), `editModeFor` phase-lock policy (frozen/read_only gates are
  backend-authoritative), status transitions (submitted→active only via
  revisable rejection), position-paper role prohibition, visibility scopes
  (position papers private by default).
- `packages/domain/src/document-operations.ts`: 9-operation model, per-op
  validation against the settlement base content, conflict model
  (maxCyclesPerTarget=2, retain_existing_text ties), deterministic
  `applyOperations` — mutating ops in settlement order, inserts grouped by
  anchor and id-sorted, so same-anchor adds are submission-order
  independent; canonical `operationHash` for duplicate suppression.
- `packages/application/src/document-settlement.ts`: pure settlement —
  batch-level gates (stale base revision, resolved duplicates), per-op
  validation, compatible-claims merge, bounded conflict cycles with
  closed_without_change termination.
- `packages/application/src/document-service.ts`: create, propose
  (staged+settled), submit (immutable candidate), Chair review
  (approve converts type + freezes + assigned_symbol; reject preserves the
  prior submission), roles, visibility. Lock gate runs BEFORE settlement so
  a locked document never produces a revision.
- Migration 022: documents, revisions (unique per doc), operations
  (attempt-scoped record_state), conflicts, locks, roles, comments;
  `primary_room_id` FK deferred to Phase 4.
- CommitEffects += documentCreates/OperationResults/RevisionCreates/
  ConflictChanges/LockChanges/RoleChanges/StatusChanges; commitStep applies
  them atomically (revision guard, status-transition guard, upsert of staged
  ops); abandonStaged/abandonAttemptRecords mark staged operation rows
  abandoned; tableRows exports the six document tables (revisions via join).
- API: GET /api/v2/runs/:runId/documents[/:documentId][/revisions[/:revision]]
  with private-scope enforcement (403 for public viewers).
- Tests: unit 115 (26 new: validation, merge, conflicts, cycle terminal,
  ordering, dup suppression, lock mapping, role prohibition, TypeBox
  schemas), integration 199 (7 new: abandon, one-revision, immutable
  submission, freeze, rejection preservation, visibility, export
  reconstruction), e2e 55/55, stream:verify, lint, build.
- Next: Phase 4 (migrations start at 024).

---

## Post-Phase-3 remediation status — DONE, pushed

Corrected residual Phase 1-2 procedure defects and closed the Phase 3
export/integration gaps on top of `4e082fd` (migration 022 untouched).

- **Motion-window isolation**: `resetMotionWindowState` clears the current-
  window fields at conference_reset -> motion_window and at
  session_execution:closing -> motion_window. Historical motions live in
  `motions_v2` only; prior-window motions can never re-enter ordering or
  ballots. Regressions: two-window isolation (incl. recovery after reopen)
  and empty-window fallback without motion reuse.
- **Explicit completion policy**: `SESSION_COMPLETION_BUDGET` removed;
  `procedure.completion.max_sessions` (null = never auto-complete, integer
  >= 1 = complete after that many closed sessions, else scenario error).
  smoke-paros + paros-2024 set `max_sessions: 2` to preserve bounded runs.
- **Capability rulings**: `session_kind_not_implemented` persisted ruling
  for valid-but-unimplemented session kinds (registered kinds from the
  session registry); `SessionKindNotImplementedError` is now unreachable in
  normal runs (defensive only).
- **Approved documents**: `DocumentRepository.listApprovedDraftResolutionIds`
  (approved + frozen + submitted pointers + approval step, ordered by id);
  the engine derives the set from one injected repository instance; the
  Phase-2 placeholder empty set is gone; `hasResolvedDuplicate` (declared
  but missing) implemented.
- **Precedence draw audit**: `motionSubmissionOrdinal` from the persisted
  motion-ID suffix; exact comparator semantics (duration ties resolve by
  submission order unless `deterministic_draw`); `draws: MotionOrderDraw[]`
  with one record per pick and unique persisted purposes
  `motion_order_tie_break_gNNN_pNNN`.
- **Backfill repair**: migration 021's fresh backfill joins runs and uses
  each row's own created_at; migration **023** repairs already-migrated
  databases by id match (native rows untouched). Phase 4 begins at 024.
- **Export convergence**: `tableRows` scopes all document children through
  `committee_documents`; `createExports` adds committee_session, motion_v2,
  and the seven committee_document_* record types (legacy records kept);
  record_state remains decisive for authoritativeness (staged/abandoned
  operations export non-authoritative). Acceptance tests operate on the
  generated export (revision reconstruction, manifest hashes, cross-run
  isolation, two-window procedure export).
- **Variant coverage**: `DeterministicMockAdapter` scripting via
  `motionByRosterPosition`; new `motion-matrix` scenario (4 delegates, all
  kinds, deterministic_draw precedence); full matrix runs through the
  normal motion-window path (moderated valid; unmoderated/COTW and
  approved-presentation ruled session_kind_not_implemented; missing doc ->
  document_not_approved; scenario-disabled -> motion_not_allowed).
- **Also fixed**: `sessionHistory` orders by id (ordinal-embedded) instead
  of created_at — wall-clock jumps could invert history order.
- Verification at the corrected head: lint 0, typecheck 0, unit 131,
  integration 211, e2e 55/55, build ok, stream:verify 8/8,
  scenario:validate 3 scenarios, mock:smoke completes. No CI workflows
  exist in the repository; results are local observations.
- Next: Phase 4 (migrations start at 024).
