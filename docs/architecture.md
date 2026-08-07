# Architecture

## Layers

The application layer (`packages/application`) owns orchestration: commands,
the coordinator, control intents, the activity executor, the stream
projector, and queries. It contains **no direct SQL** — every read and write
goes through `HarnessDatabase` (the persistence gateway, `packages/persistence`)
or the revision repositories beside it. The engine (`packages/engine`) reduces
provider results into resolution effects. Fastify, the CLI, and React contain
no parliamentary rules. SQLite is the only resume source; exports only read
committed records.

## Continuous runtime event spine

Every observable occurrence is appended to a durable, monotonically ordered
spine (`runtime_events`) with a `stream_seq` unique per run. Events carry an
`authority` (`authoritative` for committed-step output, `observational` for
in-flight activity/trace progress), a `visibility`, a `channel`, and a
structured payload. The spine is append-only: allocations happen inside one
transaction so sequences stay contiguous. SSE live streams and the stream
projection both consume the spine; `Last-Event-ID` resumes without missing or
duplicating events.

## Stream moments as projections

`stream_moments` is a materialized projection of the spine, rebuilt by
`CommitteeStreamProjector`. A moment has a stable id, a `first_stream_seq` /
`last_stream_seq` range, a `revision` (one moment updates in place instead of
emitting new rows), a `hierarchy_level` (`primary`, `secondary`, `ambient`,
`technical`), a visibility, and kind-specific metadata. Steps project as
`step_boundary` moments carrying the attempt id and stream range; activity
moments carry the activity id. Moments are authoritative ordering anchors for
the UI; they are always derived and can be rebuilt (`rebuildProjection`).

## Activities versus invocations

An **invocation** is a legacy transport record: one provider call window
(request, tool calls, messages) keyed by the old v1 chain. An **activity** is
the first-class entity: it belongs to a step attempt, has a type, trigger,
status, outcome, summary, and a stream range, and it owns a persisted trace
tree. The system never treats an invocation id as an activity id; invocations
carry their owning `activity_id` where they are still exposed for audit and
comparison (v1 endpoints remain for the comparison period, §30.17).

## Trace-node persistence

Each activity owns a flat, persisted tree (`activity_trace_nodes`): nodes have
stable ids, an explicit `parent_node_id`, an ordinal, a `node_type`
(`trigger`, `provider_call`, `tool_call`, `artifact`, …), a revision, status,
label, and input/output JSON refs. The frontend loads the tree from
`/api/v2/.../trace` and renders it recursively — it never infers hierarchy
from raw provider or tool tables.

## Step attempts versus committed steps

A **step attempt** is a fenced worker run over one resolution step: it records
its intended `step_seq`, phase-before, resolution type, worker owner and
epoch, stream range, and failure JSON. Only a successful attempt **commits** a
`resolution_steps` row, which carries the attempt link, state-before/after
hashes, effects, and the stream range. Failed, cancelled, and abandoned
attempts are preserved and inspectable but never authoritative.

## Coordinator and control semantics

