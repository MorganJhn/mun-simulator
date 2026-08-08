# Corrective Pass (post-9afd2cc revision) — Debug Report

Status: **FINAL — post-9afd2cc publication/terminal-contract corrective pass complete, full gate green**

- base: `9afd2cc` ("corrective pass S4-S9 — participation validation, context contract, credential restart, stream paging")
- instruction: `C:\Users\morga\Downloads\revision-revision.md` — post-`9afd2cc` corrective revision (R1–R13)
- Objective: fix the two defect families that kept the branch from gate-ready — (a) live
  publication could surface events out of durable order or across durable gaps, so a
  connected browser's projection diverged from an unattended one (the original
  question_exchange flake family); (b) human/assisted participation resolved terminal
  tool contracts from `window.kind` alone, which is not sufficient authority (COTW
  windows need `give_cotw_speech`, not `give_speech`), and `no_action` declines were not
  canonicalized to the engine's terminal tool contract.
- This report documents exactly what exists in the tree at final HEAD and the fresh gate result.

---

## 1. Publication ordering — root causes fixed (R1–R5)

The durable `runtime_events` store is authoritative; live publication is retryable delivery.
Four defects allowed publication to diverge from durable order, plus one projector defect
that materialized moments across gaps:

1. **Commit events were published before the committed range.** `StepCommitter` announced
   post-commit settlements (Q+1+) and the commit block published the step's own events
   separately, so an SSE client could observe a settlement before the step events that
   caused it. Fix (`step-committer.ts`): the commit block captures
   `beforeCommitStreamSeq`/`afterCommitStreamSeq` around `store.commitStep(...)` and calls
   `executor.publishCommittedRuntimeRange(runId, afterExclusive, throughInclusive)` BEFORE
   `announceCommittedWindowSettlements(...)` — commit-range publication precedes every
   post-commit event.
2. **`RuntimeEventService` could certify/publish across a durable gap.** A direct store
   append (worker process crash recovery, test seam) left a hole below the next `emit`;
   the spine published past it, so SSE never saw the hole and the projector applied
   out-of-order. Fix (`runtime-event-service.ts` rewrite): a single CONTIGUOUS
   process-local high-water `published` map; `publishStoredRange` pages 1000
   events/request and never certifies or publishes across a missing durable row;
   `catchUpFrom` pages the ENTIRE interval from the high-water; `emit` gap-fills from the
   known cursor; `seedPublicationCursorAtTail` covers restart semantics.
3. **Polling publisher fanned non-contiguously and could heal the projection only after
   fanout.** Fix (`polling-publisher.ts` rewrite): `projectAndFanThrough` heals the
   projection via `projector.syncTo` BEFORE any fanout, cursors never jump across gaps,
   `MAX_EVENTS_PER_TICK=10000`, `MAX_POLL_WORK_MS=25`, `POLL_PAGE_SIZE=1000`, and a poll
   failure stops the tick silently (no debug instrumentation; the next tick re-arms).
4. **The `/live` SSE route applied callbacks in arrival order.** The polling publisher and
   direct `spine.emit` interleave, so a connected client could see N-1 after N. Fix
   (`apps/api/src/server.ts`): server-side reorder buffer — `nextExpected` high-water,
   `pending` map, `enqueue` early-returns below the high-water and blocks the cursor on
   apply failure, bounded-page replay, then a sorted `buffered` flush.
5. **The projector materialized a later event before missing lower durable history.**
   Fix (`stream-projector.ts` `applyForSse` rewrite): `event.streamSeq <= projected` →
   idempotent `apply`; `> projected+1` → repair via `syncTo(streamSeq - 1)`; then THROW
   `Projection gap remains…` if the gap is not closed; the apply + `setProjectionState`
   advance in ONE transaction.

Regression coverage: `tests/integration/live-publication-order.test.ts` (direct durable
gap fanned in order before a later emit; catch-up pages 2505 events across 1000-row
pages), `tests/integration/projection-gap-recovery.test.ts` (repairable gap healed
automatically; unrepairable FK gap throws without materializing; future `/stream-updates`
cursor repairs), `tests/unit/live-envelope-sink.test.ts` (received-vs-applied ACK; replay
and duplicate envelopes deduplicated exactly-once).

## 2. Terminal contracts — root causes fixed (R6–R10)

