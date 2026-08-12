# Operations

Use Node 22 or later and pnpm 10.

## Local checks

Run `pnpm db:migrate`, `pnpm scenario:validate`, and `pnpm mock:smoke` for a
credential-free local check. Run `pnpm stream:verify` (committee projection),
`pnpm substream:verify` (room projections), and `pnpm documents:verify`
(document milestones, revision continuity, and Phase-7 integrity) — each in a
temporary copy of the database, exit code 5 when a check fails. Start the API
with `pnpm tsx apps/api/src/index.ts` and the web client with
`pnpm --dir apps/web vite`.

## Chair controls

Procedural control uses a separate command type from execution control:

- `GET /api/v2/runs/:runId/chair-capabilities` (operator) — the server
  computes per-action eligibility, eligible targets, and constraints; the
  frontend never infers them.
- `POST /api/v2/runs/:runId/chair-commands` (operator, Idempotency-Key) —
  accepts a command only when its expectations match committed state
  exactly; otherwise `409 stale_expectations` with the actual values. The
  engine executes accepted commands on its next advance with coordinator
  priority; stale accepted commands are rejected automatically.
- `close_active_session` / `adjourn_committee` delegate teardown to the
  active session's handler (`forceClose`): rooms settle or go dormant,
  presence clears, room opportunities and participation windows expire,
  and the session closes in one fenced resolution before returning to the
  motion window (or completing the run on adjournment).

Delegate-facing surfaces: controller assignments
(`/controllers`), durable opportunities (`/opportunities`), action
submissions (`/opportunities/:id/submissions`), direct notes (`/notes`), and
the position-paper workflow (`/delegates/:id/position-paper`).

## Security model

- **Operators:** `MUN_OPERATOR_TOKEN` (default `e2e-operator-token` in e2e)
  authenticates operator surfaces via `Authorization: Bearer`. There is no
  view-selection header and no spectator mode (§14): the operator console
  is the only application, and anonymous requests to every run surface are
  rejected (`principal_required`). Event-level visibility
  (public/system/delegate_private) remains domain semantics for
  transcripts, exports, and agent context — never a user-selectable mode.
- **Principals:** `MUN_PRINCIPAL_TOKENS` maps a token to a principal, carried
  by the same `Authorization: Bearer` header. `X-MUN-Delegate` binds a
  principal to a specific delegation, and every represented-delegate
  request must match a persisted grant (`store.principalGrantRows` /
  `delegateControlService.delegateGrantsFor`). A principal cannot act for a
  delegation it does not represent.
- **Submissions:** the request body never carries `principalId`; identity
  is server-derived from the authenticated principal and the represented
  delegate. Opportunity revision is required and validated; stale
  submissions receive a stable `stale_submission` rejection.
- **Validation:** unknown body fields are rejected (Fastify ajv runs with
  `removeAdditional: false`), and every endpoint documents the status
  codes it can actually emit.
- **Human delegates:** a human-controlled delegate's participation window
  defers the branch (`deferred` outcome, `awaiting_delegate_input`), the
  worker lease is released, and the coordinator pauses — no worker waits
  on a human. A validated submission triggers the internal
  `continue_deferred` transition (never a public control command): once
  every required responder for the open window has a validated/consumed
  response, the run wakes with its prior execution mode and step budget
  preserved, the next attempt settles the window, and a manual-mode run
  pauses again when the budget is consumed. Partial responses never wake
  the run, and `stop_now` remains authoritative (a stopped run is never
  woken by a submission). Human submissions normalize to the same terminal
  tool-call shape as agent results. Humans cannot execute Chair commands
  (those run as system `chair_ruling` activities with zero delegate
  invocations).

## Provider setup

Set `OPENCODE_GO_API_KEY` only to enable OpenCode Go, or save the key from the
web **Settings** page (stored server-side, restart-safe; the environment key
takes precedence when both are present). Set
`MUN_PROVIDER_ENDPOINT` for a non-default provider endpoint (HTTPS, or HTTP
only on localhost). Run
`pnpm tsx apps/cli/src/index.ts provider probe --provider opencode-go` before
a provider run. The adapter redacts authorization values from stored request
material; audit exports strip raw request/response bodies entirely.

## Coordinator workers

Each run gets one coordinator loop when a control action wakes it. The loop
acquires the worker lease, executes the next step attempt through the
activity executor, commits the attempt atomically, and returns to the control
state. `start_auto` runs until a natural boundary or pause; `play_next`
advances exactly one step; `stop_now` cancels open activities and halts.

## Leases and heartbeats

Leases are per-run rows on `run_control` (`worker_owner`, `worker_epoch`,
`lease_expires_at`, `heartbeat_at`). Acquisition bumps the epoch; the
coordinator heartbeats periodically and the lease expires after a TTL. A
worker that lost its epoch (or whose lease expired) is fenced: its commits
are rejected even if it still runs.

## Recovering a run

Use the control endpoint or the web workspace's Recover action — the
control verb is `recover` (structural remediation §16: the legacy `resume`
name was retired; there is no `resume` control action anymore). Recovery
abandons any attempt whose worker no longer holds a live lease, preserves its
records as `record_state = 'abandoned'`, and leaves the run paused at the
newest committed snapshot. The run then continues from that snapshot with a
fresh attempt. Recovery never deletes records and never resets worker epochs.

**Recovery never starts execution.** After a recovery the run is paused; the
operator explicitly issues `play_next` (one step) or `start_auto` (run to a
boundary) to execute. The preparation-review transitions (`approve_review`,
`return_for_revision`) internally use `start_auto`, never recovery.

## Inspecting abandoned attempts

Select the step that failed (Step inspector shows its attempt, stream range,
activities, effects, and state hashes) or the preserved activity (Activity
inspector loads its persisted trace tree). The audit export includes
step_attempt, activity, and activity_trace_node records with an explicit
`authoritative` flag — abandoned and cancelled attempts appear but are marked
non-authoritative. The v1 raw endpoints (`/api/v1/runs/:id/invocations`,
`provider-calls`, `tool-calls`, `traces`, `context`) remain available for
comparison and debugging.

## Rebuilding the stream projection

Run `pnpm tsx apps/cli/src/index.ts verify` (temporary-copy verification) or
call the application `rebuildProjection(runId)` — used automatically by
`stream:verify` — to replay the whole spine into `stream_moments`. Rebuilds
are idempotent and versioned by `projection_version`.

## Verifying integrity

`pnpm tsx apps/cli/src/index.ts db integrity <run-id>` checks foreign keys,
quick checks, committed step continuity, snapshot hashes, and — since
structural remediation §19 — that no committed session history needed
materialization repair (`sessionHistoryNeedsNoRepair`). Repaired committed
history (legacy malformed transcripts or an impossible committed invariant
violation) is never silently hidden: each repaired message is recorded in
`agent_session_history_repairs` and listed by
`diagnostics.sessionHistoryRepairs(runId)`. The web Diagnostics page runs
the same checks.

## Remote binding restrictions

The API binds to `127.0.0.1` (`MUN_HOST`, `MUN_PORT`) by default. Provider
endpoints must be HTTPS, or HTTP only on localhost; a non-loopback HTTP
provider endpoint is rejected. Scenario manifests reject unsafe paths,
duplicate IDs, changed hashes, late knowledge dates, and non-HTTPS external
sources — no run performs web research. Back up the SQLite database while the
API is stopped or with SQLite backup tools.
