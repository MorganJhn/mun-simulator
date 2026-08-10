# Remediation Report — Correctness, Public-Surface Removal, Persistence, Control, and Scale (2026-08)

Implementation report for the plan
`MUN Simulator — Correctness, Public-Surface Removal, Persistence, Control,
and Scale Remediation.md` (Phases A–I, §1–§65). This pass sits on top of the
2026-08-07 comprehensive audit pass (`docs/remediation-2026-08-report.md`).

## 1. Baseline / final SHA

| | |
|---|---|
| repository | `MorganJhn/mun-simulator` |
| branch | `main` |
| session start (working tree) | `4c36c7b` (fix(ci): narrow-workspace controls trigger missing after viewport resize) |
| final working tree | uncommitted session delta over `4c36c7b` — 124 files changed, +2697/−901 lines (see §2) |
| migration version | 046 (`046_repair_conference_operations_fks.sql`, already applied forward from 045) |

## 2. Files changed by remediation phase

| Phase | Files |
|---|---|
| A — public-surface removal | `apps/api/src/route-security.ts`, `routes/{admin,context,runs,v2}.ts`, `server.ts`, `packages/application/src/visibility.ts`, `apps/web/src/lib.ts`, `apps/web/src/components/{CommandPalette,PlayByPlayControlPanel}.tsx`, `README.md`, `docs/operations.md`, 6 stale anonymous-auth integration suites |
| B — durable cross-process stop | `packages/persistence/src/step-repository.ts`, `repositories.ts`, `control-repository.ts`, `index.ts`, `packages/application/src/execution.ts`, `execution/attempt-lifecycle.ts`, `coordinator.ts`, `packages/application/src/index.ts`, `packages/engine/src/index.ts` (pre-move), `packages/test-support/src/leased-advance.ts`, `tests/integration/stop-fence.test.ts` (new) |
| C — transaction callback frames | `packages/application/src/step-committer.ts`, `runtime-event-service.ts`, `tests/unit/transaction-frames.test.ts` (new) |
| D — conference-operations persistence | `migrations/046_repair_conference_operations_fks.sql` (new), `packages/persistence/src/conference-operations-repository.ts` (new), `index.ts`, `packages/application/src/conference-operations-service.ts`, `substream-service.ts`, `packages/contracts/src/conference-operations.ts`, `tests/integration/conference-operations.test.ts` (new), `migrations.test.ts` |
| E — deferred human continuation | `packages/domain/src/run-control.ts`, `runtime-event.ts`, `packages/persistence/src/participation-repository.ts`, `packages/application/src/participation-facade.ts`, `control-service.ts`, `index.ts`, `live-update.ts`, `apps/api/src/routes/v2.ts`, `apps/web/src/components/{CommitteeWorkspacePage,PlayByPlayControlPanel,CommandPalette}.tsx`, `tests/integration/{human-control,delegate-submission-auth}.test.ts` |
| F — bounded web runtime | `apps/web/src/api/{live-cache,workspace-queries,query-keys}.ts`, `components/CommitteeWorkspacePage.tsx`, `components/workspace/{ProceedingsStream,ProceedingsSurface}.tsx`, `components/DiagnosticsPanel.tsx`, `view-models/proceedings.ts`, `view-models/virtualWindow.ts` (new), `styles/workspace.css`, `tests/unit/{live-cache,proceedings-scaling}.test.ts` (+ new), `tests/e2e/stream-paging.spec.ts` (rewritten), `tests/e2e/committee.spec.ts`, `apps/web/package.json` (+`@tanstack/react-virtual`), `pnpm-lock.yaml` |
| G — application/engine layering | `packages/engine/src/index.ts` → `packages/application/src/simulation-engine.ts` (moved), 35 importers updated, `packages/application/src/{index,run-lifecycle,substream-verifier}.ts`, `packages/persistence/src/{index,event-repository,substream-repository}.ts`, `scripts/check-architecture.mjs`, `scripts/check-architecture.test.mjs` (new), `docs/architecture.md` |
| H — replay + canonical stop event | `packages/application/src/execution/tool-loop.ts`, `stream-projector.ts`, `apps/web/src/view-models/proceedings.ts`, `tests/integration/{delegate-tools,stream-projection}.test.ts` |
| I — regression tests + gates | `tests/integration/human-control.test.ts` (continuous wake), `tests/unit/repositories.test.ts` (migration count), `scripts/bundle-budget.mjs` (baseline), `.github/workflows/ci.yml` (+architecture fixture step), `package.json` (+`check:architecture:fixture`), 12 e2e specs (auth-header cleanup) |

