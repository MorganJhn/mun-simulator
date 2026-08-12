# Post-Remediation Corrective Revision Report

> **Superseded (§14, 2026-08-12)**: the entire public-record/spectator HTTP
> contract described below (Revision A) is REMOVED. The operator console is
> the only application: no spectator principal, no `public_record` route
> class, no public tickets/exports, no anonymous read surface. The removed
> surfaces are now operator-class (transcript, roster, stream, stream-
> updates, live, motions, documents, exports); `/api/v2/runs/:runId/public-record`
> is gone; the export audience dimension is retired (operator_audit only);
> stream tickets are operator-audience only. This report remains as
> historical record of the earlier revision.

**Date:** 2026-08-10
**Baseline SHA:** `7182f18` (fix: correctness, public-surface removal, control, and scale remediation, Phases A–I)
**Final SHA:** `b3a8cd4`

This pass implements the corrective revision directive
(`revision-instructions-post-remediation.md`) on top of the completed
Phases A–I remediation. It fixes three correctness regressions introduced
or left behind by the remediation — **public-record/spectator semantics**,
**bounded proceedings paging**, and **manual-execution run status** — without
reopening resolved work and without reintroducing Public View as a product
feature.

## 1. Files changed, grouped by revision

### Revision A — public-record/spectator HTTP contract (backend)

| Path | Change |
|---|---|
| `packages/application/src/visibility.ts` | `RequestPrincipal.kind` gains `'spectator'`; `spectatorPrincipal()` factory; `requireAuthenticated`/`requireOperator` reject spectators; audience-vs-mode comment rewritten. |
| `packages/application/src/index.ts` | `executeCommand(runId, commandId, type, audience?)` — export audience joins the canonical idempotency hash; `createExports(..., audience)` threads through. |
| `packages/application/src/export-service.ts` | `createExports` audience parameter. |
| `packages/persistence/src/export-row-source.ts`, `packages/persistence/src/index.ts` | `ExportRow` interface moved to module scope and threaded through `listExports`. |
| `packages/contracts/src/responses.ts` | Pre-existing bug fix (blocked verification): `MotionViewResponseSchema.payload` now uses `MockScriptingMotionSchema` (camelCase) instead of the snake_case `MotionInputSchema` — every `/motions` response 500'd for all principals before this fix. |
| `apps/api/src/route-security.ts` | New route class `public_record` (GET-only); reclassified transcript/delegates/exports(+/`*`)/stream/stream-updates/live/motions/documents(+revisions)/public-record. |
| `apps/api/src/routes/context.ts` | `guardPublicRecord(request)` returns the spectator principal for anonymous callers; `mintTicket(runId, audience)`; `verifyTicket` returns `'operator'\|'public'\|null`. |
| `apps/api/src/routes/runs.ts` | Transcript/delegates/export-list public_record; export download allowlists `listExports(runId,'public')` for non-operators (non-public artifact → 404); `POST /exports` + `POST /stream-ticket` optional bodies validated manually in-handler (Fastify rejects `undefined` bodies against body schemas). |
| `apps/api/src/routes/v2.ts` | stream/stream-updates/documents select audience by principal kind; motions GETs public_record; new `GET /api/v2/runs/:runId/public-record` metadata route (no config/mode/seed). |
| `apps/api/src/server.ts` | Ticket body encodes `<runId>.<exp>.<audience>` (base64url), ticket = `<body>.<signature>`; legacy 2-part tickets verify as `operator`; SSE `/live` audience resolution (operator principal → `operator_audit`; public ticket → `committee_public_record`; anonymous → 403). |
| Tests | `tests/integration/public-record.test.ts` (new), `tests/integration/route-security-matrix.test.ts`, `tests/integration/stream-ticket.test.ts`, `tests/integration/live-envelope.test.ts`, `tests/integration/stream-sse-transcript.test.ts`, `tests/integration/negative-contracts.test.ts`, `tests/integration/visibility.test.ts` (updated to the new contract). |
| Docs | `README.md`, `docs/operations.md`, `docs/ui-application-workspace.md`, `.omp/committee-workspace-contract.md` (C14 addendum), `docs/remediation-correctness-control-scale-report.md` §6. |

