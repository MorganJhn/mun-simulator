# Multi-session Timelines Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add scenario-defined multi-session MUN timetables, phase checkpoints, same-run rollback branches, DR governance, substantive voting, Chair summaries, and a combined Journey schedule/graph.

**Architecture:** Keep one run as the conference boundary. Add a first-class branch ledger and immutable phase checkpoints; committed steps retain a run-global sequence and gain branch/session ownership. Resume from checkpoint manifests using copy-on-write mutable heads while immutable revisions and history remain shared.

**Tech Stack:** TypeScript, React, Fastify, TypeBox, YAML scenario files, SQLite migrations/repositories, TanStack Query, existing fenced simulation engine and runtime event spine.

## Global Constraints

- A graph contains exactly one run; runs sharing a scenario never share branches.
- Rollback targets completed preparation/session checkpoints only and never deletes history.
- Existing low-level motion-created sessions are proceeding blocks; scheduled MUN sittings are Committee Sessions.
- Schedules and DR policy are immutable run snapshots.
- Milestones support session start, after block N, and session end.
- DR deadlines are deterministic procedural anchors, never wall-clock timers.
- Existing runs remain readable and receive no retroactive rollback checkpoints.
- Do not run the full automated test suite per the current UI-iteration instruction; use typecheck, isolated API/database probes, and browser smoke verification.
- Preserve all unrelated dirty-worktree changes. Do not stage or commit implementation files.

---

### Task 1: Scenario schedule and DR policy contracts

**Files:**
- Create: `packages/scenario/src/conference-schedule.ts`
- Modify: `packages/scenario/src/index.ts`
- Modify: `packages/scenario/src/editor.ts`
- Modify: `packages/application/src/diagnostics-query.ts`
- Modify: `packages/application/src/index.ts`
- Modify: `apps/web/src/types.ts`

**Interfaces:**
- Produces: `ConferenceSchedule`, `ScheduledSessionDefinition`, `ScheduleMilestoneDefinition`, `DraftResolutionPolicy`, `DEFAULT_CONFERENCE_SCHEDULE`, `DEFAULT_DRAFT_RESOLUTION_POLICY`, and normalization/YAML helpers.
- Consumes: existing scenario loader/editor and scenario hash.

- [ ] **Step 1: Define canonical schedule types and defaults**

```ts
export type MilestoneAnchor =
  | { kind: 'session_start' }
  | { kind: 'after_block'; block: number }
  | { kind: 'session_end' };

export type ScheduleMilestoneKind =
  | 'working_paper_expected'
  | 'bloc_merger_expected'
  | 'draft_resolution_expected'
  | 'draft_resolution_deadline'
  | 'draft_resolution_presentation_expected'
  | 'substantive_vote_expected'
  | 'custom_expectation';

export interface ScheduleMilestoneDefinition {
  id: string;
  kind: ScheduleMilestoneKind;
  title: string;
  guidance: string;
  anchor: MilestoneAnchor;
  enforcement: 'none' | 'freeze_draft_resolutions' | 'select_voting_slate';
}

export interface ScheduledSessionDefinition {
  id: string;
  title: string;
  objectives: string[];
  blockLimit: number;
  milestones: ScheduleMilestoneDefinition[];
}

export interface ConferenceSchedule { sessions: ScheduledSessionDefinition[] }

export interface DraftResolutionPolicy {
  maxActiveDraftResolutions: number;
  minSponsors: number;
  minSignatories: { mode: 'absolute'; count: number } | { mode: 'percentage'; percentage: number };
  requiredPreambulatoryClauses: number;
  requiredOperativeClauses: number;
}
```

- [ ] **Step 2: Add strict normalization and validation**

Reject duplicate IDs, empty sessions, block limits outside `1..32`, `after_block` anchors outside `1..blockLimit`, nonpositive DR limits, and signatory percentages outside `1..100`. Missing legacy keys inherit the four-session/2-DR/1-sponsor/20%-signatory defaults.

- [ ] **Step 3: Load, hash, edit, and serialize the new fields**