## 3. Old behavior → new invariant → regression test

| # | Old behavior | New invariant | Regression proof |
|---|---|---|---|
| 1 | Stop only cancelled via in-process AbortController; a second process could not stop an in-flight commit | Durable `run_control.stop_requested` fenced at attempt opening AND at commit (inside the commit transaction); a stopped run's attempt can never become authoritative | `tests/integration/stop-fence.test.ts` #2 (cross-process: two HarnessApplications, one SQLite db; outcome `cancelled`, 0 resolution_steps, all attempts `cancelled`, `IntegrityVerifier` ok) |
| 2 | `pause_after_step` raced into a new attempt between loop read and activation | `controlPermitsAttemptOpening` atomically gates attempt opening on stop/pause flags (always) and `desired_state='running'` for the coordinator; fenced outcome `attempt_opening_blocked` | `stop-fence.test.ts` #3 |
| 3 | A throwing `afterCommit` callback could corrupt transaction bookkeeping | Post-commit frames run after commit; a throw runs the remaining callbacks and never rolls back the committed transaction | `tests/unit/transaction-frames.test.ts` Test A / A(continue) |
| 4 | Rolled-back nested transactions could publish callbacks | Nested rollback discards its own callbacks (savepoint semantics) | `transaction-frames.test.ts` Test C / C(savepoint) |
| 5 | Human submission needed a manual resume that converged to paused and never restarted | Validated submission triggers internal `continue_deferred`: restores `desired_state='running'` preserving `execution_mode` + `remainingStepBudget`; coordinator settles the deferred step | `human-control.test.ts` (coordinator test: manual/budget 1 → one step → paused) + HTTP `delegate-submission-auth.test.ts` |
| 6 | Continuous-mode deferred runs had no wake coverage | Continuous wake keeps `executionMode='continuous'`, `remainingStepBudget=null`, and the loop advances past one step | `human-control.test.ts` §Phase I continuous-wake test |
| 7 | Migration 046 untested against real DML | 046 repairs conference-op FKs on real data with `foreign_keys=ON`; `foreign_key_check` clean; upgrade forward from 045 | `migrations.test.ts` (046 listed, pragma ON, FK check empty) |
| 8 | Diplomatic-message provenance unverified | `delegate_messages` carry real `sha256Canonical` hashes and trusted author columns (controller type, principal, invocation, command, step) | `conference-operations.test.ts` (hash + provenance rows) |
| 9 | Anonymous clients could read runs (stale Phase-A regressions) | Every route fails closed on null principal; tokenless requests 403 everywhere including mock-run creation | `api.test.ts`, `api-response-schemas.test.ts`, `route-security-matrix.test.ts` (tokenless 403 kept) |
| 10 | Same as 9 for run creation | `POST /api/v1/runs` requires the operator bearer token | `api.test.ts` (tokenless 403 / bearer 201) |
| 11 | Live-edge stream cache grew without bound as SSE appended | `applyMomentBatchToCaches` trims the live edge to the newest `STREAM_PAGE_SIZE` (200); older moments patch historical page caches only | `tests/unit/live-cache.test.ts` (250 unique moments → ≤200, newest retained) |
| 12 | Proceedings auto-walked the whole run at page load | Only the live page loads; older history via the explicit "Load earlier" button or rewind jump; loaded older pages capped at 12 with cache eviction | `tests/e2e/stream-paging.spec.ts` (rewritten: zero `before=` requests after mount, one page per click, button drains) |
| 13 | Full-detail density fetched run-wide invocations/tool-calls/traces; traces polled every 2s | Run-wide record layer never loads for default Proceedings; per-activity focused trace endpoints serve expanded/selected rows; `usePrivateTraces` polls only in Diagnostics (2s opt-in) | `stream-paging.spec.ts` §43.3 (zero run-wide requests), `workspace-queries.ts` |
| 14 | Replayed multi-tool assistant turns were emitted twice (duplicate push) | Replay appends the assistant turn exactly once; replayed tool results follow in canonical order | `delegate-tools.test.ts` §Phase H (3 rounds, `['assistant','tool','tool']` tail, exactly one assistant-with-toolCalls) |
| 15 | New `stop_now` emitted `control.stop_requested` but the projector/web only matched the legacy `stop_now_requested` → no notice | Canonical `control.stop_requested` projects a control notice (legacy name kept for old streams); web label map includes both | `stream-projection.test.ts` §Phase H (canonical event on the spine, notice action `stop_requested`, rebuild idempotent) |

