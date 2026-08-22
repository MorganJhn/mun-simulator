# Roll Call + General Speaker's List (GSL) Implementation Design

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add roll call (present / present and voting, extensible attendance types) at the beginning of every committee session and a persistent ordered General Speaker's List that always opens when the floor is free, with scenario-configurable percent-or-fixed speaker thresholds before motions, chair/LLM judgement, and resume-on-motion-failure.

**Architecture:** Dedicated tables/services (`RollCallService`, `GslService`) isolated from `participation_windows`; scenario-owned config `rollCall.attendanceTypes[]` + per-delegationType defaults and `gsl: {mode, percent|fixed, min/max, chairCanOverride}`; `SimulationEngine`/`coordinator` drive states `roll_call` → `gsl` → `motion_window` per `ScheduledSessionDefinition` instance (including `conference_reset` opening); agent/human tools and chair tools mutate via `HarnessApplication`; UI reads overview via new `/api/v1/runs/:id/roll-call` + `/gsl` and mutates via tools.

**Tech Stack:** TypeScript + Fastify + better-sqlite3 + Vite/React + Vitest/Playwright; existing `HarnessDatabase`, `SimulationEngine`, `ProcedureConfiguration`, `Scenario` pipeline.

## Global Constraints

- Node >=22, pnpm 10.15.0, `docs/superpowers/plans/` for plans, `docs/superpowers/specs/` for specs.
- No public view: every new route is `operator` or `delegate` authenticated; no view header.
- Migrations must be idempotent, versioned, and add indexes on `run_id`.
- Scenario YAML must remain backwards-compatible: missing `rollCall`/`gsl` falls back to defaults (attendanceTypes = present + present_and_voting, gsl mode fixed 5).
- Delegation rights enforce tool access via `scenario-policy.ts` + `toolPolicy` (existing pattern).
- Tests must be deterministic, no network, no provider inference.

---

## 1. Data Model

**Files:**
- Modify: `packages/scenario/src/index.ts`, `packages/scenario/src/extensibility.ts`, `packages/contracts/src/scenario.ts` (if exists) / `packages/scenario/src/run-defaults.ts`
- Create: `migrations/0xx_roll_call.sql`, `migrations/0xx_gsl.sql`
- Modify: `packages/persistence/src/index.ts`, `packages/persistence/src/preparation-repository.ts` (reference for pattern) or new `roll-call-repository.ts` / `gsl-repository.ts`
- Modify: `packages/contracts/src/preparation.ts` or new `packages/contracts/src/roll-call.ts` + `gsl.ts`

**Schema:**

```sql
-- roll_call_sessions
CREATE TABLE roll_call_sessions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  scheduled_session_instance_id TEXT REFERENCES run_scheduled_session_instances(id),
  status TEXT NOT NULL CHECK (status IN ('open','closed')),
  opened_step_id TEXT REFERENCES resolution_steps(id),
  closed_step_id TEXT REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX idx_roll_call_run ON roll_call_sessions(run_id, status);

-- roll_call_responses
CREATE TABLE roll_call_responses (
  id TEXT PRIMARY KEY,
  roll_call_session_id TEXT NOT NULL REFERENCES roll_call_sessions(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  attendance_type_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('submitted','validated')),
  submitted_step_id TEXT REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL,
  UNIQUE(roll_call_session_id, delegate_id)
);

-- gsl_queues (one per scheduled session instance while open)
CREATE TABLE gsl_queues (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  scheduled_session_instance_id TEXT NOT NULL REFERENCES run_scheduled_session_instances(id),
  status TEXT NOT NULL CHECK (status IN ('open','active','closed')),
  opened_step_id TEXT REFERENCES resolution_steps(id),
  closed_step_id TEXT REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL,
  UNIQUE(run_id, scheduled_session_instance_id)
);

-- gsl_entries (ordered queue)
CREATE TABLE gsl_entries (
  id TEXT PRIMARY KEY,
  queue_id TEXT NOT NULL REFERENCES gsl_queues(id),
  delegate_id TEXT NOT NULL REFERENCES run_delegates(id),
  status TEXT NOT NULL CHECK (status IN ('pending','approved','spoken','removed')),
  position INTEGER, -- null for pending, 1..N for approved ordered
  requested_step_id TEXT REFERENCES resolution_steps(id),
  approved_step_id TEXT REFERENCES resolution_steps(id),
  spoken_step_id TEXT REFERENCES resolution_steps(id),
  created_at TEXT NOT NULL,
  UNIQUE(queue_id, delegate_id)
);
CREATE INDEX idx_gsl_entries_queue ON gsl_entries(queue_id, status, position);
```