Add `conferenceSchedule` and `draftResolutionPolicy` to `Scenario` and `ScenarioEditorDraft`. Read/write `conference_schedule` and `draft_resolution_policy` in `scenario.yaml`. Include both normalized values in the scenario hash and scenario-library summary.

- [ ] **Step 4: Verify scenario round-trip**

Run a TypeScript probe against a disposable scenario directory. Save a custom after-block deadline and absolute signatory rule, reload it, and assert exact normalized equality. Then run:

```bash
PATH=/opt/node-v22.17.0-linux-x64/bin:$PATH pnpm typecheck
```

Expected: exit 0.

### Task 2: Timeline/checkpoint persistence foundation

**Files:**
- Create: `migrations/048_add_run_timelines.sql`
- Create: `packages/persistence/src/timeline-repository.ts`
- Modify: `packages/persistence/src/database.ts`
- Modify: `packages/persistence/src/index.ts`
- Modify: `packages/persistence/src/run-repository.ts`
- Modify: `packages/persistence/src/step-repository.ts`
- Modify: `packages/domain/src/resolution-outcome.ts`
- Modify: `packages/contracts/src/run.ts`

**Interfaces:**
- Produces: `TimelineBranchView`, `PhaseCheckpointView`, `ScheduledSessionInstanceView`, `MilestoneOutcomeView`, `TimelineRepository` methods, and step ownership fields.
- Consumes: canonical schedule IDs from Task 1 and existing transactional `commitStep`.

- [ ] **Step 1: Add the branch-ledger migration**

Create tables `run_timeline_branches`, `run_scheduled_session_instances`, `run_phase_checkpoints`, `run_milestone_outcomes`, `run_phase_summaries`, and `run_delegate_phase_metrics`. Add nullable `active_branch_id` and `active_checkpoint_id` to `runs`. Add nullable `branch_id`, `branch_step_seq`, and `scheduled_session_instance_id` to `resolution_steps`, with indexes on `(run_id, branch_id, branch_step_seq)` and checkpoint parent lookups.

- [ ] **Step 2: Implement branch and checkpoint repository methods**

```ts
createRootBranch(input: { runId: string; seed: string }): TimelineBranchView;
createBranch(input: { runId: string; parentBranchId: string; forkCheckpointId: string; seed: string }): TimelineBranchView;
openScheduledSession(input: { runId: string; branchId: string; definitionId: string; ordinal: number; blockLimit: number }): ScheduledSessionInstanceView;
completeScheduledSession(input: { instanceId: string; closedStepId: string }): void;
insertCheckpoint(input: NewPhaseCheckpoint): PhaseCheckpointView;
lineage(runId: string, branchId: string): TimelineBranchView[];
topology(runId: string): TimelineTopologyRow[];
```

All methods enforce same-run parent/checkpoint ownership.

- [ ] **Step 3: Make run creation transactional with a root branch**

New runs create the root branch and set `runs.active_branch_id` in the same transaction as step-zero state and scenario/template snapshots. Existing rows with null branch pointers are treated as legacy runs.

- [ ] **Step 4: Attach branch/session ownership to every committed step**

Extend `commitStep` input with optional ownership derived from the current run/active scheduled session. Increment branch-local sequence independently while preserving current run-global `step_seq`, event sequence, and public sequence invariants.

- [ ] **Step 5: Verify migration and ownership**

Create a disposable database, migrate through 048, create a run, commit two steps, and inspect that one root branch exists and both steps have monotonically increasing global/local sequences.

### Task 3: Scheduled-session lifecycle and milestones

**Files:**
- Create: `packages/application/src/scheduled-session-service.ts`
- Create: `packages/application/src/milestone-service.ts`
- Modify: `packages/application/src/step-committer.ts`
- Modify: `packages/application/src/simulation-engine.ts`
- Modify: `packages/application/src/session-registry.ts`
- Modify: `packages/application/src/resolution-reducer.ts`
- Modify: `packages/application/src/resolution-planner.ts`
- Modify: `packages/domain/src/procedure.ts`
- Modify: `packages/domain/src/session.ts`
- Modify: `packages/contracts/src/run.ts`

