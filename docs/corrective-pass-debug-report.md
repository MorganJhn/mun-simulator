# Corrective Pass (instruction(4).md) — Debug Report

Status: **WORK IN PROGRESS — gate snapshot for external review (sol)**

- base: `567fcbd` (docs: remediation report for the 2026-08 audit pass §63)
- head: `5f85481` (wip: stream-viewer F1/F2 + participation/substream surfaces; docs: debug blockers handoff for question-exchange flake)
- New debug blockers handoff: `docs/stream-viewer-blockers.md` (question-exchange moment flake, unresolved — for sol)
- Instruction: `C:\Users\morga\Downloads\instruction(4).md` — 14-stage corrective pass
- This report documents exactly what exists in the tree, what passes, and what
  remains, so an external reviewer can recommend the next fixes.

---

## 1. Gate snapshot (run 2026-08-08, once, on current tree)

| Check | Result | Notes |
|---|---|---|
| `pnpm lint` | PASS | 0 errors |
| `pnpm typecheck` | PASS | after 1-line fix in `tests/e2e/probe-ex.spec.ts:53` (row type annotation `step_type` → `type`; the query selects `id, step_seq, type`) |
| `pnpm test` (unit) | PASS | 34 files, **354/354** |
| `pnpm test:integration` | PASS | 65 files, **353/353** |
| `pnpm build` | PASS | tsc + vite; bundle warning: `index-*.js` 549 kB > 500 kB (pre-existing) |
| `pnpm scenario:validate` | PASS | motion-matrix, substream-2024, cotw-2024, presentation-2024 valid |
| `pnpm mock:smoke` | PASS | run completes, export produced |
| `pnpm stream:verify` | PASS | exit 0 |
| `pnpm substream:verify` | PASS | exit 0 |
| `pnpm documents:verify` | PASS | exit 0 |
| `pnpm test:e2e:prod` | **PENDING** | see §4 |

---

## 2. Stage status (instruction(4).md §5–§18)

### Implemented in the working tree (from previous session)

- **S1 — cross-process create-run idempotency (§5): DONE, GREEN.**
  - `packages/application/src/create-run-idempotency.ts` — durable reservation
    row is the source of truth; local waiter only for the reserving process
    (§5.3); foreign duplicates poll with bounded backoff (100ms→1s, 15s
    deadline, no busy-spin); lease expiry → release/reacquire; mismatch →
    `idempotency_conflict`; completed/failed replay.
  - `HarnessApplication.createRunIdempotent` wired through it.
  - `tests/integration/idempotency.test.ts` — 12 tests incl. two-instance race,
    cross-process same-key/different-body 409, failed-create replay,
    expired-lease recovery, never-settling foreign reservation → bounded
    conflict. All pass.

- **S2 — StreamMoment-authoritative proceedings (§6): MOSTLY IMPLEMENTED.**
  - `stream-projector.ts` v4: omniscient activity + display payloads,
    step-boundary sort at first event, committed public event carried.
  - `committeeMoments.model.ts` rewritten (791→~small), `committeeMoments.v2.ts`
    deleted; `view-models/proceedings.ts` reworked (764 lines changed) to
    derive from moments; `ProceedingsStream.tsx` / `ProceedingsSurface.tsx`
    consume it.
  - `streamSnapshot`/`streamUpdates` paged endpoints (`/api/v2/runs/:runId/stream`,
    `stream-updates`) with `STREAM_PAGE_SIZE = 200`.
  - Tests: `tests/unit/proceedings-moments.test.ts` (306 ln), modified
    `visibility.test.ts`, `stream-pagination.test.ts`, `stream-projection.test.ts`,
    `tests/e2e/stream-paging.spec.ts`.

- **S3 — live activity before commit (§7): IMPLEMENTED.**
  - `activity-executor.ts`/`stream-projector.ts` publish live activity states;
    `providers/src/index.ts` has deterministic e2e hold (`MUN_E2E_HOLD_SEED`).
  - `tests/e2e/live-activity.spec.ts` (46 ln) — asserts spinner row before
    stepSeq advance, same row transitions terminal.

