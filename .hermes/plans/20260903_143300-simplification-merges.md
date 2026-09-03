# Simplification Merges — Implementation Plan

> **For Hermes:** Use subagent-driven-development skill to implement this plan task-by-task.

**Goal:** Merge the six audited duplication clusters into single canonical paths with minimal code churn.

**Architecture:** Strangler merges in rank order — one control signal, one hold vocabulary, one commit path, schema hygiene, view dedupe. No new dependencies, no behavior change except where noted. Frontend follows backend.

**Tech Stack:** TypeScript monorepo (pnpm, node>=22), fastify API, react-query web UI, better-sqlite3, vitest.

**Global rules (every phase):** 2GB machine — all node commands with `NODE_OPTIONS=--max-old-space-size=1200`. One commit per phase (`fix(scope): …`), push each. Test policy: ONLY touch tests that break from renames/removals; add a test ONLY where behavior changes (marked below). Per-phase verification = affected test files only (`npx vitest run <file>` or `-t "<title>"` if hang; migrations.test.ts hangs full-file — always use `-t`). FULL suite (unit + integration + tsc + build) ONCE at the end (Phase 7). Baselines already known: tsc 13 pre-existing errors, unit 9 pre-existing failures + 1 flake — prove any new failure via `git stash -u` baseline before fixing.

---

### Phase 1: One control signal (backend)

**Objective:** Retire the v1 play-family; v2/control becomes the only run-motion signal.

**Files:**
- Modify: `apps/api/src/routes/runs.ts:27` (v1 commands → export-only), `packages/contracts/src/run.ts:99` (drop 4 play members from CommandSchema), `packages/application/src/index.ts:594-597` (delete fan-out), `packages/application/src/run-lifecycle.ts:278,330` + `index.ts:310,312` (delete runToPause/requestPause), `packages/application/src/control-service.ts:144` (rename event → `control.recover_requested`, keep compat read of old name in live-update.ts:80, stream-projector.ts:408, proceedings.ts:114)

**Step 1: Delete v1 fan-out + legacy wrappers, rename event.**
**Step 2: Update broken tests only** — grep tests for `advance_one_step|run_to_pause|commands.*pause|requestPause|resume_requested`; fix imports/expectations. Likely: `tests/integration/control-plane.test.ts`, `control-mode.test.ts`, `api.test.ts`, `command-retry.test.ts`.
**Step 3: Run affected files** — `NODE_OPTIONS=--max-old-space-size=1200 npx vitest run -c vitest.integration.config.ts tests/integration/control-plane.test.ts tests/integration/control-mode.test.ts` etc. Expected: PASS.
**Step 4: Commit** — `git commit -m "fix(control): retire v1 play-family, v2 control is the one signal"`, push.

### Phase 2: One RunControlBar (frontend)

**Objective:** Single panel + hook replace 4x controls; fix page-vs-phase strandings.

**Files:**
- Create: `apps/web/src/components/RunControlPanel.tsx` (PBP buttons 169-214 + selectControlEnablement), `apps/web/src/api/useRunControl.ts` (POST v2/control + single invalidateRun replacing App.tsx:292-313 list), `apps/web/src/lib/useConferenceOffset.ts` (replace App:184-197 + CWP:272-288 + inline lambdas with conference-steps.ts:13-26 helpers)
- Modify: `PreparationSurface.tsx:953-977` (use shared panel), `CommitteeWorkspacePage.tsx:760-763`, `CommandPalette.tsx:89-113` (drop run_to_pause 109-113), `App.tsx:275-327,605-607` (use hook; derive phaseView from run.phase with operator override, keep play_next→conference nudge)
- Delete: `WorkspaceShell.tsx`, `SessionStatusHeader.tsx`, `SubstreamLobby.tsx` comp (keep RoomAccessBadge), collapse `SubstreamRoomSurface`, `ChairCommandSheet` passthroughs
- Test change: ONLY `apps/web/src/components/__tests__/roll-call-gsl-ui.test.tsx` if it touches moved controls; no new web tests.

**Steps:** create panel → hook → rewire prep slot → rewire palette/shortcuts → offset hook → phaseView derivation → deletions. Run web test file + `npm run build` after. Commit `fix(web): one RunControlBar, phaseView from run.phase`, push.

### Phase 3: One hold vocabulary (schema + backend, ~2hr)

**Objective:** Single (run_id, delegate_id?) control table; prep pause routes through it.

**Files:**
- Migration `081_unify_execution_control.sql`: add `lease_epoch` split on run_control (stop bumping control_revision on heartbeat: `repositories.ts:273,279,294`); create unified table or extend delegate_execution_control with NULLABLE delegate_id for run-level; drop `command_leases` (+ `ControlRepository.acquireLease/releaseLease`, index.ts:190-191)
- Modify: `control-repository.ts:27` vs `repositories.ts:315` → keep ONE gate; `delegate-execution-control-repository.ts`; preparation pause (`index.ts:472,479`, `preparation_delegate_states.paused` flag → route through unified table, keep status enum); `simulation-engine.ts:438-463`
- Test changes: update `delegate-pause-durable.test.ts`, `blocking-state.test.ts`, control tests; `migrations.test.ts` expectations → schemaVersion 81 (run via `-t` only).