**Interfaces:**
- Produces: `session_hold` and `substantive_voting` phases; `ScheduledSessionService.openFirst/openNext/closeCurrent`; milestone evaluation/enforcement decisions.
- Consumes: timeline repository from Task 2 and scenario schedule from Task 1.

- [ ] **Step 1: Extend procedural state without reusing `sessionCount`**

```ts
scheduledSession: {
  instanceId: string;
  definitionId: string;
  ordinal: number;
  blocksCompleted: number;
  blockLimit: number;
} | null;
scheduleCursor: number;
holdReason: 'session_complete' | 'awaiting_voting_slate' | null;
```

Retain the existing proceeding-block counter only for legacy IDs; remove its use as conference-completion policy for new runs.

- [ ] **Step 2: Open Session 1 after preparation checkpoint creation**

Preparation completion commits a checkpoint manifest and opens the first scheduled-session instance. Rework `conference_reset` so later scheduled sessions create fresh conference agent generations without erasing the durable notebook.

- [ ] **Step 3: Count only durably closed proceeding blocks**

In the shared session-closure decision, increment `blocksCompleted`. Evaluate `after_block` milestones after the increment. If the limit is reached, route to scheduled-session closure instead of `run_complete` or another motion window.

- [ ] **Step 4: Apply milestone enforcement through commit effects**

`draft_resolution_deadline` freezes every extant DR and writes a persistent run/branch deadline gate. `substantive_vote_expected` enters `session_hold` with `awaiting_voting_slate`. Informational milestones write structured outcome rows but do not force procedure.

- [ ] **Step 5: Enter a user hold at every session boundary**

The boundary commit closes the scheduled-session instance, creates its phase checkpoint, changes phase to `session_hold`, and changes run status to `paused`. Final-session hold exposes completion rather than continuation.

- [ ] **Step 6: Verify lifecycle with an isolated mock run**

Use a one-block/two-session disposable scenario. Advance preparation and one proceeding block. Inspect that the run pauses in `session_hold`, has a completed Session 1 checkpoint, and has not opened Session 2.

### Task 4: Continue and same-run rollback commands

**Files:**
- Create: `packages/application/src/timeline-command-service.ts`
- Modify: `packages/application/src/index.ts`
- Modify: `apps/api/src/routes/runs.ts`
- Modify: `apps/api/src/route-security.ts`
- Modify: `packages/contracts/src/run.ts`
- Modify: `packages/persistence/src/repositories.ts`
- Modify: branch-sensitive persistence repositories identified during implementation.

**Interfaces:**
- Produces: `continueRun`, `completeConference`, `rollbackToCheckpoint`, topology/detail queries and API schemas.
- Consumes: checkpoint manifest and ownership services from Tasks 2–3.

- [ ] **Step 1: Define guarded command contracts**

Every command includes `commandId`, `expectedStepSeq`, `expectedPhase`, `expectedActiveBranchId`, and `expectedScheduledSessionInstanceId`. Rollback also includes `checkpointId`; continue includes no client-selected session ID.

- [ ] **Step 2: Build checkpoint manifests and copy-on-write heads**

The manifest records procedural state plus immutable memory/document revision references and branch-sensitive head records. Implement a repository registry whose members can `capture(runId, branchId)` and `materialize(runId, newBranchId, capturedHead)` for documents/roles, delegate memory heads, rooms/channels, crises, participation/control state, and agent generations.

- [ ] **Step 3: Implement rollback transactionally**

Validate quiescence and checkpoint ownership, derive the branch seed, create the child branch, materialize heads, set it active, restore procedural state, create fresh agent generations, emit rollback runtime events, and complete the command in one transaction. The parent branch becomes inactive but no rows are deleted.

- [ ] **Step 4: Implement continuation/completion**

Continue opens the next schedule definition and moves through reset into the motion window. Complete is legal only at the final session hold and commits `run_complete`/`completed`.

- [ ] **Step 5: Add topology and lazy node-detail APIs**

```text
GET  /api/v1/runs/:runId/journey
GET  /api/v1/runs/:runId/journey/nodes/:nodeId
POST /api/v1/runs/:runId/journey/continue
POST /api/v1/runs/:runId/journey/complete
POST /api/v1/runs/:runId/journey/rollback
```