The `RunCoordinator` runs per-run loops that acquire a lease, execute the next
attempt, and commit. Control actions (`play_next`, `pause_after_step`,
`start_auto`, `stop_now`, `resume`) are short transactions written to
`run_control` (`desired_state`, `execution_mode`, `control_revision`); the
coordinator observes them at the next boundary. `resume` recovers (abandons a
dead worker's attempt, preserving its records) and leaves `desired_state =
paused` — it never silently re-enters execution.

## Worker fencing

Leases live on `run_control`: `worker_owner`, `worker_epoch`,
`lease_expires_at`, `heartbeat_at`. Acquisition compares and bumps the epoch;
heartbeats extend the lease only while the owner and epoch still match. Every
attempt insert carries the epoch, and commit/abandon updates verify the epoch
(fencing tokens) — a stale worker's commit is rejected even if its lease has
not expired. Recovery never resets the epoch, so abandoned attempts cannot
collide with later attempts on `(run_id, intended_step_seq, worker_epoch)`.

## Crash recovery

On `resume`, the control service finds the active attempt: if its worker no
longer holds a live lease, it abandons the attempt and its activities,
invocations, and staged transport records (`record_state = 'abandoned'` —
records are marked, never deleted), then pauses. The committed state is
untouched; execution resumes from the newest committed snapshot with a fresh
attempt.

## Authoritative versus observational data

Committed-step output (resolution steps, effects, public proceedings) is
**authoritative** and immutable. In-flight activity progress, trace-node
updates, and transport records are **observational**: they carry
`record_state` (`staged` → `committed` at commit, or `abandoned` on
recovery). A cancelled or abandoned attempt's records remain inspectable but
are explicitly non-authoritative, including in audit exports.

## Visibility enforcement

Runtime events carry a visibility (`public`, `delegate_private`, `system`,
`internal`) at emission. The public transcript is derived only from committed
`public` events; private and system events never enter it. The web workspace
is omniscient for operators; the audit export marks record-level
authoritative state rather than relying on table membership.

## Projection rebuild

`pnpm stream:verify` and `app.rebuildProjection(runId)` replay the full spine
through the projector into `stream_moments` (versioned by
`projection_version`). A rebuild is idempotent and produces the same moments;
the CLI `verify` command additionally checks event continuity, activity
rooting, step/attempt links, projection equivalence, and integrity in a
temporary copy of the database.

## Stream architecture (§STREAM-01)

The public projection and the operator activity layer are separate,
server-owned surfaces:

- **Public proceeding projection** — `CommitteeStreamProjector` materializes
  `public`/`system` runtime events into `stream_moments` (committee events,
  step boundaries, control notices, attempt notices, presentations).
  Delegate-private and omniscient events never materialize (a §22.15 privacy
  boundary, not an omission); activity lifecycle events are emitted
  omniscient and therefore never project — operator activity status lives in
  the typed activity/trace API (`/api/v2/runs/:runId/activities/...`,
  `invocations`, `tool-calls`), which is the authoritative operator view.
- **Frontend proceedings composition** — the operator console combines both
  surfaces; it never reconstructs authority by parsing ids, because moments
  and activity resources carry `activityId`/`stepAttemptId`/`committedStepId`
  directly.

## Determinism

`run_seed:purpose:step_seq` feeds SHA-256 and xoshiro128** for every
procedural draw; the store retains the seed material and result in the trace.
Reduction uses provider completion order only to settle parallel work, never
to order committed effects.

## Committee sessions (Phases 5–6)

Sessions are first-class domain objects (`committee_sessions`), opened only
by a motion that passed validation or by a Chair command, and closed by the
session handler. Each kind is implemented by a registered handler
(`packages/application/src/sessions`), never by bespoke engine branches:

- **moderated/unmoderated caucuses** — floor rotation and room turns;
- **consultation of the whole** (Phase 5) — the whole committee on the
  floor, fair deterministic recognition, an empty-floor policy, and
  commit-only time accounting;
- **draft-resolution presentation** (Phase 6) — an approved FROZEN
  revision is presented by its sponsors; selected questions and their
  linked answers settle as one question exchange.

Sessions record their origin (`passed_motion`, `chair_command`,
`scenario_fallback`); committed session events project as their own moment
kinds (`document_presentation`, `question_exchange`). Speaker and
questioner identity are attribution-correct: the COTW speaker identity
survives through the listener batch (the speaker is never a listener), and
presentation questions resolve by `outcome.actorId` against a shared
non-sponsor selector, so persisted requester ids, fairness counters, and
public events always name the actual requester.

## Procedural Chair control (Phase 7)

Execution control (`play_next`, `start_auto`, …) is deliberately separate
from procedural control. Chair commands (`chair_commands`) are accepted
with exact expectations (`step_seq`, `phase`, `control_revision`,
`active_session_id`) and are executed by the coordinator with **priority**:
at each advance the engine claims the earliest accepted command whose
expectations still match committed state, plans it as a normal resolution
(one system `chair_ruling` activity), and commits it through the same
planner/reducer/committer path as any step — never a bypass. Commands whose
expectation window passed are rejected as stale. Server-computed
capabilities (`/chair-capabilities`) are the only eligibility source the
frontend may render.

## Controller-neutral delegates (Phase 7)

Every delegate has a controller type (`agent`, `human`, `assisted`) with one
active assignment at a time. Participation windows are durable opportunities
opened around worker loops (`motion_intent`, `procedural_vote`,
`floor_request`, `recognized_speech`, `substream_room_turn`,
`presentation_question`, `presentation_answer`); **no worker ever waits on a
human** — windows settle in the loop's `finally`, and human submissions land
in `delegate_action_submissions` without blocking anything. Direct notes
(`delegate_messages`) are distinct from deliberation-room messages and are
never part of the public projection; position papers are Phase-3 documents of
type `position_paper` owned by one delegate.

## Public versus omniscient export (Phases 7 + remediation)

Exports carry an audience (`public`, `operator_audit`, `delegate_private`).
A **public** export is allowlisted, not denylisted: it contains only public
committee facts — public events, motions and rulings, session lifecycle
rows (without the internal session state blobs), public ballots,
procedural draws, Chair orders, participation windows, presentation Q&A,
and public documents with parent-scoped children. Provider messages,
invocations, tool calls, telemetry, attempts, activities, trace nodes,
runtime events, steps, snapshots, agent sessions, room internals, private
documents, opportunities, submissions, controller assignments, direct
notes, and per-delegate files never appear, and run metadata is sanitized
of provider configuration. The **operator_audit** export includes the
private committee record (including per-delegate research banks,
notebooks, and session traces) but strips provider wire bodies and never
includes secrets. **delegate_private** is rejected until correctly
implemented. Exports of the same database are byte-reproducible
(`pnpm documents:verify`, `pnpm stream:verify`, `pnpm substream:verify`
rebuild projections and compare canonical outputs).

## Request principals and grants (remediation)

Protected endpoints resolve a `RequestPrincipal` from the request — the
operator token (`MUN_OPERATOR_TOKEN`, `X-MUN-View: omniscient`) or a
per-delegate bearer principal (`MUN_PRINCIPAL_TOKENS`, `X-MUN-Principal`)
— never from the request body. `requireOperator`, `requireDelegateGrant`,
and `resolveRepresentedDelegate` centralize the checks; a delegate may
act only for a delegation it represents (`X-MUN-Delegate` binding), and
submission bodies reject `principalId` (identity is server-derived).
Fastify validation runs with `removeAdditional: false` so unknown fields
are rejected rather than silently stripped, and response schemas are
per-status-code.

## Forced session closure and participation windows (remediation)

`close_active_session` and `adjourn_committee` delegate teardown to the
active session's handler (`forceClose`): rooms settle or go dormant,
presence clears, room opportunities and participation windows expire, and
the session closes inside one fenced resolution before returning to the
motion window or completing the run. Participation windows are durable
(`open → ready_to_settle → settling → settled | cancelled | expired`)
with a required-responder set; a human-controlled delegate's open window
defers the branch, releases the worker lease, and pauses the coordinator
instead of closing the window.