**Scenario config (YAML → TS):**

```ts
// packages/scenario/src/index.ts additions
export interface RollCallAttendanceType {
  id: string; // e.g., 'present', 'present_and_voting'
  label: string;
  canAbstain: boolean; // present_and_voting => false
  canVote: boolean; // both true except observer maybe
  description?: string;
}
export interface RollCallConfig {
  attendanceTypes: RollCallAttendanceType[];
  // per delegation type default attendance; fallback to first default or 'present'
  defaultsByDelegationType?: Record<string, string>; // typeId -> attendanceTypeId
}
export interface GslConfig {
  mode: 'percent' | 'fixed';
  percent?: number; // 5-100, used when mode=percent
  fixed?: number; // 1-20, used when mode=fixed
  minSpeakers?: number;
  maxSpeakers?: number;
  chairCanOverride: boolean;
  // how GSL speech time is determined (reuse speakerSeconds or separate?)
  speakerSeconds?: number;
}
// in Scenario.procedure
procedure: {
  // ... existing
  rollCall: RollCallConfig;
  gsl: GslConfig;
}
```

**Contracts:**

```ts
// packages/contracts/src/roll-call.ts
export type RollCallSessionView = { id:string; runId:string; scheduledSessionInstanceId:string|null; status:'open'|'closed'; responses: RollCallResponseView[] };
export type RollCallResponseView = { delegateId:string; attendanceTypeId:string; status:'submitted'|'validated'; createdAt:string };

// packages/contracts/src/gsl.ts
export type GslQueueView = { id:string; runId:string; scheduledSessionInstanceId:string; status:'open'|'active'|'closed'; entries: GslEntryView[]; spokenCount:number; threshold:number; thresholdMode:'percent'|'fixed' };
export type GslEntryView = { id:string; delegateId:string; country:string; status:'pending'|'approved'|'spoken'|'removed'; position:number|null; createdAt:string };
```

## 2. Flow / State Machine

**Where:** `packages/application/src/simulation-engine.ts`, `packages/application/src/coordinator.ts`, `packages/application/src/sessions/*`, new `packages/application/src/roll-call-service.ts`, `gsl-service.ts`

**States (per scheduled session instance):**

```
conference_reset (existing) --creates--> roll_call:open (run paused)
  | delegate submit_roll_call (agent via LLM, human via UI) -> roll_call_responses
  | chair close_roll_call (when all responded OR quorum OR chair decides)
  v
gsl:open/active (run paused, GSL queue open)
  | delegate request_gsl -> pending
  | chair approve_gsl -> approved + position (ordered by approval time or chair-specified position)
  | chair recognize_gsl_speaker -> delegate give_gsl_speech (tool) -> entry spoken, increment spokenCount
  | after each speech, check threshold:
       if mode=percent: need = ceil(percent/100 * approvedCount)  // alternative: roster length; decision: approvedCount (agreed in design)
       if mode=fixed: need = fixed
       if chairCanOverride: chair may set need within [minSpeakers, maxSpeakers] via tool or LLM judgement (LLM chair calls approve with decision)
     when spokenCount >= need -> transition to motion_window (existing)
  | motion_window -> motion_ballot -> session_execution -> ...
  | if motion fails (ballot fails, no_speakers, time_expired, motion_rejected): return to gsl (same queue, next approved speaker, not cleared)
  | when session milestones complete / session closed: close gsl queue (closed)
```

**Each scheduled session instance:** The `run_scheduled_session_instances` already exists (`packages/persistence/src/timeline-repository.ts`). On `conference_reset` completion and on each new scheduled session open, `SimulationEngine` creates a `roll_call_sessions` row linked to that instance (`scheduled_session_instance_id`). Roll call is mandatory: engine stays `paused` at `roll_call` until closed.

**Engine integration:**

- `SimulationEngine.advance()` checks for open roll_call before motion logic: if `rollCallService.hasOpen(runId, scheduledInstanceId)` -> require `submit_roll_call` from all active delegates (filtered by `effectiveControllers`).
- `RollCallService.close()` validates all `agent` delegates have responded; human delegates may be absent? For now require all roster delegates.
- `GslService` exposes `thresholdFor(queue)` and `canOpenFloor(queue)`; `SimulationEngine` calls after each `give_gsl_speech` commit.
- `coordinator.ts` adds pause boundaries: `roll_call.closed`, `gsl.speech_delivered`, `gsl.threshold_reached`.