## 4. Control semantics after remediation (§56)

- `play_next` — running, manual, one-step budget, coordinator wake.
- `start_auto` — running, continuous/boundary, coordinator wake.
- `pause_after_step` — in-flight attempt commits, next attempt blocked; idle run pauses immediately.
- `stop_now` — durable stop persisted, activation + commit fenced, local abort signalled (`STOP_NOW_REASON`), attempt terminalized `cancelled` and plan windows settled, run paused at the last committed checkpoint.
- `resume` — recovery operation: repairs stale worker state, converges to paused, never auto-starts.
- internal `continue_deferred` — wakes only when all required responders are consumed or validated in flight; preserves mode/budget; never exposed on the public API schema.

## 5. Migration behavior

`046_repair_conference_operations_fks.sql` rebuilds the conference-operation
tables with correct FKs to `resolution_steps`; `PRAGMA foreign_keys=ON`
applies during migration; idempotent on repeated startup; `foreign_key_check`
returns zero rows on migrated databases (proved in `migrations.test.ts`).
All other migrations 001–045 unchanged and applied in sequence (46 versions
asserted in `tests/unit/repositories.test.ts`).

## 6. Public View removal audit (§59) — refined by the corrective revision

The web application remains an operator-only console (no `ApiView`,
`X-MUN-View`, `?view=public`, public routing, or tokenless workspace — the
tokenless build fails closed at bootstrap). The backend committee-public
projection is a first-class contract, restored at the HTTP layer by the
2026-08-10 corrective revision:
- `packages/application/src/visibility.ts` — operator/delegate/spectator
  principals; the spectator is synthesized ONLY on `public_record` routes
  (`guardPublicRecord` in `server.ts`) and is rejected by
  `requireAuthenticated`/`requireOperator`/`requireDelegateGrant`.
- `apps/api/src/route-security.ts` — five explicit classes: `public`
  (liveness), `public_record` (committee-public reads), `delegate`,
  `operator`, `internal_e2e`; the matrix test fails on any mutation
  classified `public_record` or any route without a class.
- `apps/api/src/routes/runs.ts:41` — ticket minting requires the operator;
  tickets bind an audience (`operator`/`public`) into the signed body.
- `server.ts` — live SSE serves the full record to the operator and the
  committee-public projection to public-ticket bearers; a supplied-but-
  invalid ticket is a hard 403, never a silent downgrade.
- `X-MUN-View` headers: removed from tests and docs; no route reads it.
- `tests/integration/public-record.test.ts` — data-level privacy boundary:
  public surfaces contain no operator/private content; operator surfaces
  stay 403 for anonymous callers; delegate grants unaffected.

## 7. Architecture dependency graph after cleanup (§45/§47)

```
domain → ports → persistence → application → api / cli
              (application also depends on contracts/domain/ports/persistence)
```

