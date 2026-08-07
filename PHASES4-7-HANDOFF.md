# Phases 4–7 — Implementation, Remediation, and Acceptance Report

Branch: `phase-4-substreams`
Date: 2026-08-07
Scope: deliberation substreams (Phase 4 + Step 4A), consultation of the
whole (Phase 5), draft-resolution presentation (Phase 6), Chair controls,
delegate participation, and exports (Phase 7) — plus the revision
remediation (Part I–Part VII): central authorization, protected
administrative endpoints, principal-bound delegates, secure submissions,
operational controller dispatch, durable participation windows,
handler-owned forced session closure, COTW/presentation attribution
corrections, public-export allowlisting, and the expanded CI gate.

This report supersedes `PHASE4-HANDOFF.md` (Phase 4 + Step 4A) and
`PHASES5-7-ACCEPTANCE.md` (Phases 5–7), which remain as historical
records.

## Baseline and ending SHA

- **Pre-revision baseline:** `2763e7e` (Phases 5–7 complete; schema
  version 29; `PHASES5-7-ACCEPTANCE.md` green at that point).
- **Remediation commits (9):**

  | SHA | Summary |
  |---|---|
  | `6f82ded` | feat(auth): central request-principal and grant model with unit tests |
  | `7f3791e` | feat(auth): protect chair and administrative endpoints with operator principal gates |
  | `009235f` | feat(auth): bind represented delegates to principals for substream access |
  | `168dfa8` | feat(auth): secure delegate submissions with server-derived identity |
  | `2726161` | feat(execution): govern delegate execution by controller assignments with deferred human windows |
  | `5ab26aa` | feat(windows): durable window lifecycle with responder exposure and expired state |
  | `951bc82` | feat(remediation): handler-owned forced session closure |
  | `7c1d98d` | fix(remediation): COTW listener identity and presentation questioner attribution |
  | `7f0fcae` | fix(remediation): public exports are allowlisted, not denylisted |
  | `aeb7b1d` | docs(remediation): expand CI gate, update docs, fix e2e close contract |

- **Ending SHA:** `2c74603` (see §Final gate for the verification run on
  this commit; the CI job names and workflow are updated in the same
  series — see §CI).

## Migrations

`024_add_runtime_event_scope.sql` · `025_add_deliberation_rooms.sql` ·
`026_add_draft_resolution_questions.sql` ·
`027_add_chair_controls.sql` · `028_participation_window_revision.sql` ·
`029_delegate_suggestions.sql` ·
`030_participation_window_responders.sql` — **final schema version: 30.**

## Registered session kinds

`moderated_caucus`, `unmoderated_caucus`, `consultation_of_whole`,
`draft_resolution_presentation` (the registry map is the single source;
`registeredSessionKinds()` returns a defensive copy).

## Security model

- **Request principal** (`packages/application/src/visibility.ts`):
  `RequestPrincipal` unifies the operator token (`MUN_OPERATOR_TOKEN`,
  `X-MUN-View: omniscient`) with per-delegate bearer principals
  (`MUN_PRINCIPAL_TOKENS`, `X-MUN-Principal`). Every protected endpoint
  resolves the principal from the request, never from the body.
- **Grants:** `DelegateGrant`/`DelegatePermission` with
  `DELEGATE_PERMISSIONS` per controller type; `requireOperator`,
  `requireDelegateGrant`, `resolveRepresentedDelegate` centralize the
  checks. `store.principalGrantRows` persists grants;
  `DelegateControlService.delegateGrantsFor` exposes them.
- **Protected surfaces:** chair capabilities/commands (auth before
  idempotency), controllers, submissions, notes, position-paper, and the
  e2e seams require operator or an explicit grant. A delegate may act
  only for a delegation it represents (`X-MUN-Delegate` binding); a
  principal may not impersonate a delegation it does not represent.
- **Submissions:** `principalId` is rejected from the request body;
  identity is server-derived from the authenticated principal and the
  represented delegate. Opportunity revision is required and validated;
  stale submissions get a stable `stale_submission` rejection.
- **Fastify validation:** the default ajv `removeAdditional` is disabled
  (`removeAdditional: false`) so unknown body fields are rejected instead
  of silently stripped, and `anyOf` unions with
  `additionalProperties: false` are not corrupted. Response schemas are
  per-status-code (no catch-all `200` object schemas that serialize to
  `{}`), and every status code a handler can emit is declared.