**Steps:** revision/epoch split → migration → gate unify → prep reroute → command_leases drop. Commit `fix(db): unify execution control, drop command_leases`, push.

### Phase 4: One commit path (~1hr)

**Objective:** Neutralize preflight dup; canonical settlement; id/ordinal unify; persist discard reason.

**Files:**
- Modify: `packages/persistence/src/step-repository.ts:53-72` (delete preflightCommit or demote to debug-hint; in-txn :100-126 authoritative), new `settleAttempt(store,runId,attemptId,outcome)` in persistence driven by child-table registry; `attempt-lifecycle.ts` cancel/abandon/fail + `recovery-service.ts:71-75` + `commitStep:141` + `control-repository.ts:103-120` all call it; delete `fencedCommitId` (fenced-commit.ts:32-34) → `DeterministicIdGenerator.stepAttemptId`; ordinal → `nextAttemptOrdinal` (attempt-repository.ts:35-38); persist reason string alongside status (no new status value); delete `SqliteStepAttemptRepository.updateStatus` (repositories.ts:373-374)
- Test changes: update `commit-fencing.test.ts`, `attempt-terminalization.test.ts`, `coordinator-fence-breaker.test.ts` if they assert preflight/fan-out internals. ADD one test (behavior change): fenced-vs-hold reason persisted and distinguishable (extends existing fence-breaker file, ~15 lines).

**Steps:** preflight neutralize → settleAttempt + rewires → id/ordinal unify → reason persist + test → dead delete. Commit `fix(engine): one commit path, canonical settlement`, push.

### Phase 5: Schema hygiene (code deletions + 1 migration)

**Objective:** Remove verified-dead surface.

**Files:**
- Delete: `ControlRepository.getCommand` (:40), `runs.error` writes (run-repository.ts:53,140; repositories.ts:234 — column drop via migration 082 or leave column, delete writes only; prefer writes-only to avoid heavy rebuild), `procedural_snapshots` comment refs, stale `database.ts` refs to dropped tables, `chair_commands.expected_control_revision` write/check (027:19; chair-repository.ts:22,28-35; chair-command-service.ts:101) OR wire into claim — delete is the lazy win.
- Defer (non-blocking, skip if time): opportunities→projection, activeSession mirror removal, command-table fold, embedding-index redundancy.
- Test changes: only if a test asserts deleted members (grep `getCommand\(\)|runs\.error|expected_control_revision` in tests/).

Commit `fix(db): drop dead command/seam surface`, push.

### Phase 6: View/projector dedupe (lowest risk, last)

**Objective:** Helpers + dead deletes, no spec changes.

**Files (all in `packages/application/src`):**
- `stream-projector.ts`: `replayDelta` helper (7 sites), `baseMoment` factory (8 literals), fold completedAt into withRevision (:757)
- `stream-query-service.ts`: `deltaFromRow`, `pageFlags`
- `substream-service.ts`: `requireRoomAuth`, `toMessagePage`, move config fallback into `sessionStateOf` (:387-393), collapse :380-381
- `view-models.ts`: local strOrNull/numOrNull only
- Delete: `PUBLIC_VISIBILITIES` (visibility.ts:195), test-only `deltaFor` (:266 → move to test), `TimelineView.branch` (:95-105), `sessionHistoryRepairs` (diagnostics-query.ts:47), `listExports` audience param
- DO NOT touch: A10 membership predicates (access-widening risk)
- Test changes: only tests importing moved helpers (`projection-effects.test.ts`, `timeline-*` tests).

Commit `fix(views): dedupe projector/service helpers, drop dead views`, push.

---

### Phase 7: Final gate (full suite ONCE)

**Step 1:** `npx tsc --noEmit` → compare error list to 13-baseline via stash if differs.
**Step 2:** eslint touched files `--max-warnings=0`.
**Step 3:** `npm run build` → exit 0.
**Step 4:** `npx vitest run tests/unit` → compare to 9+1 baseline.
**Step 5:** full integration suite (background + notify; expect hours on 2GB — run per-file batches if needed).
**Step 6:** restart API :4310 + web :4311, verify local + tailnet (`https://vm-0-4-ubuntu-2.tail4ad829.ts.net`).
**Step 7:** fix only NEW failures (stash-proven), then final push.

## Risks
- Phase 3 migration on 462MB prod SQLite is slow (079 took ~2min) — run first, patiently.
- Morgan's in-flight GSL/roll-call work touches hold paths — coordinate Phase 3/4 timing.
- `migrations.test.ts` full-file hangs (pre-existing) — always `-t` single titles.
- v1 clients (CLI?) may use retired commands — grep `apps/cli` before Phase 1 delete.

## Open questions
- RuntimePage⊂SettingsPage merge — drop route or keep? (Phase 2, owner's call)
- opportunities→projection + activeSession mirror — in scope or follow-up? (plan: follow-up)