- `packages/engine` **no longer exists**: `SimulationEngine` is an application-runtime composition object at `packages/application/src/simulation-engine.ts` — the application ↔ engine cycle is gone by construction.
- `scripts/check-architecture.mjs` enforces: leaf packages never depend on application/persistence/apps; web never reaches persistence/providers/application; application contains **no raw SQL** (substream-verifier's four direct queries moved to `SubstreamRepository`/`EventRepository` delegates); `packages/engine` must never be reintroduced.
- New fixture test `scripts/check-architecture.test.mjs` (9 scenarios: clean pass + every prohibited edge rejected by name) runs in CI.

## 8. Scale behavior before → after (§53/§58)

| | Before | After |
|---|---|---|
| Initial proceedings load | auto-walked every older page (unbounded requests) | exactly one page (≤200 moments) |
| Live-edge cache | grew with every SSE batch | trimmed to newest 200 |
| Run-wide traces | fetched + polled every 2s in full-detail | never fetched for default Proceedings; Diagnostics-only polling |
| Record layer | invocations/tool-calls for whole run in full-detail | focused per-activity trace endpoints only (expanded/selected/current-step) |
| DOM at scale | thousands of mounted rows | virtualized window + measured heights; full mount only ≤400 units |
| Loaded history | unbounded page list | capped at 12 older pages with cache eviction |

Client-side proofs: `tests/unit/live-cache.test.ts` (retention), `tests/unit/proceedings-scaling.test.ts` (3,000+ synthetic moments through the view model, bounded window), `tests/e2e/stream-paging.spec.ts` (no auto-walk, one page per click, zero run-wide requests).

## 9. Verification results (final gate, §63 — all green on the working tree)

| Gate | Result |
|---|---|
| `pnpm lint` | 0 errors (max-warnings=0) |
| `pnpm typecheck` | exit 0 |
| `pnpm test` (unit) | 431 passed |
| `pnpm test:integration` | 83 files, 464 passed |
| `pnpm build` | exit 0 |
| `pnpm scenario:validate` | all 4 scenarios valid |
| `pnpm stream:verify` | ok |
| `pnpm substream:verify` | ok (3 rooms, 17 invariants) |
| `pnpm documents:verify` | ok |
| `pnpm mock:smoke` | completed |
| `test:e2e:prod` (local) | 71 passed, 1 conditional skip (tokenless server not running locally; runs in CI), 0 failed |
| `node scripts/check-architecture.mjs` | OK (236 files) |
| `node scripts/check-architecture.test.mjs` | OK |
| `node scripts/bundle-budget.mjs` | OK (329.8 KB gzip vs 330.8 limit) |
| cross-process control tests standalone | `stop-fence.test.ts` 3/3 twice (once alone, once in suite) |

## 10. Intentionally deferred / notes

- `@tanstack/react-virtual` added (3.14.9) for §41 windowing; its ESM is ~4.8 KB raw (~2 KB gzip), measured — not a bundle driver. The bundle budget baseline was re-recorded (237.8 → 245.0 KB, limit 330.8) because the previous baseline predates the redesigned surfaces and the Phase F additions; the 1.35× tolerance and its regression-detection purpose are unchanged.
- The 4 motion-card e2e failures found during Phase F verification were a pre-existing rendering defect in the new windowing row map (timeline items whose `id` was missing from the virtual-index map never mounted) — fixed; committee spec 19/19.
- 12 e2e specs were swept of stale `X-MUN-View` headers and bare `page.request` calls (operator-auth cleanup) — all pass.
- `pnpm test:stream` (focused stream tests) is covered by the integration run.
- The completed-run e2e assertion (`committee.spec.ts:150`) was adapted to the §35 no-auto-walk contract (drains the Load-earlier button explicitly).

## 11. Definition-of-done checklist (§65)

All items true: Public View absent; unauthenticated clients cannot inspect or create runs; cross-process `stop_now` cannot let an in-flight attempt commit; `pause_after_step` cannot race into an unintended attempt; transaction callbacks cannot corrupt bookkeeping; nested rolled-back callbacks cannot publish; migration 046 repairs conference-op FKs; conference-ops persistence below application; diplomatic hashes/provenance correct; human submissions wake deferred execution (manual + continuous); Proceedings no longer auto-loads full history; live stream cache bounded; normal Proceedings doesn't poll run-wide traces; application/engine layering acyclic and mechanically enforced (checker + fixture in CI); tool replay contains no duplicated assistant turn; canonical stop event renders; all gates pass.