### Revision B — bounded proceedings paging without interior holes

| Path | Change |
|---|---|
| `apps/web/src/view-models/stream-window.ts` (new) | Pure data model: `StreamPageRef`, `LoadedStreamWindow`, `emptyStreamWindow()`, `oldestLoadedPage()`, `atRetentionCap(window, max)`, `nextBeforeCursor(window, liveOlderCursor)`, `appendOlderPage(window, cursor, olderCursor, max)` — append-only, dedupes, refuses at cap, **never evicts**. |
| `apps/web/src/api/query-keys.ts` | `STREAM_PAGE_SIZE` / `MAX_RETAINED_OLDER_PAGES` via `scaledConstant()` (localStorage override `munStreamPageSize` / `munMaxRetainedOlderPages`, read at module load, validated). |
| `apps/web/src/api/workspace-queries.ts` | `usePagedWorkspaceStream` replaced `pageCursors` state with `LoadedStreamWindow`; interior-eviction body (`.slice(1)` + `removeQueries`) deleted; `historyCapReached` in `PagedStreamView`; page observers `staleTime: Infinity` + no auto-refetch (loaded pages are immutable snapshots patched by SSE; signal invalidations still refetch them). |
| `apps/web/src/components/workspace/ProceedingsStream.tsx`, `ProceedingsSurface.tsx`, `CommitteeWorkspacePage.tsx` | `historyCapReached` prop; at cap the Load-earlier button is replaced by an explicit `role="note"` notice: "Historical window limit reached — use rewind or jump to inspect earlier steps." |
| `apps/web/src/styles/workspace.css` | `.committee-stream__paging--capped`, `.committee-stream__limit-note`. |
| Tests | `tests/unit/stream-window.test.ts` (new, 4 tests), `tests/e2e/stream-paging.spec.ts` (2 new tests: cap crossing with scaled budgets; loaded-page stability while live updates flow). |

### Revision C — `runs.status` as runtime lifecycle for manual execution

| Path | Change |
|---|---|
| `packages/application/src/coordinator.ts` | Removed `executionMode !== 'manual'` suppression of `runStatusRunning` (attempt start) and of `pauseRunStatus` (both pause paths). `runStatusRunning`/`pauseRunStatus` are no-op guarded, so manual transitions now emit `run.status_changed` both ways. |
| `apps/web/src/types.ts`, `apps/web/src/committeeWorkspace.selectors.ts` | `playMode: 'manual' | 'auto'` removed from `RunSnapshot` — the field had zero consumers and hard-coded a false value (§4.8: remove rather than lie). |
| Tests | `tests/integration/revision-c-lifecycle.test.ts` (new, 3 tests: gated manual running/paused + status events; stop_now mid-manual-attempt; deferred manual + `continue_deferred` wake), `tests/e2e/revision-c-status.spec.ts` (new: header + context bar + Play-by-Play agreement on a `hold-e2e` run). |

### Other

| Path | Change |
|---|---|
| `playwright.prod.config.ts` | Includes the MUN_PRINCIPAL_TOKENS CI fix from the prod-e2e investigation (verified 72/72). |
| `tests/integration/live-envelope.test.ts`, `stream-sse-transcript.test.ts` | `Content-Type: application/json` on ticket-mint requests (Fastify requires JSON content type). |

## 2. Old behavior → new invariant → regression test

