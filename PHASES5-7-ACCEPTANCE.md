# Phases 5–7 Acceptance Report

> **Superseded.** This is the historical Phases 5–7 report. The complete
> Phase 4–7 implementation, remediation, and acceptance report lives in
> [PHASES4-7-HANDOFF.md](PHASES4-7-HANDOFF.md).

Branch: `phase-4-substreams`
Date: 2026-08-06
Scope: procedure-expansion phases 5 (consultation of the whole), 6 (draft
resolution presentation), 7 (chair controls, UI, exports, hardening).

## Spec final acceptance gate

**1. All previous phase gates pass.** Phases 0–4 gates were green at the
start of this work (see PHASE4-HANDOFF.md). Phases 5–7 add no regression:
unit 230/230 (22 files), integration 268/268 (49 files), full prod e2e green (see PHASES4-7-HANDOFF.md).

**2. No procedure path bypasses planner/reducer/committer.** Chair commands
are the strongest case: the engine claims an accepted command at the next
advance, plans it through `ChairCommandService.plan` (one system
`chair_ruling` activity, `resolutionType chair_command:<action>`, commit
policy `ordered_single`), reduces it through `ChairCommandService.reduce`
(re-validating every precondition against committed state), and commits via
`applyCommit`/`StepCommitter` — the identical path as any motion step.
Command completion/rejection is applied by the owning step's commit
(`chairCommandResults` effect). Document position-paper commits and the e2e
seeds use fenced attempt commits through the same `commitStep` machinery.

**3. Room and document privacy is backend-enforced.** Public viewers receive
only public/system runtime events over SSE and filtered moments; private
documents (working papers, position papers), room messages, and direct notes
are never served to public viewers (view-scoped queries and `viewOf` guards
on every endpoint). `publicEventsContainNoPrincipalIdentity` and
`publicProjectionContainsNoPrivateData` are integrity checks.

**4. All multi-LLM loops are bounded.** Every delegate loop is bounded by the
provider opportunity timeout; no new unbounded loop was introduced. Human
action submissions never start a loop.

**5. Human delegate extension points retain no worker while waiting.**
Participation windows open around worker loops and settle in the loop's
`finally`; a human submission lands in `delegate_action_submissions` and is
consumed without blocking any worker. Integrity check
`humanOpportunityHasNoActiveWorkerAttempt` flags any open window whose opening step already committed (a leaked wait).

**6. Public and omniscient exports are reproducible.** Exports use one
read-transaction snapshot, canonical JSON, stable record ordering, and a
verified staging rename; repeated exports of unchanged state are
byte-identical. Public exports omit the private Phase-7 tables (direct
notes, deliveries, submissions, controller assignments) and principal
identity; audit exports include them while stripping provider wire bodies.
Covered by `export-descriptors.test.ts` (public-vs-audit) and
`documents:verify`.

**7. The full deterministic conference sequence passes E2E.** The prod-bundle
suite (62 tests) covers every stage of the spec sequence: preparation
completes; moderated caucus; motion window; unmoderated caucus with
multi-room negotiation; working-paper edits with structured operations;
conflict resolution; lock/submit; Chair approval; COTW; DR presentation with
questions and linked answers; return to the motion window; Chair-ordered
caucus open/close and adjournment; and export verification.

**8. Documentation and architecture diagrams reflect the implemented
system.** `docs/architecture.md` gains committee-session, chair-command,
controller-neutral-delegate, and export-audience sections;
`docs/operations.md` the chair-control endpoints and verify commands;
`docs/exports.md` the audience model; `README.md` the `documents:verify`
command.

## Phase 5 — Consultation of the whole (commit d834006)

- Domain: `ConsultationOfWholeSession` + `cotwSessionFromMotion`
  (`packages/domain/src/session.ts`); fair deterministic recognition,
  empty-floor policy, commit-only time accounting.
- Handler registered in the session registry; projection moment + mock
  handlers; `scenarios/cotw-2024/`; 16 unit + 3 integration tests.

## Phase 6 — Draft resolution presentation (commits 2c9f252, 75bdf5f)

- `draft_resolution_presentation` session, migration 026
  (`draft_resolution_questions`), tools/activities/reasons, handler +
  reducers, persistence effects, mock, `presentation-2024` scenario, 16 unit
  tests. `PresentDraftResolutionSchema.revision` minimum corrected to 0
  (revisions are 0-indexed).
- APIs: `GET /sessions/:id/questions`, `GET /documents/:id/presentations`.
- Projection: `document_presentation` + `question_exchange` moment kinds,
  dispatched on the committed domain type inside `publicProceeding`; the
  selected question and its linked answer share one moment id.
- UI cards (`DocumentPresentationCard`, `QuestionExchangeCard`), labels, and
  e2e (seed + script-motions seams gated by `MUN_E2E=1`).

## Phase 7 — Chair controls, UI, exports, hardening (commits 9f6f24e → 121a2a9)

- Migration 027: `chair_commands`, `delegate_messages`,
  `delegate_message_deliveries`, `delegate_control_assignments`,
  `participation_windows`, `delegate_action_submissions` (schema v27).
- `ChairCommandService`: accept with exact expectations (409
  `stale_expectations` otherwise), idempotent by command id, server-computed
  capabilities, per-action reducers; `delegate-control-service.ts`:
  assignments, windows, submissions, direct notes; position-paper workflow
  over the Phase-3 document substrate.
- Engine: coordinator priority claim + stale rejection at each advance;
  execution as a normal resolution; `releaseRunningChairCommand` on
  non-commit outcomes; windows opened/settled inside `runToolLoop`.
- API: chair-capabilities/chair-commands (operator), controllers,
  opportunities + submissions, notes, position-paper endpoints.
- UI: ChairControlPanel (server-driven forms, stale-retry-once),
  SessionStatusHeader, DocumentInspector, documents entry; state/capability
  invalidation on every committed step.
- SSE: `substream.moment_added|updated`, `document.updated`,
  `chair.capabilities_changed`, `delegate.opportunity_opened`; public
  subscribers never receive private-scope events.
- Exports: 7 new table descriptors; audience-aware public filter; integrity
  checks (`oneActiveControllerPerDelegate`,
  `humanOpportunityHasNoActiveWorkerAttempt`,
  `publicEventsContainNoPrincipalIdentity`); `pnpm documents:verify`.

## Final gate (11 commands, all green)

| Command | Result |
|---|---|
| `pnpm lint` | 0 issues |
| `pnpm typecheck` | 0 errors |
| `pnpm test` | 230/230 (22 files) |
| `pnpm test:integration` | 268/268 (49 files) |
| `pnpm build` | ok |
| `pnpm stream:verify` | ok (completed, no failures) |
| `pnpm substream:verify` | ok (3 rooms, 17 invariants) |
| `pnpm documents:verify` | ok (completed, no failures) |
| `pnpm scenario:validate` | 6/6 scenarios |
| `pnpm mock:smoke` | run completed + export written |
| `pnpm test:e2e:prod` | 62/62 (6.8m) |

## Notes / deferred

- GitHub Actions/CI runs were explicitly deferred by the user until all
  phases are implemented; the local gate above is the green signal.
- Commits 2c9f252 → 121a2a9 are unpushed to GitHub as of this report; push
  once the user confirms (PR #1 is open).