- [ ] **Step 6: Verify branch preservation**

Complete Session 1 and Session 2, roll back to Session 1's checkpoint, and assert one run, two branches, an active child, preserved old Session 2 rows, shared ancestor refs, and globally monotonic steps.

### Task 5: DR caps, criteria, deadlines, and delegate role tools

**Files:**
- Modify: `packages/domain/src/documents.ts`
- Modify: `packages/application/src/document-service.ts`
- Modify: `packages/application/src/execution/participation-execution.ts`
- Modify: `packages/application/src/activity-executor.ts`
- Modify: `packages/contracts/src/tools.ts`
- Modify: `packages/domain/src/tools.ts`
- Modify: `packages/providers/src/deterministic-mock.ts`
- Modify: `packages/persistence/src/document-template-repository.ts`
- Modify: document repositories used for roles/status.

**Interfaces:**
- Produces: DR policy validation, `set_draft_resolution_sponsorship`, `set_draft_resolution_signature`, and deadline gate queries.
- Consumes: scenario DR policy and active branch identity.

- [ ] **Step 1: Enforce the active DR cap and deadline in `createDocument`**

Count active-status DR heads on the active branch. Return `draft_resolution_cap_reached` at the cap and `draft_resolution_creation_closed` after the deadline.

- [ ] **Step 2: Add self-service role tool schemas**

```ts
set_draft_resolution_sponsorship: {
  opportunity_id: string;
  draft_resolution_id: string;
  action: 'join' | 'withdraw';
}
set_draft_resolution_signature: {
  opportunity_id: string;
  draft_resolution_id: string;
  action: 'sign' | 'withdraw';
}
```

- [ ] **Step 3: Enforce role exclusivity and sponsor uniqueness atomically**

Joining sponsorship checks that the caller sponsors no other active DR and removes its same-document signature in the same commit. Signing rejects current sponsors. Tools cannot name another delegate.

- [ ] **Step 4: Enforce structured submission criteria**

Evaluate required title/topic, clause counts, sponsors, signatories (absolute or roster-percentage rounded up), revision/hash, and deadline. Return a structured `criteria` array with required/actual values on failure.

- [ ] **Step 5: Freeze every DR at the deadline**

The milestone effect writes frozen/read-only status for all current DR heads and the branch deadline gate. Later content operations, role changes, submissions that did not already meet the boundary, and creation fail authoritatively.

- [ ] **Step 6: Verify governance through API/tool probes**

Exercise cap 2, sponsor exclusivity, multi-DR signatures, same-DR exclusivity, percentage rounding, successful submission, and post-deadline rejection.

### Task 6: Substantive DR voting

**Files:**
- Create: `packages/application/src/substantive-voting-service.ts`
- Create: `migrations/049_add_substantive_ballots.sql`
- Modify: `packages/persistence/src/database.ts`
- Modify: `packages/persistence/src/step-repository.ts`
- Modify: `packages/persistence/src/motion-repository.ts`
- Modify: `packages/domain/src/resolution-outcome.ts`
- Modify: `packages/application/src/simulation-engine.ts`
- Modify: `packages/application/src/resolution-planner.ts`
- Modify: `packages/contracts/src/run.ts`
- Modify: `apps/api/src/routes/runs.ts`

**Interfaces:**
- Produces: guarded voting-slate command, substantive ballot plans/reducers, ballot kind/target fields, and `adopted`/`defeated` DR outcomes.
- Consumes: existing `cast_vote` tool and session hold machinery.

- [ ] **Step 1: Add ballot kind and document target**

Migration 049 adds `ballot_kind` (`procedural_motion` or `substantive_document`) and nullable `document_id`. Backfill existing ballots as procedural.

- [ ] **Step 2: Add voting-slate selection API**

```text
POST /api/v1/runs/:runId/journey/voting-slate
```

Validate the hold, branch/session expectations, unique IDs, and approved/presented eligibility.

- [ ] **Step 3: Plan and settle substantive ballots**

For each selected DR, collect all roster votes using existing participation windows. Compute `yes > no`; abstentions are excluded. Persist per-delegate choices, totals, required majority, and outcome.

- [ ] **Step 4: Commit document outcome and resume boundary closure**

