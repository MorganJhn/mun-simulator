# Audit Remediation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve every confirmed finding in the 45-item audit without losing existing SQLite data or weakening rollback, authorization, and concurrency guarantees.

**Architecture:** Add forward-only migrations that encode ownership where the old schema relied on mutable run-global state. Central application/persistence APIs will expose branch, attempt, generation, and command identity explicitly; read models use those APIs rather than infer ownership from the latest committed step. Every repair has a focused regression fixture plus integration coverage for migrated populated databases.

**Tech Stack:** TypeScript, Vitest, Fastify, SQLite/better-sqlite3, pnpm.

## Global Constraints

- Use forward-only migrations only; existing databases must upgrade in place.
- Every production behavior change begins with a regression test that fails for the unpatched behavior.
- Preserve the user-declared exclusions from the audit; do not reopen them without new evidence.
- Treat Node >=22 as the full verification runtime; local Node 18 can run focused tests but not establish final compatibility.

---

### Task 1: Delegate run authorization (audit 32–35)

**Files:**
- Modify: `packages/application/src/visibility.ts`, `apps/api/src/server.ts`, `packages/application/src/index.ts`
- Test: `tests/unit/authorization.test.ts`, `tests/integration/route-security-matrix.test.ts`

- [x] Write a regression in the route matrix: a delegate with an active assignment only in run A receives 403 for run B's `/substreams` route.
- [x] Run the regression and verify it fails with HTTP 200.
- [x] Add `requireRunAccess(principal, runId)` and invoke it for every `securityClass:'delegate'` route containing `:runId`.
- [x] Run the route and unit authorization tests; verify the request returns 403 while the same-run grant remains authorized.
- [ ] Remove the residual public command audience from `executeCommand` or classify it as an export-only internal API; add a contract test proving no public application command execution exists.

### Task 2: Persist source provenance exactly (audit 36–37)

**Files:**
- Modify: `packages/persistence/src/run-repository.ts`, relevant scenario source types if needed
- Test: `tests/integration/source-provenance.test.ts` (create), `tests/unit/scenario-contract.test.ts`

- [ ] Write an integration scenario fixture with overlap and astral Unicode; create a run, read `source_chunks`, and assert `source.text.slice(start_offset,end_offset) === text` for every persisted row.
- [ ] Run it and verify it fails because run creation reconstructs offsets cumulatively.
- [ ] Persist `chunk.startOffset` and `chunk.endOffset` directly in `RunRepository.createRun()`.
- [ ] Run the integration and chunker unit tests; verify all persisted offsets remain source-exact.

### Task 3: Atomic extension registration and routed provider viability (audit 38–39)

**Files:**
- Modify: `packages/extensions/src/registry.ts`, `packages/application/src/provider-configuration.ts`, `packages/application/src/run-lifecycle.ts`
- Test: `tests/unit/extension-registry.test.ts`, `tests/integration/run-preflight.test.ts`

- [ ] Add a failed-registration-then-corrected-registration test for a setting ID.
- [ ] Run it and verify the corrected registration fails due to a poisoned global ID.
- [ ] Validate setting-specific constraints before reserving its global ID.
- [ ] Add a run-preflight test whose routed delegation profile is constructible but fails a required capability probe.
- [ ] Make run creation probe/reuse each distinct effective routed provider configuration and reject incomplete capabilities before persistence.
- [ ] Run both focused suites.

### Task 4: Canonical command reservations (audit 20–23)

**Files:**
- Create: forward migration after `072_command_reservations.sql`
- Modify: `packages/persistence/src/command-reservation-repository.ts`, `packages/persistence/src/control-repository.ts`, `packages/persistence/src/index.ts`, `apps/api/src/server.ts`, `packages/application/src/run-lifecycle.ts`
- Test: `tests/integration/idempotency.test.ts`, `tests/integration/command-retry.test.ts`, `tests/integration/migrations.test.ts`, `tests/unit/command-reservation.test.ts`

- [ ] Write failing tests proving a command key cannot replay across a different run/type and that an empty request hash cannot complete a command.
- [ ] Run them and observe unsafe replay/empty-hash behavior.
- [ ] Replace ordinary `application_commands` admission with `command_reservations`; require immutable `(run_id, command_type, request_hash)` on all reserves, takeovers, and completions.
- [ ] Migrate legacy command rows with their real request hashes or mark ambiguous records non-replayable; remove the architectural claim until this is true.
- [ ] Run command, migration, and concurrency tests.

### Task 5: Branch-owned live state and out-of-step facts (audit 1–3, 10–12)

**Files:**
- Create: forward ownership migration(s)
- Modify: `packages/persistence/src/substream-repository.ts`, `packages/persistence/src/participation-repository.ts`, `packages/persistence/src/visible-lineage.ts`, `packages/persistence/src/event-repository.ts`, `packages/application/src/stream-projector.ts`, owning application services
- Test: create focused branch rollback fixtures under `tests/integration/`