- **S4 — participation lifecycle live updates (§8): IMPLEMENTED.**
  - `sseName()` maps `delegate.opportunity_opened`, `delegate.window_closed`,
    `delegate.submission_updated` → `participation.updated`;
    `delegate-control-service.ts` opening-step-seq resolution;
    `tests/integration/participation-live.test.ts` (106 ln),
    `tests/e2e/participation-live.spec.ts` (61 ln),
    `tests/unit/sse-mapping.test.ts`.

### NOT implemented (S5–S14) — concrete defects found in this pass:

- **S5 — participation forms (§9): forms exist but violate the spec:**
  - `apps/web/src/view-models/participation.ts` `buildFormForWindow`:
    - COTW: `topic` has `dependsOn motion_type === 'moderated_caucus'` → hidden
      when COTW selected, yet `submissionPayloadFor` requires it for COTW (§9.2
      violation: "Do not hide topic or total duration when COTW is selected").
      Also `total_duration_seconds` is hidden for COTW.
    - vote: `ballot_id` default `'ballot_current'` — fake constant (§9.3).
    - room turn: `room_id` is a free-text field (§9.5 — must come from context).
    - presentation_question/answer: `draft_resolution_id` free text (§9.4).
    - `document_action`: one generic form (`operation`/`clause_id`/`text`/
      `rationale`) instead of discriminated per-operation forms (§9.6), and the
      payload builder hardcodes `expected_document_revision: 0`
      (asserted in `tests/unit/participation.test.ts:205` — §22 anti-pattern).
  - Unit coverage exists for moderated/unmoderated motion, vote, floor, speech,
    question, answer, room turn against `ToolSchemas` — missing COTW,
    present_draft_resolution, every document operation variant.

- **S6 — provider credential durability (§10): NOT DONE.**
  - `resolveProviderProfile` (`packages/providers/src/origin-policy.ts`) takes a
    caller-supplied `apiKey` for `explicit_dev`; `HarnessApplication.createRun`
    passes it transiently (`engineFor(config, profile.apiKey)`); nothing
    persists a non-secret profile reference. After process restart,
    `engineFor` has no key → persistent `explicit_dev` run is non-resumable
    (the exact hidden failure mode §10.1 describes).
  - No `credentialProfileId` anywhere in `RunConfig` / schemas.

- **S7 — controller mutation convergence (§11): PARTIAL.**
  - `changeDelegateController` exists (atomic transition, `_tN` suffix ids,
    agent no-op, history preserved) — good.
  - BUT legacy `POST /api/v2/runs/:runId/controllers`
    (`apps/api/src/routes/v2.ts:59`) still calls `assignDelegateController`
    directly — two write semantics (§11.2).
  - Stale `expectedStepSeq` throws `{code:'invalid_request'}` (400) instead of
    a 409-class stale error; the transition route maps `invalid_request`→409
    ad hoc, legacy route maps everything→400/404 (§11.5).
  - `assignDelegateController` remains the app-level API used by several tests.

- **S8 — position-paper semantics (§12): NOT DONE.**
  - `revisePositionPaper` (`packages/application/src/index.ts:381`):
    - returns `revision: revision + 1` — predicted, not the persisted head
      (§12.3 violation; commit may be gated/no-op).
    - `topic` accepted but silently ignored on revisions (§12.1 violation).
    - `clauses` optional → omission leaves clauses unchanged, undefined
      contract (§12.2).
    - no no-op detection: an identical replacement likely creates a new
      revision or a gated empty batch — untested.
  - Route schema (`v2.ts:112`) allows `topic`, requires only `title`.

- **S9 — `blockingStateFor()` unbounded (§13): NOT DONE.**
  - `packages/application/src/index.ts:140` loads `submissionRows(runId)` —
    the run's COMPLETE submission history — on every poll; inner loop calls
    `delegateControl(runId).controllerTypeOf(...)` per delegate.
  - The grouped `submissionResponderSets(runId)` persistence API exists and is
    used by window views, but not by `blockingStateFor`.

- **S10 — substream detail unbounded (§14): NOT DONE.**
  - `getSubstream` (`packages/application/src/substream-service.ts:162`) embeds
    `store.roomMessages(runId, roomId)` — the entire thread — in room detail.
  - `listMessages` paging exists and is fine. Frontend room-open path to check.