Mark DR outcome `adopted` or `defeated`, emit public Chair results, then finish session checkpoint creation and return to `session_hold` with reason `session_complete`.

- [ ] **Step 5: Verify procedural/substantive separation**

Inspect a run containing both kinds and confirm filters, exports, UI contracts, and summary metrics never treat one as the other.

### Task 7: Chair summaries and bounded recall packs

**Files:**
- Create: `packages/application/src/phase-summary-service.ts`
- Create: `packages/application/src/checkpoint-context-service.ts`
- Modify: `packages/application/src/execution/prompt-context.ts`
- Modify: `packages/application/src/activity-executor.ts`
- Modify: `packages/contracts/src/chair.ts`
- Modify: `packages/providers/src/deterministic-mock.ts`
- Modify: `packages/persistence/src/repositories.ts`

**Interfaces:**
- Produces: deterministic `PhaseFacts`, `DelegatePhaseMetric`, immutable summary record, and bounded `CheckpointContextPack`.
- Consumes: active-lineage event/document/ballot queries and checkpoint IDs.

- [ ] **Step 1: Compile deterministic facts with bounded SQL queries**

Aggregate the phase's step range into speeches, topic evidence, motions, blocks, document contributions, roles, milestone outcomes, and votes. Compute delegate voting records and repeated alignment from exact shared ballots.

- [ ] **Step 2: Add a non-authoritative Chair summary invocation**

The prompt receives only the deterministic fact packet and requests concise sections plus evidence IDs. The result cannot produce tools or effects. Persist `available` narrative on success or `unavailable` plus failure reason on error; either path completes the checkpoint.

- [ ] **Step 3: Build bounded agent recall packs**

Pack current artifacts, unresolved commitments, prior checkpoint summaries, relevant evidence, a bounded recent-event window, private memory, and future timetable. Reference common ancestor packs instead of duplicating their payloads.

- [ ] **Step 4: Start fresh agent generations per scheduled session**

Archive the prior conference generation after checkpoint commit. Initialize the next generation from the recall pack while keeping full audit/provider rows outside prompt history.

- [ ] **Step 5: Verify summary failure isolation and context bounds**

Force one Chair provider failure and confirm checkpoint/hold success with deterministic metrics. Inspect prompt telemetry to confirm no full-transcript replay.

### Task 8: Scenario Studio and pre-run UI

**Files:**
- Create: `apps/web/src/components/scenario/ConferenceScheduleEditor.tsx`
- Create: `apps/web/src/components/scenario/DraftResolutionPolicyEditor.tsx`
- Modify: `apps/web/src/components/ScenarioEditor.tsx`
- Modify: `apps/web/src/components/RunStartReview.tsx`
- Modify: `apps/web/src/components/CreateRunSheet.tsx`
- Modify: `apps/web/src/styles/scenario-editor.css`
- Modify: `apps/web/src/styles/runs.css`
- Modify: `apps/web/src/types.ts`

**Interfaces:**
- Produces: controlled schedule/policy editors using `ScenarioEditorDraft` from Task 1.
- Consumes: scenario save API and existing UI primitives.

- [ ] **Step 1: Add a Conference schedule Scenario Studio section**

Render ordered session cards with title, objectives, block limit, milestones, anchor controls, guidance, enforcement, add/duplicate/remove, and keyboard-accessible reorder controls.

- [ ] **Step 2: Add DR policy controls**

Expose cap, sponsors, signatory mode/value, and clause minima. Show the computed default signatory count for the current roster.

- [ ] **Step 3: Add inline validation and outline counts**

Prevent save for invalid anchors/IDs/limits. The inspector shows session count, total block budget, milestone count, enforced deadlines, DR cap, and signatory rule.

- [ ] **Step 4: Extend pre-run review**

Show the immutable schedule summary, major deadlines, voting session, and document rules before Start preparation.

- [ ] **Step 5: Browser-smoke the editor**

Create a scenario, reorder sessions, add an after-block deadline, switch signatory modes, save/reopen, and verify exact retained values without console errors.

### Task 9: Journey canvas and lineage-aware workspace