- **Tests:** `tests/unit/authorization.test.ts` (9),
  `tests/integration/chair-security.test.ts` (6),
  `tests/integration/delegate-submission-auth.test.ts` (7), plus the
  impersonation and spoof-rejection coverage in
  `tests/integration/identity.test.ts` and
  `tests/integration/visibility.test.ts`.

## Human-controller status (accurate)

Human-controlled delegates are **operational**: controller assignments
(`agent` / `human` / `assisted`) govern execution, one active assignment
per delegate at a time (`oneActiveControllerPerDelegate` integrity check),
and the executor branches by controller type. A human's participation
window defers the branch (`DeferredAnswer { deferred: true,
blockingReason: 'awaiting_delegate_input' }`), the worker lease is
released (`abandonAttempt`), the coordinator pauses on a deferred
outcome, and the attempt is not committed. Human submissions land in
`delegate_action_submissions` and are normalized to typed terminal tool
calls (`terminalToolCallFor`), so reduction sees the same outcome shape
as an agent result. A human cannot execute Chair commands — Chair
commands run as system `chair_ruling` activities with zero delegate
provider invocations. No worker ever waits on a human:
`humanOpportunityHasNoActiveWorkerAttempt` asserts it.

## Participation-window lifecycle

`ParticipationWindowStatus`: `open → ready_to_settle → settling →
settled | cancelled | expired`. Windows are opened with the required
responder set (`required_delegate_ids`, migration 030); `windowView`
exposes `requiredDelegateIds` and the derived `receivedDelegateIds`
(computed from validated/consumed submission rows at view time — the
authoritative source). A deferred step (any delegate awaiting input)
never commits, so the window stays `open` — the window does not close
merely because one provider call returned. Duplicate command ids replay
exactly; the same id with different content returns 409. Migration 028
added the window `revision` column for optimistic concurrency on human
submissions.

## Forced session closure

`close_active_session` and `adjourn_committee` delegate teardown to the
active session's handler via the `forceClose` contract
(`session-registry.ts`): unmoderated caucuses settle rooms
(ephemeral → closed, persistent → dormant), clear presence, expire room
opportunities and participation windows, and emit `room_closed` events;
COTW clears speaker state and pending floor requests; draft-resolution
presentations mark the active question unanswered while the document
stays approved and frozen. All of it lands in one fenced resolution with
a single `run.completed`/`session.closed` outlet; adjournment then
completes the run. Covered by `tests/integration/forced-closure.test.ts`
(5 tests) plus unit coverage.

## COTW listener identity and presentation attribution

- **§10 COTW:** the committed speaker identity survives through the
  `listener_batch` stage (cleared only at listener settlement); the
  planner and reducer share one `listenerDelegates` helper and outcomes
  resolve by `outcome.actorId`. The speaker is never a listener, every
  non-speaker receives exactly one listener activity, synthetic notes
  name the speaker, and the speaker's context cursor is untouched by its
  own batch. Unit + `tests/integration/correctness-attribution.test.ts`.
- **§11 Presentation:** one shared `eligibleQuestioners` selector drives
  both the `question_window` planner and the reducer; questions resolve
  through `outcome.actorId`, so persisted `requester_delegate_id`,
  fairness counters, and public events all name the actual non-sponsor
  requester (sponsor outcomes are ignored). Deduplication is unchanged.

## Export audience behavior

`ExportAudience = 'public' | 'operator_audit' | 'delegate_private'`:

- **public:** an explicit allowlist of public committee facts only —
  public events, motions and rulings, session lifecycle rows (with the
  internal `config_json`/`final_state_json` state blobs stripped), public
  ballots, procedural draws, Chair orders, participation windows,
  presentation Q&A, and public documents with parent-scoped children
  (revisions, operations, comments, roles, locks, conflicts, workspace
  links). Never: provider messages, invocations, tool calls, context
  telemetry, attempts, activities, trace nodes, runtime events, steps,
  snapshots, agent sessions, source accesses, stream moments, run
  control, any room table, private documents, opportunities, submissions,
  suggestions, controller assignments, direct notes/deliveries,
  principal ids, or per-delegate files. Run metadata is sanitized
  (provider configuration stripped).