- **S11 — active unmoderated snapshot (§15): PARTIAL.**
  - `loadUnmoderatedCycleSnapshot` (persistence:1085) already restricts to
    active rooms (`status IN ('forming','active','idle_for_cycle')`) — good.
  - BUT loads ALL messages for those rooms (unbounded tail), and
    `buildRoomPlanContext` (`deliberation-room-context.ts:338`) does
    `documents.get` + `currentRevision`×2 per document (N+1, double call) plus
    per-document `listOpenConflicts` loop.
  - `roomContextPromptFor` (per-invocation prompt path) also loads the full
    thread per room turn.

- **S12 — error mapping (§16): NOT DONE.**
  - `server.ts setErrorHandler` maps via regex on message (`/not found/i`) +
    ad hoc `known.code === ...` chains; every v2 route has its own try/catch
    re-implementing code→status (`v2.ts` chair-commands, controllers,
    controller transition, submissions, notes, position-paper).
  - Typed taxonomy exists (`errors.ts`: ValidationError/ForbiddenError/
    NotFoundError/ConflictError/StaleExpectationError/ProviderError/
    InternalInvariantError) but is not used by the handler.

- **S13 — response contracts (§17): PARTIAL.**
  - `RunConfigSchema` (`contracts/src/run.ts:64`) omits `credentialSource`
    (and would omit `credentialProfileId`) while TS `RunConfig` has it —
    persisted non-secret config is not fully represented (§17.1).
  - `responses.ts` has 3 new lines (opened-step seq); `api-response-schemas.test.ts`
    exists — needs the §17.4 endpoint additions.

- **S14 — export streaming (§18): NOT DONE.**
  - `packages/export/src/index.ts` still builds the full `records[]` array
    inside the transaction before writing; no `.iterate()`; per-line
    `appendFileSync`.

---

## 3. Known defects found while snapshotting (candidates for sol)

1. **POLL_CRASH noise** — `SqlitePollingPublisher.poll` catches store-closed
   errors and prints a stack, then `stop()`s; fires in nearly every
   integration test teardown and CLI verifier exit. Cosmetic (guarded), but
   it pollutes output and could mask real errors. Also leftover debug
   `console.error('POLL_PAGE', ...)` at `polling-publisher.ts:86` from the
   previous session's debugging — should be removed or gated.
2. **`probe-ex.spec.ts`** — debugging spec (console-heavy, reads
   `var/playwright-4412.sqlite` directly) — fix applied for typecheck; the
   spec itself is diagnostic, may be intended to stay or be removed.
3. Bundle size warning (pre-existing): `index-*.js` 549 kB.
4. S2/S3/S4 correctness is covered by unit/integration tests but the e2e
   specs (live-activity, participation-live, stream-paging) have not been
   observed green yet — see §4.

---

## 4. E2E result

**ABORTED (partial run, environmental failure — not code).**

- First attempt ran `pnpm test:e2e:prod` against a `dist` that had just been
  rebuilt by the plain `pnpm build` step — which produces a TOKENLESS app.
  Every web spec then failed at bootstrap with "Operator authentication is
  not configured" (e.g. `accessibility.spec.ts:57` timeout on
  `Create run` button). The prod e2e REQUIRES `dist` built from
  `apps/web/vite.e2e.config.ts` (defines `VITE_OPERATOR_TOKEN='e2e-operator-token'`),
  plus a fresh `dist-tokenless` from `vite.tokenless.config.ts`
  (see `.github/workflows/ci.yml:155-158`).
- Partial evidence before abort: 20 test-results artifact dirs (all web specs,
  all consistent with the tokenless-bootstrap failure): accessibility 12,
  committee-committee-stream 4, chair-controls-phase-7-pro 4.
- Fix applied: `dist` rebuilt from `vite.e2e.config.ts`, `dist-tokenless`
  rebuilt. **E2E must be re-run to get a verdict** — recommended: CI job
  (`test:e2e:prod`, 60-min timeout, runs exactly these builds).


---

## 5. What an external reviewer (sol) should focus on

Priority order from the instruction (§4):
1. S6 credential durability (hidden restart failure — real bug)
2. S5 form defects (COTW hidden topic, fake ballot, doc-op forms, revision 0)
3. S7 legacy controller route + stale→409 mapping
4. S8 position-paper revision semantics (topic, clauses, no-op, committed head)
5. S9/S10/S11 bounded reads (full-history scans in hot paths)
6. S12/S13 contract convergence (central error mapping, RunConfigSchema)
7. S14 export streaming (memory)
