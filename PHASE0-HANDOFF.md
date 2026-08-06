# Phase 0 Remediation Gate — Handoff for GPT Sol

Branch `main`, one uncommitted Phase 0 change set on top of `f0737d5`.
This document lists what is done, what is verified, and the open problems
that need debugging.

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
- `pnpm test:integration` — 29 files, 179 tests (includes the new
  `remediation-regressions.test.ts` 19-test matrix and `stream-ticket.test.ts`)
- `pnpm build` — clean
- `pnpm scenario:validate` — both scenarios valid
- `pnpm mock:smoke` — run completes, exports written
- e2e (`pnpm playwright test tests/e2e/shell.spec.ts tests/e2e/inspector.spec.ts --workers=1`)
  — 15/15 pass in ~1.3 min
- `pnpm stream:verify` — **FAILS, see Problem 1**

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
   define ships a public-viewer UI.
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

## Problem 1 (BLOCKING) — `projectionVersionMatches` integrity check fails

**Symptom**: `pnpm stream:verify` exits 5 with:

```
"check": "integrity checks", "ok": false, "detail": "projectionVersionMatches"
```

All other verify checks pass (1181 events, rebuild equivalence ok, etc.).

**Root cause** (reproduced in a scratch test before removal): after
`rebuildProjection` the projector state row says generation 1 while the
moments still carry generation 0:

```
state after:  [{"pn":"committee-stream-v1","v":2,"g":1}]
moments after:[{"v":2,"g":0,"n":120}]
```

Integrity check (`packages/persistence/src/index.ts`, ~line 327):
`moments.every(row => row.v === state.projection_version && row.g === state.projection_generation)`
→ fails.

Mechanism: `SqliteStreamMoments.claimRebuild` (packages/persistence/src/repositories.ts
~line 450) bumps `stream_projection_state.projection_generation + 1`, but the
moment upsert writes `projection_generation` from a value that is not the
bumped state generation (look at the `upsertMoment` callers in
`packages/application/src/stream-projector.ts` — the generation passed in
appears to be 0 or stale). Either the upsert must write the current state
generation, or the rebuild must stamp all moments to the new generation after
replay. Note the live projection path (~line 67/86, `setProjectionState` with
`PROJECTION_VERSION`) has the same shape — check whether live-written moments
also disagree with the state generation after a bump.

Reproduction (deterministic):
```
pnpm stream:verify        # exits 5, prints the failing check
```
or, in a test: full mock run → `app.rebuildProjection(runId)` →
`app.integrity(runId)` → `projectionVersionMatches` false.

## Problem 2 (VERIFICATION GAP) — full e2e suite not yet run green

Only `shell.spec.ts` + `inspector.spec.ts` are verified (15/15). The full
suite (`pnpm test:e2e -- --workers=1`) previously showed failures in
`diagnostics.spec.ts`, `committee.spec.ts`, and `controls.spec.ts` **before**
the operator-UI/ticket changes (the run was interrupted by the 1500 s
timeout, "26 passed"). After the F1/F2 fixes, the full suite has NOT been
re-run. Diagnostics/committee/controls specs may depend on private data now
gated behind the operator principal — check whether they need the operator
token/vite define (the vite define already injects the token for the whole
e2e build, so they may pass as-is). Run with `--workers=1`; kill stale
servers on 4412/4413 first (`pkill -f e2e.ts; pkill -f vite`). The full suite
takes ~25 min on this machine.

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

## Recommended next steps for GPT Sol

1. Fix Problem 1 (projection generation stamping), re-run `pnpm stream:verify`
   until exit 0.
2. Re-run the full e2e suite once (`--workers=1`, ~25 min) and fix whatever
   remains in diagnostics/committee/controls.
3. Re-run `pnpm test:integration`, `pnpm test`, `pnpm lint`, `pnpm typecheck`,
   `pnpm build` after the fix, then commit Phase 0 and proceed to Phase 1
   (migrations start at 020).