| # | Old behavior | New invariant | Regression test |
|---|---|---|---|
| A1 | Anonymous callers were hard-403'd on every run-data route; "spectator" was an audience-only concept with no request identity | Anonymous callers resolve to a limited `spectator` principal **only on routes explicitly classified `public_record`**; those routes serve the committee-public projection to everyone, the operator-audit projection to the operator | `route-security-matrix.test.ts` (public_record block), `public-record.test.ts`, `visibility.test.ts` |
| A2 | Tickets had no audience binding — any ticket unlocked the full operator stream | Ticket body signs `<runId>.<exp>.<audience>`; a `public` ticket can never unlock the operator stream; anonymous ticketless `/live` is a hard 403 | `stream-ticket.test.ts` (3-part decode, public-ticket stream excludes the omniscient probe), `live-envelope.test.ts` |
| A3 | `/exports/*` download served any export to any authenticated caller; the export list mixed audiences | Non-operators see only `audience='public'` exports in the list and may download only those; a non-public artifact is 404 (mirrors the documents projection) | `public-record.test.ts` (operator-artifact 404, public artifact 200, no markers) |
| A4 | `/motions` 500'd for every principal (snake_case payload schema vs camelCase views) | Motions responses validate against the camelCase payload schema | `public-record.test.ts` (anonymous motions 200), `api-response-schemas.test.ts` |
| B1 | Crossing the 12-page retention cap evicted the **nearest-live** page (interior hole in load order); the chronology silently skipped moments with no marker | Append-only window; at cap the Load-earlier control is replaced by an explicit notice; chronology is contiguous (or explicitly capped with a navigation path — rewind/jump) | `tests/unit/stream-window.test.ts` (15-page contiguity, cap refusal, drained record, dedupe), `stream-paging.spec.ts` (cap test: 3 distinct pages, notice, near-live content intact, no 4th page) |
| B2 | Loaded older pages were auto-refetched on observer mount, duplicating `before=` requests | Loaded pages are immutable snapshots (SSE-patched in place, invalidated on signals) — no observer-mount refetch | `stream-paging.spec.ts` (distinct-cursor counting under signal refetches) |
| C1 | Manual `play_next` executed with `runs.status` stuck at `paused` — no `run.status_changed` events, no anti-entropy cadence, header and Play-by-Play both lied | `runs.status=running` while any authoritative attempt executes; `paused` at every quiescent checkpoint; `run.status_changed` emitted both directions for manual steps | `revision-c-lifecycle.test.ts` (gated: status running mid-attempt, events `paused→running` and `running→paused`, budget/step assertions) |
| C2 | stop_now during a manual attempt could not be lifecycle-observed (status suppressed) | stop_now aborts the manual attempt, clears the flag, pauses on the checkpoint, preserves the unconsumed one-step budget | `revision-c-lifecycle.test.ts` (cancelled attempt, stepSeq unchanged, budget 1, status paused) |
| C3 | Deferred manual execution had no observable status lifecycle | Deferred manual step pauses (`status=paused`, `awaiting_delegate_input`); `continue_deferred` preserves manual mode + budget and re-enters `running` during the wake, then `paused` on settle | `revision-c-lifecycle.test.ts` (deferred wake test) |
| C4 | Header/Play-by-Play agreement untested for manual steps | AppHeader, context bar and Play-by-Play render `running`/`paused` in lockstep during manual execution | `tests/e2e/revision-c-status.spec.ts` (hold-e2e run: LIVE RUN + Live + Running, stop enabled, then PAUSED/Paused everywhere, one step committed) |
| C5 | `RunSnapshot.playMode` hard-coded `'manual'` | Field removed (zero consumers); no false mode data | tsc + lint (type-level), `revision-c-status.spec.ts` |

## 3. Final public-record authorization model