**Files:**
- Create: `apps/web/src/api/journey-queries.ts`
- Create: `apps/web/src/components/JourneyPage.tsx`
- Create: `apps/web/src/components/JourneyCanvas.tsx`
- Create: `apps/web/src/components/JourneyNodeInspector.tsx`
- Create: `apps/web/src/styles/journey.css`
- Modify: `apps/web/src/App.tsx`
- Modify: `apps/web/src/types.ts`
- Modify: `apps/web/src/components/CommitteeWorkspacePage.tsx`
- Modify: `apps/web/src/api/workspace-queries.ts`
- Modify: `apps/web/src/api/query-keys.ts`
- Modify: `apps/web/src/styles/app-workspace.css`

**Interfaces:**
- Produces: run-scoped journey topology/detail queries, mutation hooks, horizontal canvas, inspector, and historical lineage selection.
- Consumes: APIs from Tasks 4 and 6.

- [ ] **Step 1: Add route/navigation and bounded query hooks**

Add `journey` as a run-context page. Cache topology by run and node detail by run/node. Mutations invalidate run, journey, workspace, document, and control families only after success.

- [ ] **Step 2: Render the horizontal journey**

Lay out active lineage left-to-right, fork inactive branches under their parent checkpoint, and append dashed future schedule nodes only to the active branch. Provide horizontal scrolling, roving keyboard focus, and status labels independent of color.

- [ ] **Step 3: Build lazy node inspectors**

Future, active, completed, and inactive nodes render the distinct content defined in the spec. Completed delegate metrics include speeches, topics, motions, contributions, roles, votes, and alignment with evidence links.

- [ ] **Step 4: Add hold actions and confirmations**

Continue/Complete use current expectations. Rollback confirmation names the checkpoint and explicitly states that a new branch is created and no history is deleted. Voting-slate selection lists only eligible DRs.

- [ ] **Step 5: Make Conference workspace lineage-aware**

Live uses the active branch. Historical branch/session selection passes branch/session query parameters, disables all mutation controls, and shows a persistent read-only banner with Return live.

- [ ] **Step 6: Browser-smoke the full flow**

Run preparation → Session 1 → hold → continue → Session 2 → rollback to preparation. Verify the graph fork, inactive old future, active new Session 1, lazy summaries, read-only historical workspace, and no console/page errors.

### Task 10: Compatibility, export, and final verification

**Files:**
- Modify: `packages/export/src/index.ts`
- Modify: `packages/persistence/src/export-registry.ts`
- Modify: `packages/persistence/src/integrity-verifier.ts`
- Modify: `docs/architecture.md`
- Modify: `docs/configuration.md`
- Modify: files surfaced by final typecheck only when directly caused by this feature.

**Interfaces:**
- Produces: branch/checkpoint/session/summary exports and integrity checks.
- Consumes: all prior task contracts.

- [ ] **Step 1: Export branch-aware records**

Include topology, scheduled sessions, checkpoints, milestone outcomes, summaries, delegate metrics, and ballot kinds. The manifest identifies the active branch while preserving inactive timelines.

- [ ] **Step 2: Extend integrity verification**

Check one active branch per nonlegacy run, same-run parent/checkpoint ownership, branch-local sequence continuity, checkpoint hashes, valid active pointers, and global step/event continuity.

- [ ] **Step 3: Verify legacy compatibility**

Open a pre-048 run and confirm it remains readable as a synthetic single legacy timeline with no rollback action. Create a new run from a legacy scenario and confirm it receives explicit defaults.

- [ ] **Step 4: Run final checks**

```bash
PATH=/opt/node-v22.17.0-linux-x64/bin:$PATH pnpm typecheck
git diff --check
curl -fsS -H 'Authorization: Bearer dev-operator-token' http://127.0.0.1:4310/api/v1/scenarios
curl -fsS http://127.0.0.1:4311/
```

Expected: all exit 0. Do not run the full automated suite.

- [ ] **Step 5: Inspect the final database and UI evidence**

Capture one Journey screenshot and query a branched run to confirm one run ID, two branches, shared ancestor checkpoint, preserved old future, monotonic global steps, correct DR deadline enforcement, and substantive ballot outcomes.