1. **`window.kind` is not sufficient authority for the terminal tool.** One kind maps to
   different tools depending on the active session (floor → `request_floor` vs
   `request_cotw_floor`; recognized speech → `give_speech` vs `give_cotw_speech`), and
   the old `TERMINAL_TOOL_FOR_WINDOW_KIND` table could not express that. Fix
   (`packages/contracts/src/delegates.ts`): `ParticipationTerminalContract`
   (`{type:'tool', primaryTool, allowNoAction}` | `{type:'document_operation_batch'}`)
   is persisted in each window's authoritative `context_json`; all 8
   `ParticipationWindowContext` variants carry `toolOpportunityId` + `terminalContract`;
   `substream_room_turn.primaryDocument` now carries `{ id, currentRevision, clauseIds }`.
   The API response schema (`ParticipationWindowContextSchema` in
   `packages/contracts/src/responses.ts`) mirrors the domain shape EXACTLY — a mismatch
   surfaces as a serialization 500 on `GET /opportunities`, which this pass caught and
   fixed during the gate (see §4).
2. **COTW speech used the wrong tool.** `ActivityExecutor.buildWindowContext` now detects
   `state.activeSession?.kind === 'consultation_of_whole'` and resolves
   `request_cotw_floor`/`give_cotw_speech`; the executor state type was widened to carry
   `activeSession.kind/cycle` etc. The mock adapter and engine already name the COTW tools;
   persisted canonical payloads pass through `terminalToolCallFor` unchanged, so the exact
   tool name survives consumption with no re-inference from window kind.
3. **`no_action` was not the engine's terminal contract.** A human decline was stored as
   `{action:'no_action'}` (a client-invented shape). Fix (`delegate-control-service.ts`):
   `normalizeAndValidateTerminalPayload` canonicalizes `{action:'no_action'}` to
   `{name:'end_turn', arguments:{opportunity_id, outcome:'no_action'}}` (only when
   `allowNoAction`), validates it against `ToolSchemas.end_turn`, and persists the
   canonical provider-form payload; `payloadHash` + idempotency compare
   `sha256Canonical(normalizedPayload)`; the legacy `{action:'no_action'}` acceptance for
   non-vote kinds is gone.
4. **Room/presentation/document authority checks were context-less.** `validateContextIds`
   was replaced with operation-aware checks per kind: motion_intent (allowedMotionTypes,
   approved draft resolutions), procedural_vote (ballotId), substream_room_turn (roomId,
   allowedTerminalActions — human room turns are limited to
   `post_room_message|yield_room_turn|leave_room`; `room_actions` and document batches are
   REJECTED for human windows; referenced document/clause ids must match the primary
   document), presentation_question/answer (draftResolutionId, questionId, clause options),
   and `validateDocumentOperationContext` (documentId, expected_document_revision,
   per-op target/revision/section-anchor/subclause-parent checks).
5. **UI derived forms and validation from kind alone.** `apps/web` now consumes the
   authoritative context: motion options = `context.allowedMotionTypes` (never the global
   enum); the draft field is an approved-draft selector when authoritative, ABSENT when the
   context has zero drafts, free-text only for legacy `context === null`; clause fields are
   select-or-omit for presentation windows; `yield_room_turn`/`leave_room` never send an
   empty `{message:{text:''}}`; add-subclause anchors use a `parentClauseId::subclauseId`
   combined key with a schema-invalid cross-parent sentinel; COTW speech payloads use
   `give_cotw_speech`. `ParticipationInspector.terminalSchemaFor` reads
   `item.context.terminalContract` (document batches → `DocumentOperationBatchSchema`,
   tools → `ToolSchemas[primaryTool]`), with a legacy kind fallback only for old
   context-less windows.

## 3. Regression suites (R11)

- `tests/integration/live-publication-order.test.ts` — NEW (§16): contiguous publication,
  direct-gap fanout, >1000-event catch-up paging.
- `tests/integration/projection-gap-recovery.test.ts` — EXTENDED (§17): repair-or-fail
  contract for `applyForSse`, future-cursor repairs.