- **operator_audit:** the full forensic record (all tables) minus raw
  provider wire bodies; includes the per-delegate research banks,
  conference notebooks, and session traces.
- **delegate_private:** not implemented; `createExports` rejects it
  rather than emitting a wrong audience (§12.7).
- **Tests:** `tests/integration/export-privacy.test.ts` builds a
  mixed-privacy run (public events, invite-only + discoverable room
  messages, private working paper with content markers, position paper,
  public draft resolution, direct note, research bank, conference
  notebook, provider messages, human submission with a principal id) and
  asserts none of the markers, principal ids, invite-only room ids, or
  forbidden record types appear in any public file, that no
  `delegates/*/research-bank.md|conference-notebook.md|session-trace.jsonl`
  exist, that manifest hashes verify, and that repeated public exports
  are byte-identical.

## Verifiers and integrity

- `pnpm stream:verify` — committee projection replay + continuity +
  projection equivalence; exit 5 on mismatch.
- `pnpm substream:verify` — room projections, 3 rooms, 17 invariants.
- `pnpm documents:verify` — document milestones, revision continuity,
  Phase-7 integrity (`oneActiveControllerPerDelegate`,
  `humanOpportunityHasNoActiveWorkerAttempt`,
  `publicEventsContainNoPrincipalIdentity`,
  `publicProjectionContainsNoPrivateData`).
- `pnpm scenario:validate` — all packaged scenarios.
- `pnpm mock:smoke` — full mock run + export.
- Web Diagnostics page runs the same integrity checks per run.

## CI

`.github/workflows/ci.yml`:

- `quality` — lint, typecheck, unit tests, build, scenario validation.
- `procedure-integration` (renamed from `phase4-integration`) —
  `pnpm test:integration`, `pnpm stream:verify`, `pnpm substream:verify`,
  `pnpm documents:verify`, `pnpm mock:smoke`.
- `e2e` — production-bundle Playwright suite; fails when no tests are
  discovered.
- `CI Gate` (aggregate) requires every job.

The integration suite includes the §15.1 security regressions: chair
authorization, delegate impersonation rejection, principal/body spoof
rejection, public-export privacy, forced session teardown,
human-controller execution, COTW listener identity, and presentation
question attribution.

GitHub Actions evidence (run [31156777572](https://github.com/MorganJhn/mun-simulator/actions/runs/31156777572)):

- ending SHA: `eb1d147`
- workflow: CI (run 31156777572, `pull_request` on PR #1)
- jobs: `quality` success · `procedure-integration` success · `e2e` success · `CI Gate` success
- the run corresponds to the pushed head (headSha `eb1d147`), not an earlier commit.

## Final gate (11 commands, local)

| Command | Result (final SHA `2c74603`) |
|---|---|
| `pnpm lint` | 0 issues |
| `pnpm typecheck` | 0 errors |
| `pnpm test` | 230/230 (22 files) |
| `pnpm test:integration` | 268/268 (49 files) |
| `pnpm build` | ok |
| `pnpm stream:verify` | ok |
| `pnpm substream:verify` | ok (3 rooms, 17 invariants) |
| `pnpm documents:verify` | ok |
| `pnpm scenario:validate` | ok |
| `pnpm mock:smoke` | run completed |
| `pnpm test:e2e:prod` | 62/62 passed (8.3m) |

## Known limitations

- The 11-command local gate ran green on `2c74603`, and GitHub Actions
  ran green on the pushed head `eb1d147` (run 31156777572, all four jobs
  including `CI Gate`). A later docs-only push re-runs the same gate on
  the new head.
- E2E flake class: within one Playwright invocation the e2e API database
  accumulates across all 62 specs (it is wiped only at API boot), so
  late-running specs can time out on the Runs-page audit flood on
  memory-constrained machines. Every spec is green in isolation and the
  full suite passed 62/62 on the final SHA; a repeat full-suite run may
  show 1–3 late-suite timeouts of the same class (settings save-bar,
  shell run-to-completion, committee auto-follow).
- `delegate_private` exports are intentionally unimplemented (rejected).
- Deadlines on participation windows are not wall-clock enforced (the
  engine is step-driven); `expired` is produced by forced session
  closure.
- Commits after `2763e7e` are pushed to GitHub; PR #1 title and
  description now cover Phases 4–7 and the remediation (suggested title
  applied).