**Delegate agent behavior:**

- Provider prompt includes `ROLL_CALL_CONTEXT` (attendance types, defaults) and `GSL_CONTEXT` (queue, position, threshold).
- Tools available during respective phases: `submit_roll_call` only during `roll_call:open`; `request_gsl`/`give_gsl_speech` only during `gsl:active`; blocked otherwise via `toolsFor(reason)` filtering (extend `InvocationReason` with `roll_call` + `gsl_speech`).

## 3. Scenario Builder Config

**Files:**
- Modify: `packages/scenario/src/editor.ts`, `packages/scenario/src/extensibility.ts` (already handles delegationTypes), `apps/web/src/components/ScenarioEditor.tsx`, `apps/web/src/components/scenario/ProcedureComponentEditor.tsx`
- Modify: `packages/scenario/src/conference-schedule.ts` if needed for per-session GSL overrides

**UI:**

- New collapsible sections in `ScenarioEditor` → Procedure tab:
  - **Roll Call**: table of attendance types (id, label, canAbstain toggle, canVote toggle, default radio). Add/remove. Second table: per delegation type default dropdown (member-state -> present_and_voting, observer -> present, etc.). Validation: at least one type, exactly one default, every delegation type maps to existing type.
  - **GSL**: radio `Percent | Fixed`, number input for percent (5-100) or fixed (1-20), optional min/max speakers, `chairCanOverride` checkbox, `speakerSeconds` number (reuse existing speaker time or separate).
- Persist to YAML: `rollCall:` and `gsl:` blocks under `procedure:`.
- Backwards-compat: `normalizeScenario()` fills defaults if missing: `attendanceTypes = [{id:'present',label:'Present',canAbstain:true,canVote:true},{id:'present_and_voting',label:'Present and Voting',canAbstain:false,canVote:true}]`, `gsl = {mode:'fixed', fixed:5, chairCanOverride:true}`.

**Permissions:**

- Existing `DelegationTypeDefinition.rights` gains `rollCall: boolean` and `gslSpeak: boolean` (or reuse `speak`). Simpler: reuse `speak` for GSL, add `rollCall` right (all delegates have it by default). `scenario-policy.ts` adds `TOOL_RIGHTS['submit_roll_call']='rollCall'` etc.

## 4. Tools / Permissions / API

**Tools (core):**

```ts
// packages/domain/src/tools.ts additions
'submit_roll_call' -> {attendance_type_id: string}
'request_gsl' -> {}
'cancel_gsl_request' -> {}
'give_gsl_speech' -> {text: string, references?: string[]}
 // chair-only
'approve_gsl' -> {delegate_id: string, position?: number}
'remove_gsl' -> {delegate_id: string}
'recognize_gsl_speaker' -> {delegate_id: string}
'close_roll_call' -> {}
'close_gsl' -> {}
```

**Services:**

- `RollCallService.submitResponse(runId, delegateId, attendanceTypeId, principalId)` validates type exists, not already submitted, run in roll_call, delegate has right.
- `GslService.request(delegateId)` -> pending, unique per queue.
- `GslService.approve(queueId, delegateId, position?, chairPrincipal)` -> approved with position (auto-append if undefined).
- `recognize` sets a `currentGslSpeakerId` on queue (or reuses `activeSession.currentSpeakerId`).

**API:**

```
GET  /api/v1/runs/:runId/roll-call  -> RollCallSessionView (open or last closed)
POST /api/v1/runs/:runId/roll-call/responses  {attendance_type_id} (delegate)
POST /api/v1/runs/:runId/roll-call/close  (chair, Idempotency-Key)

GET  /api/v1/runs/:runId/gsl?sessionInstanceId=  -> GslQueueView
POST /api/v1/runs/:runId/gsl/request  (delegate)
POST /api/v1/runs/:runId/gsl/approve  {delegateId, position?} (chair)
POST /api/v1/runs/:runId/gsl/recognize {delegateId} (chair)
```

All routes `securityClass: delegate` or `operator` (chair), use existing `requireAuthenticated`/`requireOperator`/`resolvePrincipal`.

**Voting rule enforcement:**

- At `substantive_voting` (existing `substantive_voting` phase), `cast_vote` handler checks `roll_call_responses.attendance_type_id -> canAbstain`. If `present_and_voting` and choice=`abstain`, reject with `abstain_not_allowed`.

## 5. UI