- `tests/integration/stream-viewer-equivalence.test.ts` — NEW (§28): same scenario + seed +
  scripting run three ways — unattended (polling heal only), connected viewer (every fanned
  event applied via `applyForSse`), and adversarial reverse-chunked delivery — and asserts
  EXACT equality of the canonical projection (kind/revision/status/visibility/
  hierarchy/stream positions), equal durable stream lengths, and presence of
  `question_exchange` moments (the original flake's missing kind).
- `tests/integration/participation-forgery.test.ts` — EXTENDED (§18-§20): canonical
  `no_action` → persisted `end_turn` payload; COTW `give_cotw_speech`; `submit_room_turn`
  terminal-action/room_actions/reference forgery rejections (19 cases total); document
  operation authority (same-section add_clause anchors, cross-parent add_subclause,
  unknown/stale targets, move_clause section bounds).
- `tests/unit/participation.test.ts` — EXTENDED: `yield_room_turn` omits the empty message
  and passes `ToolSchemas.submit_room_turn`; motion form options equal context
  `allowedMotionTypes` with no draft field; clause-field omission.
- Fixtures updated for `terminalContract` across `delegate-submission-auth`,
  `delegate-control` (unit), `participation-context`, `participation-window`,
  `participation-live`, `human-control`, `participation-forms-e2e`, `blocking-state`.

## 4. Gate fix discovered during the run

`test:e2e:prod` failed `participation-live.spec.ts`: `GET /api/v2/runs/:runId/opportunities`
returned **500** once a real window existed, so the participation rail showed
"No delegate input required" forever. Root cause: `ParticipationWindowContextSchema`
(`packages/contracts/src/responses.ts`) was still the OLD shape — no `terminalContract`,
old `primaryDocument` — and with `additionalProperties:false` Fastify response
serialization rejected every window context written by the R7 executor. Fix: the schema
now mirrors the domain `ParticipationWindowContext` exactly (terminalContract on all 8
variants, `primaryDocument.clauseIds`). This is the lockstep hazard the report now calls
out in both files' doc comments. After the fix: `participation-live.spec.ts` green, full
prod suite 71/71.

## 5. Cleanup (R13 preconditions)

Verified at final HEAD: no `console.log`/`console.error` debugging probes in the touched
paths (only the pre-existing `MUN_LOG_LEVEL==='debug'`-gated API error handler remains);
no `SSE_APPLY` / `APPLY_CRASH` / `BOUNDARY_*` / `DRP-DEBUG` / `OVERFLOW-CHECK`
instrumentation; no sleeps added to hide ordering races; no global mutex; no projection
rebuild on every read; no weakened assertions.

## 6. Full quality gate (run 2026-08-08, on final tree)

| Check | Result | Notes |
|---|---|---|
| `pnpm lint` | PASS | 0 errors |
| `pnpm typecheck` | PASS | `tsc --noEmit -p tsconfig.json` |
| `pnpm test` (unit) | PASS | **376/376** |
| `pnpm test:integration` | PASS | **409/409** (incl. live-publication-order, stream-viewer-equivalence, projection-gap-recovery) |
| `pnpm build` | PASS | tsc + vite |
| `pnpm scenario:validate` | PASS | all 6 scenarios valid |
| `pnpm mock:smoke` | PASS | run completed, export produced |
| `pnpm stream:verify` | PASS | exit 0 |
| `pnpm substream:verify` | PASS | exit 0 |
| `pnpm documents:verify` | PASS | exit 0 |
| `vite build --config apps/web/vite.e2e.config.ts` | PASS | dist |
| `vite build --config apps/web/vite.tokenless.config.ts` | PASS | dist-tokenless |
| `pnpm test:e2e:prod` | PASS | **71/71**, workers:1, fresh servers + DB |
| `pnpm test:e2e` (dev server) | PASS | **70 passed, 1 skipped** (tokenless spec is prod-config-only) |

## 7. API surface changes (post-9afd2cc)

- `GET /api/v2/runs/:runId/opportunities` window contexts now carry
  `terminalContract` on every variant and the full `primaryDocument.clauseIds`
  (`ParticipationWindowContextSchema` mirrors `ParticipationWindowContext`).
- `POST /api/v2/runs/:runId/opportunities/:opportunityId/submissions` persists the
  CANONICAL provider-form payload (`{name, arguments}` or the raw document batch) instead
  of client-invented shapes; `no_action` persists as `end_turn`/`no_action`; idempotency
  compares `sha256Canonical` of the normalized payload.
- Human `substream_room_turn` windows reject `room_actions` and document operation batches
  (`invalid_submission`) until fully authorized; only
  `post_room_message|yield_room_turn|leave_room` are terminal actions for human windows.