- **Route classification is explicit.** Five route classes in `route-security.ts`: `public`, `public_record`, `delegate`, `operator`, `internal_e2e`. `public_record` is GET-only and covers the committee-public record surface: transcript, roster, exports list + downloads, v2 stream, stream-updates, live (ticket-gated), motions, documents + revisions, and the `public-record` metadata route.
- **Anonymous → spectator only on classified routes.** `guardPublicRecord` synthesizes a `spectator` principal from `principalFrom(request) ?? spectatorPrincipal()`. Spectators are never stored, are rejected by `requireAuthenticated`/`requireOperator`, have no grants and no mutation/diagnostics capability.
- **Projection by audience, never by mode.** All principals through a `public_record` route receive the same endpoint but the projection differs by identity: operator → `operator_audit`; spectator/public ticket → `committee_public_record`. There is no `?view=`/`X-MUN-View` request mode; the audience is derived from the authenticated identity or the signed ticket.
- **Tickets are audience-bound and short-lived.** Body = base64url(`<runId>.<exp>.<audience>`), ticket = `<body>.<signature>` (legacy 2-part tickets verify as `operator`). Minting is operator-only; a public ticket opens only the committee-public stream; anonymous ticketless `/live` is a hard 403.
- **Exports follow the visibility contract.** Generation is operator-only; the audience is a command parameter and participates in the idempotency hash (a key reuse with a different audience conflicts). Non-operators list and download only `audience='public'` rows; a non-public artifact is 404 — existence of private artifacts is never revealed.
- **Public View stays removed as a product feature.** No `ApiView`, no UI toggle, no spectator-mode browser bootstrap, no tokenless read-only workspace, no public workspace routing; the tokenless web build fails closed.

## 4. Final stream-retention model

- **Window is append-only and bounded.** `LoadedStreamWindow` holds `olderPages: StreamPageRef[]` in load order (index 0 = nearest the live edge). `MAX_RETAINED_OLDER_PAGES = 12` (localStorage-overridable for tests only). `appendOlderPage` dedupes cursors, refuses when the cap is reached, and **never evicts** — the pre-revision `.slice(1)` interior-eviction path is deleted.
- **Contiguous by construction.** Every loaded page links to the next via its own `olderCursor`; `nextBeforeCursor` treats the oldest page's `olderCursor` as authoritative (null is final) and falls back to the live edge only before the first page loads. The rendered chronology therefore cannot silently skip a range.
- **Cap is explicit, not a hole.** When the cap is reached and older history still exists (`atRetentionCap`), the Load-earlier control is replaced by a `role="note"` notice: "Historical window limit reached — use rewind or jump to inspect earlier steps." Rewind/jump (the step-level navigation surfaces) remain the deep-history path — every omitted range has a navigation route. (Revision 2.0 D supersedes the Revision B rewind loop: a rewind target is now fetched by a **direct anchor lookup** into a separate bounded historical window, never by repeated capped `loadEarlier()` calls — see `docs/instruction-revision-2-report.md`.)
- **Bounded memory.** At most 13 pages (live + 12 older) of ≤200 moments are retained; initial load still fetches only the live page and older history loads only on explicit user action (unchanged, still asserted by the no-auto-walk e2e).
- **Loaded pages are immutable snapshots** patched in place by SSE moment batches and refreshed by signal invalidations — no observer-mount refetch, no cursor churn.

## 5. Manual execution status transition diagram

```
play_next (manual, budget 1)
   │  control accepted: desired_state=running, execution_mode=manual
   ▼
coordinator loop wakes
   │  runStatusRunning()  ──►  runs.status = running
   │                            spine: run.status_changed paused→running
   ▼
attempt opens (authoritative step execution)
   │
   ├── commit ──► budget 0 ──► pause()  ──► runs.status = paused
   │                                          run.status_changed running→paused
   ├── defer  ──► pause()     ──► runs.status = paused (blockingReason=awaiting_delegate_input)
   │                                continue_deferred (manual mode + budget preserved)
   │                                ──► runs.status = running ──► settle ──► paused
   └── stop_now ──► attempt cancelled, stop flag cleared
                     ──► runs.status = paused (nothing uncommitted, budget preserved)
```

Pre-revision the coordinator suppressed both transitions for
`executionMode === 'manual'`, so manual steps executed with `runs.status`
stuck at `paused`, the SSE never carried `run.status_changed` for manual
steps, and the web's running anti-entropy cadence (10s poll while running)
never engaged. Now the status is purely lifecycle: **running while any
authoritative attempt executes, paused at every quiescent checkpoint** —
identical for manual, continuous and boundary modes.

## 6. Full verification results

Run against the working tree at the final commit (all commands from the
project root, Node 22 / pnpm 10):

