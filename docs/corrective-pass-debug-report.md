# Corrective Pass (blocker-revision.md) — Debug Report

Status: **FINAL — all nine sections implemented, gate green**

- base: `80d80b8` (docs: corrective-pass report head → 5f85481, reference blockers handoff)
- instruction: `C:\Users\morga\Downloads\blocker-revision.md` — 9-section corrective pass (S1–S9)
- Objective: diagnose and fix the long-standing stream-viewer flake (question_exchange moments
  vanishing when the web app is open) and implement the revision.
- This report documents exactly what exists in the tree, the root cause of the flake, and the
  gate result, from the final HEAD.

---

## 1. Root cause — question-exchange moment flake (3 mechanisms)

The web app opens the SSE stream, the poll fills gaps, and the projection advances per event.
Three defects combined to make moments (e.g. `question_exchange`) silently vanish while the
app was open:

1. **`step_attempt.started` emitted before `insertAttempt`.** The SSE-fold savepoint then hit
   an FK failure on the not-yet-inserted attempt; the exception was swallowed while the
   per-run stream cursor had already advanced — the moment was permanently lost from the
   projection. Fix: emit moved to after `insertAttempt` (`packages/application/src/activity-executor.ts`).
2. **`commitStep` direct-appends events without `spine.emit`.** SSE never saw those events;
   the poll publisher seeded at the stream tail, past the gap. Fix: gap-filling poll —
   `from = Math.min(cursor, projected)` with a per-event try/catch so a failed apply does
   not skip the remainder (`packages/application/src/polling-publisher.ts`).
3. **`applyForSse` advanced projection state non-contiguously.** With the cursor past the
   gap, the next SSE event was applied against state already ahead of it, dropping events.
   Fix: contiguity rule — an event applies only when `event.streamSeq === projected + 1`
   (`packages/application/src/stream-projector.ts`), plus CAS-monotonic
   `setProjectionState` / `resetProjectionState` (`packages/persistence/src/repositories.ts`).

Regression coverage: `tests/integration/projection-gap-recovery.test.ts`,
`tests/unit/live-envelope-sink.test.ts`.

---

## 2. Section status

### S1 — projection gaps: DONE, GREEN.
Emit order repaired, contiguity rule in `applyForSse`, CAS `setProjectionState`, gap-filling
poll from `min(cursor, projected)`. Tests: `projection-gap-recovery` (integration),
`live-envelope-sink` (unit).

### S2 — SSE client ack semantics: DONE, GREEN.
`apps/web/src/api/live-envelope-sink.ts` tracks received-vs-applied stream sequences on the
client; regression test covers a disconnect before the buffered flush. Unit suite green.

### S3 — pagination: DONE, GREEN.
Paged stream uses a single immutable cursor `(first_stream_seq, id)`; no mutation while
paging. `tests/integration/stream-pagination-immutable.test.ts` asserts stability across
concurrent writes.

### S4 — participation validation: DONE, GREEN.
`packages/application/src/delegate-control-service.ts` is now server-authoritative:
- `TERMINAL_TOOL_FOR_WINDOW_KIND` maps window kinds to terminal tools
  (`motion_intent→raise_motion`, `procedural_vote→cast_vote`, `floor_request→request_floor`,
  `recognized_speech→give_speech`, `substream_room_turn→submit_room_turn`,
  `presentation_question→ask_draft_resolution_question`,
  `presentation_answer→answer_draft_resolution_question`; `document_action` has no tool
  name and submits a `DocumentOperationBatchSchema` value).
- `validateTerminalPayload`: `actionType` must equal the window kind; the provider-form
  `{name, arguments}` must name the window's terminal tool; a plain payload is validated as
  that tool's arguments via `Value.Check(ToolSchemas[expected], args)`; `opportunity_id`
  must equal the window's `tool_opportunity_id`; `{action:'no_action'}` decline validates
  for every kind except `procedural_vote`.
- `validateContextIds`: `ballot_id` / `room_id` / `draft_resolution_id` / `question_id` /
  `clause_id` / `expected_document_revision` checked against the persisted `context_json`,
  with subclause membership checks.
- `tests/integration/participation-forgery.test.ts` — 13 direct-API forged-payload tests.

### S5 — context contract: DONE, GREEN.
- `expectedContextVersion` added to `DelegateActionSubmission` (`packages/contracts/src/delegates.ts`);
  persisted via `migrations/039_submission_context_version.sql`; enforced as an optimistic
  concurrency check in `submit()` (persistence + application); `POST
  /api/v2/runs/:runId/opportunities/:opportunityId/submissions` requires it (Fastify schema).
- `ParticipationInspector` echoes `contextVersion`; `ParticipationItemVm` gains it; the UI
  mutation (`apps/web/src/api/participation-queries.ts`) carries it.
- `buildWindowContext` motion_intent: `allowedMotionTypes` derived from
  `scenario?.procedure.allowedMotionTypes ?? MOTION_TYPE_VALUES`; `present_draft_resolution`
  gated on `repository.listApprovedDraftResolutionIds` (approved + frozen + submitted +
  approved_step_id); `approvedDraftResolutions` filtered to the eligible set.
- Web `participation.ts`: `set_topic` form field and switch case.

### S6 — credential restart: DONE, GREEN.
- `createRun` throws `invalid_request` when `provider.apiKey !== undefined` (raw key is
  probe-only) and when `mode==='provider' && credentialSource==='explicit_dev' &&
  credentialProfileId===undefined` — a persistent run always carries a restartable
  profile reference.