- [ ] Write rollback tests for a room/runtime/budget changed on branch A after checkpoint C, an attempt-owned participation window, an out-of-step human note, and an uncommitted event on ancestor A after C.
- [ ] Run the fixtures and verify child B incorrectly observes the A-only state.
- [ ] Add explicit `branch_id` plus required step/attempt position to each branch-sensitive new write; represent mutable room/runtime/budget/presence state by branch head/version rather than overwriting a run-global row.
- [ ] Make visible-lineage joins use `LEFT JOIN` only for documented legacy rows and fail closed for new ownership APIs.
- [ ] Fence uncommitted branch events by their attempt/branch position against ancestor fork cutoffs; reject branch-sensitive writes without an owner instead of defaulting global.
- [ ] Run rollback fixtures plus room, participation, and stream tests.

### Task 6: Branch-safe documents and projection effects (audit 4–9, 13–19)

**Files:**
- Create: forward migrations for conflict heads/transitions, batch allocation, effect generation, and migration repair
- Modify: `packages/persistence/src/repositories.ts`, `packages/persistence/src/integrity-verifier.ts`, `packages/application/src/document-service.ts`, `packages/application/src/delegate-control-service.ts`, `packages/application/src/execution/tool-loop.ts`, `packages/application/src/stream-projector.ts`
- Test: `tests/integration/timeline-document-divergence.test.ts`, `tests/integration/document-revision-allocator.test.ts`, `tests/integration/projection-effects.test.ts`, `tests/integration/migrations.test.ts`, new conflict/contribution fixtures

- [ ] Add failing branch fixtures for conflict resolution divergence, abandoned-operation duplicate suppression, contribution reads, A-only documents on active B, and stale effects after rebuild.
- [ ] Run and confirm active views/effects retain abandoned branch state.
- [ ] Store conflict state as immutable branch transitions or branch heads; include document and branch semantic identity in conflict IDs.
- [ ] Scope operations/contributions/duplicates to active lineage; allocate batch IDs atomically; return the allocated document revision through every tool result.
- [ ] Add `projection_generation` to effect identity and write `none` effects for skipped invisible events.
- [ ] Repair migration 068 only when document creation is visible on the target active lineage; seed historical heads from valid branch evidence.
- [ ] Expand document-head and identity-sequence integrity checks to every mutable field and allocator namespace.
- [ ] Run all document/projection/migration/integrity fixtures.

### Task 7: Durable pause controls and preparation consumption (audit 24–31)

**Files:**
- Create: forward migration for `consumed_attempt_id`
- Modify: `packages/application/src/index.ts`, `apps/api/src/routes/v2.ts`, `packages/application/src/execution/participation-execution.ts`, `packages/application/src/simulation-engine.ts`, `packages/application/src/step-committer.ts`, `packages/persistence/src/preparation-repository.ts`, `packages/persistence/src/control-repository.ts`
- Test: `tests/integration/delegate-pause-durable.test.ts`, `tests/integration/attempt-terminalization.test.ts`, new commit-race fixtures

- [ ] Write tests for real per-delegate pause/continue API flow, coordinator wake after continue, a pause placed between provider return and commit, an unrelated provider error concurrent with pause, and restoration of only interventions consumed by the abandoned attempt.
- [ ] Run and confirm current polling/catch/requeue behavior fails each condition.
- [ ] Add an operator control surface that exposes `delegate_paused` distinctly; use a typed owned pause cancellation reason and assert control revision/state synchronously in the commit fence.
- [ ] Persist intervention consumption attempt ownership and restore only rows consumed by that attempt.
- [ ] Cover assisted suggestion work explicitly according to the approved pause semantics.
- [ ] Run pause, preparation, and execution classification tests.

### Task 8: Integrity, documentation, checker, and completion evidence (audit 40–45)

**Files:**
- Modify: `docs/architecture-invariants.md`, `scripts/check-architecture.mjs`, `tests/integration/migrations.test.ts`, `tests/integration/*` fixture families
- Test: `scripts/check-architecture.test.mjs`, migration/integrity tests, full typecheck/lint/test suite

- [ ] Add populated-era migration fixtures for every branch-sensitive family: A-only documents, conflict divergence, allocators, rooms, participation, effects, and reservation takeover.
- [ ] Replace non-existent enforcement references with actual files and phrase invariants only when their implementation/tests prove them.
- [ ] Narrow checker allowlists and add semantic ownership API checks where syntactic SQL matching cannot prove correctness.
- [ ] Run architecture checker, migration/integrity suites, `pnpm lint`, `pnpm typecheck`, and the full test suite under Node >=22.
- [ ] Query current-HEAD CI and attach the independent result to the final audit; a missing status remains a verification gap, not a pass.