| Gate | Result |
|---|---|
| `pnpm lint` | 0 errors, 0 warnings |
| `npx tsc --noEmit -p tsconfig.json` | clean (0 errors) |
| `pnpm test` (unit) | **435 passed / 435** (46 files) |
| `pnpm test:integration` | **469 passed / 469** (85 files) |
| `pnpm build` | OK (web + tsc) |
| `pnpm scenario:validate` | exit 0 |
| `pnpm stream:verify` | exit 0 |
| `pnpm substream:verify` | exit 0 (3 rooms, 17 invariants) |
| `pnpm documents:verify` | exit 0 |
| `pnpm mock:smoke` | exit 0 |
| `node scripts/check-architecture.mjs` | OK (237 files, no boundary violations) |
| `node scripts/check-architecture.test.mjs` | fixture OK |
| `node scripts/bundle-budget.mjs` | OK (330.0 KB gzip, limit 330.8 KB) |
| `pnpm test:e2e:prod` | **75 passed / 75** (72 pre-existing incl. the MUN_PRINCIPAL_TOKENS fix, +2 Revision B paging, +1 Revision C status) |

Targeted new tests, run independently:

| File | Result |
|---|---|
| `tests/unit/stream-window.test.ts` | 4/4 |
| `tests/integration/revision-c-lifecycle.test.ts` | 3/3 |
| `tests/integration/public-record.test.ts` | 1/1 (full-suite data-level privacy) |
| `tests/e2e/stream-paging.spec.ts` | 4/4 (2 pre-existing + 2 new Revision B) |
| `tests/e2e/revision-c-status.spec.ts` | 1/1 |

No reopened areas: the cross-process stop fence, the attempt-opening
pause/stop gate, the deferred-wake tests (manual and continuous modes), the
transaction-callback tests, the architecture fixture, the bundle budget and
the full e2e suite all pass (see gate table).

## 7. Intentionally deferred items

- **Global localStorage paging overrides are test-only instrumentation** (`munStreamPageSize`, `munMaxRetainedOlderPages`). They are inert in production defaults (200/12) and are read at module load; a future operator-facing settings surface could promote them, but that is out of scope.
- **The pre-existing `/motions` schema defect** (A4) was fixed because it blocked this revision's verification; no other unrelated defects found during the pass were expanded into this work.
- **No report on the removed `playMode` field** beyond this document; the field had no consumers and was deleted rather than repurposed.

---

## Definition of done checklist (directive §8)

- [x] No Public View exists in the web application.
- [x] Tokenless web builds still fail closed.
- [x] No Operator/Public toggle exists.
- [x] No `X-MUN-View` or `?view=public` request mode exists.
- [x] Backend committee-public projection semantics remain explicit and tested.
- [x] Public-record access cannot expose operator/private data.
- [x] Delegate grants remain authoritative and unaffected.
- [x] Documentation no longer contradicts itself about spectator/public-record behavior.
- [x] Proceedings never silently removes an interior page.
- [x] Displayed chronology is contiguous or explicitly marks every gap.
- [x] Every omitted range has a navigation/reload path.
- [x] Memory remains bounded.
- [x] Initial load still fetches only the live page.
- [x] Older history still loads only on explicit user action.
- [x] Tests cross the 12-page retention threshold.
- [x] `play_next` transitions `runs.status` to running while the attempt is active.
- [x] `play_next` returns `runs.status` to paused after one step settles.
- [x] stop during a manual attempt ends paused with no uncommitted step.
- [x] Deferred manual execution pauses while waiting and returns to running when execution resumes.
- [x] AppHeader and Play-by-Play never disagree about running versus paused.
- [x] Running anti-entropy cadence is used during active manual execution (10s poll now engages because `runs.status=running` during manual attempts).
- [x] No hard-coded `playMode: 'manual'` remains (field removed).
- [x] Cross-process stop fence still passes.
- [x] Attempt-opening pause/stop gate still passes.
- [x] Deferred wake tests still pass in manual and continuous modes.
- [x] Transaction callback tests still pass.
- [x] Architecture fixture still passes.
- [x] Bundle budget still passes.
- [x] Full E2E suite passes.