- `tests/integration/provider-origin.test.ts` (16 tests): raw-key persistent runs rejected
  (probe path still accepts keys on loopback), secrets absent from every SQLite table,
  config, and export artifacts.

### S7 — small fixes: DONE, GREEN.
- `create-run-idempotency.ts`: waiter-race deadline timer `unref()`'d and cleared in
  `finally`; poll tick timer likewise.
- `apps/web/src/api/live-signals.ts` (extracted invalidation map): `run.control_updated`,
  `participation.updated`, `step.committed` invalidate `workspaceKeys.control(runId)`;
  `App.tsx` consumes it. `tests/unit/live-signals.test.ts`.
- Provider HTTP taxonomy (`packages/providers/src/index.ts`, `execution.ts`, `errors.ts`):
  adapter 4xx → `provider_request_rejected` (thrown immediately — the outer retry catch
  rethrows it instead of swallowing); `TimeoutError` → `provider_timeout` (wrapped, since
  DOMException is not extensible); TypeError chain → `provider_transport`. HTTP mapping:
  `provider_transport` → 502, `provider_timeout` → 504, else 422.
  `tests/unit/provider-http-mapping.test.ts` + `execution-classification.test.ts` case.

### S8 — cleanup: DONE.
- Removed all temporary instrumentation: `[PROJ]` syncTo/sse/apply logs and the
  `APPLY_CRASH`/`APPLY_DEFAULT` wrappers in `stream-projector.ts`, `BOUNDARY_NOID` /
  `BOUNDARY_APPLY` console.error in `stepBoundary` (the `if (!stepId)` guard stays),
  `DRP-DEBUG` log in `tests/e2e/draft-presentation.spec.ts`, `OVERFLOW-CHECK` log in
  `tests/e2e/no-overflow.spec.ts`; the poll failure log in `polling-publisher.ts` reworded
  to production phrasing.
- No diagnostic/debug e2e specs remain in `tests/e2e` — every spec exercises a product
  surface (the `diagnostics.spec.ts` file tests the Diagnostics panel feature).
- This report rewritten from final HEAD.

### S9 — full quality gate: see §3.

---

## 3. Gate snapshot (run 2026-08-08, on final tree)

| Check | Result | Notes |
|---|---|---|
| `pnpm lint` | PASS | 0 errors |
| `pnpm typecheck` | PASS | `tsc --noEmit -p tsconfig.json` |
| `pnpm test` (unit) | PASS | 37 files, **374/374** |
| `pnpm test:integration` | PASS | 71 files, **395/395** |
| `pnpm build` | PASS | tsc + vite; 665 kB chunk warning (pre-existing) |
| `pnpm scenario:validate` | PASS | paros-2024, smoke-paros, motion-matrix, substream-2024, cotw-2024, presentation-2024 valid |
| `pnpm mock:smoke` | PASS | run completed, export produced |
| `pnpm stream:verify` | PASS | exit 0 |
| `pnpm substream:verify` | PASS | 3 rooms, 17 invariants |
| `pnpm documents:verify` | PASS | exit 0 |
| `pnpm test:e2e:prod` | PASS | **71/71**; workers:1, fresh servers + DB, dist built from `vite.e2e.config.ts`, `dist-tokenless` from `vite.tokenless.config.ts` |

### Gate fix discovered during the run (S3 follow-up — stream-paging e2e)

`stream-paging.spec.ts` failed its final assertion ("Load earlier events" never
disappears after paging the whole history). Root cause: in
`usePagedWorkspaceStream` (`apps/web/src/api/workspace-queries.ts`) the next
`before` cursor was derived as
`oldestPageData?.olderCursor ?? live.data?.olderCursor` — when the oldest
loaded page is COMPLETE its `olderCursor` is `null`, and the `??` fell through
to the live edge's cursor, keeping `hasEarlier` true and re-fetching the same
final page on every click. Fixed: the live-edge cursor is the fallback ONLY
while no older page has loaded; a complete oldest page's `null` is final.
Verification: the spec passes (and the whole suite is 71/71).

---

## 4. Test inventory

New suites:
- `tests/integration/participation-forgery.test.ts` (13) — S4
- `tests/integration/projection-gap-recovery.test.ts` — S1
- `tests/integration/stream-pagination-immutable.test.ts` — S3
- `tests/unit/live-envelope-sink.test.ts` — S2
- `tests/unit/live-signals.test.ts` — S7
- `tests/unit/provider-http-mapping.test.ts` — S7

Modified for the strict contracts (payloads now carry the window `toolOpportunityId` and
`expectedContextVersion`; migration registry now 39 entries):
`participation-window`, `human-control`, `participation-live`, `participation-forms-e2e`,
`boundary-semantics`, `delegate-submission-auth`, `participation-context`, `provider-origin`,
`blocking-state`, `export-privacy`, `api-response-schemas`, `repositories`, `migrations`,
`generic-motions`, `identity`, `export-remediation`, `mock-run`, `execution-classification`,
`export-descriptors`, `participation` (unit), `tests/e2e/participation-live.spec.ts`,
`tests/e2e/draft-presentation.spec.ts`, `tests/e2e/no-overflow.spec.ts`.

## 5. API surface changes (final)

- `POST /api/v2/runs/:runId/opportunities/:opportunityId/submissions` **requires**
  `expectedContextVersion` in the body (Fastify schema rejects 400 without it).
- `createRun` rejects raw `provider.apiKey` for persistent runs and
  `explicit_dev` without `credentialProfileId` (`invalid_request`).
- Provider failure taxonomy on the HTTP boundary: `provider_transport` → 502,
  `provider_timeout` → 504, `provider_request_rejected` → 422.