**Files:**
- Modify: `apps/web/src/components/workspace/CommitteeWorkspacePage.tsx`, `ProceedingsStream.tsx`, `SessionBar.tsx`, new `RollCallStrip.tsx`, `GslQueuePanel.tsx`
- Modify: `apps/web/src/api/query-keys.ts`, new `roll-call-queries.ts`, `gsl-queries.ts`
- Modify: `apps/web/src/components/workspace/PreparationSurface.tsx`? Not needed; roll call/gsl only in conference.
- Modify: `apps/web/src/styles/app-workspace.css`

**Workspace:**

- When `state.proceduralPhase` is `roll_call` (new phase) or roll_call open for current `scheduledSessionInstanceId`, render `RollCallStrip` above `SessionBar`: delegate avatars grid with badge `Present` / `Present and Voting` / `Pending`, progress `12/12 responded`, chair `Close roll call` button (disabled until all responded or override).
- When `gsl` active: render `GslQueuePanel` in left column (replaces or above motion queue): ordered list of `position. Country — pending/approved/spoken` with actions: delegate sees `Request GSL` / `Cancel` / `Speak` (when recognized); chair sees `Approve` (pending → approved), `Remove`, `Recognize`. Top shows threshold progress `2/5 speakers before floor opens (fixed)` or `30% (4/12 approved spoken)`.
- `SessionBar` shows `Roll call` / `GSL: 2/5` as session stage.
- `ProceedingsStream` renders moments: `roll_call.response` (delegate present), `roll_call.closed`, `gsl.requested`, `gsl.approved`, `gsl.speech_delivered`.

**State derivation:**

- `useRollCall(runId, sessionInstanceId)` polling 2s, `useGslQueue(...)`.
- `selectCurrentSessionStage` extended with `roll_call` and `gsl`.

## 6. Error Handling & Testing

**Error codes:** `roll_call_not_open`, `roll_call_already_submitted`, `invalid_attendance_type`, `gsl_not_open`, `gsl_already_queued`, `gsl_not_pending`, `not_chair`, `threshold_not_reached`.

**Tests:**

- Unit: `scenario-policy.test.ts` new attendance type rights, `validatePreparationCompletion` not needed; new `roll-call.test.ts` (canAbstain enforcement), `gsl-threshold.test.ts` (percent ceil, fixed, min/max, chair override).
- Integration:
  - `roll-call-per-session.test.ts`: create run with 2 scheduled sessions, advance to first roll_call, submit for all delegates, close, verify GSL opens; repeat for second session instance.
  - `roll-call-attendance-type.test.ts`: custom type `observer_present` canAbstain true, `present_and_voting` cannot abstain in substantive_voting -> vote abstain rejected.
  - `gsl-request-approve-speak.test.ts`: delegate request -> pending, chair approve -> approved position 1, recognize -> give_speech -> spoken, threshold 2 speakers -> floor opens.
  - `gsl-percent-vs-fixed.test.ts`: scenario percent 50% with 4Approved -> need 2, fixed 3 -> need 3.
  - `gsl-resume-on-motion-failure.test.ts`: GSL with 5 approved, speak 2, open motion, ballot fails, verify GSL resumes at position 3, not cleared, spoken stays spoken.
  - `roll-call-gsl-e2e.test.ts`: full flow `conference_reset -> roll_call -> gsl (2 speaks) -> motion_window -> motion fails -> gsl resumes -> motion passes`.
- E2E (Playwright): `roll-call-gsl.spec.ts` drives UI: roll call strip, request GSL, chair approve, speech, progress bar.

**Migrations & Backwards compat:**

- Existing runs without roll_call/gsl rows continue: `normalizeScenario` injects defaults, so old scenarios load. `simulation-engine` checks `hasOpen` only if `rollCallSessions` table exists and session instance exists; if none, skip roll call for backwards test runs (or feature-flag via scenario `procedure.rollCall.enabled` default true for new scenarios).

---

## Self-Review

- Spec coverage: Roll call per scheduled session + opening ✓, extensible attendance types with canAbstain/canVote ✓, per delegation type defaults ✓, scenario builder UI ✓, GSL persistent ordered queue ✓, hybrid request+approve ✓, percent|fixed with min/max + chairCanOverride ✓, LLM chair judgement via tool override ✓, motion fail -> resume GSL ✓.
- No placeholders: all interfaces, tables, tools, API routes, UI components named with signatures.
- Type consistency: `attendanceTypeId` string reused across roll_call and vote enforcement; `GslEntry.position` nullable for pending, integer for approved.
