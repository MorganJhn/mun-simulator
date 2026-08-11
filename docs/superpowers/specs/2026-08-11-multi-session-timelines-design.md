# Multi-session conference schedules and branching timelines

Date: 2026-08-11
Status: approved design

## Objective

Replace the current preparation → one continuous conference → complete lifecycle with a scheduled Model United Nations conference made of multiple Committee Sessions. A scenario defines the timetable, delegate expectations, deadlines, and document/voting policy. Each completed preparation or Committee Session becomes a durable checkpoint. A user can continue to the next session or create an alternate timeline from any completed checkpoint without creating another run or deleting the abandoned future.

The run remains the boundary of one conference. Different runs created from the same scenario never share a timeline graph.

## Terminology

- **Committee Session**: one scheduled conference sitting visible in the timetable. Internally this is a `scheduled_session`.
- **Proceeding block**: one motion-created moderated caucus, unmoderated caucus, consultation of the whole, or draft-resolution presentation. This is the concept currently called a committee session in the runtime.
- **Milestone**: a scheduled delegate expectation, deadline, or dais action inside a Committee Session. It is not a rollback checkpoint.
- **Checkpoint**: the completed preparation boundary or the completed boundary of a Committee Session.
- **Branch**: one timeline inside a run. The root branch starts the conference; rollback creates a child branch from a checkpoint.

The existing low-level `committee_sessions` persistence surface remains the proceeding-block substrate during migration. Domain and UI copy must stop calling those records Committee Sessions.

## Scenario schedule

The scenario snapshot gains a conference schedule:

```ts
interface ConferenceSchedule {
  sessions: ScheduledSessionDefinition[];
}

interface ScheduledSessionDefinition {
  id: string;
  title: string;
  objectives: string[];
  blockLimit: number;
  milestones: ScheduleMilestoneDefinition[];
}

type MilestoneAnchor =
  | { kind: 'session_start' }
  | { kind: 'after_block'; block: number }
  | { kind: 'session_end' };
```

Milestones use structured kinds rather than free-text-only rules. Initial kinds are:

- `working_paper_expected`
- `bloc_merger_expected`
- `draft_resolution_expected`
- `draft_resolution_deadline`
- `draft_resolution_presentation_expected`
- `substantive_vote_expected`
- `custom_expectation`

Every milestone has delegate-facing guidance and a structured success criterion. Most milestones are informational and are recorded as `met`, `partially_met`, `missed`, or `blocked`. Enforcement is explicit. The initial enforced action is `freeze_draft_resolutions`; a substantive-vote milestone creates a dais selection hold instead of automatically choosing documents.

Validation requires at least one Committee Session, unique stable IDs, a positive block limit, valid `after_block` anchors not exceeding the block limit, and a final session with a valid completion path.

### Default AI-MUN timetable

New scenarios start with four sessions:

1. **Opening debate and bloc formation** — four proceeding blocks; working papers expected by the end.
2. **Working-paper development and mergers** — four proceeding blocks; bloc consolidation tracked.
3. **Draft-resolution completion** — four proceeding blocks; the DR deadline occurs after block three, freezes every existing DR, and closes new DR creation.
4. **Presentation, debate, and voting** — three proceeding blocks; approved DR presentations are expected and the session-end vote milestone asks the dais to select the voting slate.

All values remain editable in Scenario Studio and are snapshotted when a run is created.

## Draft-resolution governance

The scenario gains a DR policy:

```ts
interface DraftResolutionPolicy {
  maxActiveDraftResolutions: number;
  minSponsors: number;
  minSignatories:
    | { mode: 'absolute'; count: number }
    | { mode: 'percentage'; percentage: number };
  requiredPreambulatoryClauses: number;
  requiredOperativeClauses: number;
}
```

Defaults are two active DRs, one sponsor, signatories equal to 20% of the roster rounded up, one preambulatory clause, and one operative clause.

Active-cap membership includes draft, active, consolidating, submitted, and approved DRs. A terminally rejected or withdrawn DR releases its slot. The cap is checked by the authoritative document service, not the UI.

Sponsor and signatory membership is authoritative metadata and is never inferred from document text:

- A delegation may sponsor at most one active DR across the run.
- A delegation may sign multiple DRs.
- Sponsor and signatory roles are mutually exclusive on the same DR.
- Becoming a sponsor removes the same delegation's signature on that DR atomically.
- A delegate may add or remove only its own role.
- Submitted, approved, or deadline-frozen DRs reject role changes.

Agents receive explicit sponsorship and signature tools. The tools operate on the calling delegate only and generate structured role-change records and audit events.

DR submission validates the current document revision, deadline state, title/topic, required clause counts, minimum sponsors, and minimum signatories. The signatory rule is evaluated against the run's snapshotted roster. Failed checks return structured criteria failures that agents and users can inspect.

At the enforced DR deadline, all existing DRs become frozen, role changes stop, and new DR creation is rejected. A frozen DR that did not meet submission criteria remains visible as a missed/ineligible draft.

## Run lifecycle

Preparation completion creates an immutable preparation checkpoint, then automatically opens the first scheduled Committee Session.

The procedural state tracks the active scheduled-session instance, completed block count, schedule cursor, evaluated milestones, and hold reason. A proceeding block increments the count only after its durable close step commits. Once the configured limit is reached, the scheduled session closes. The user or Chair may end it early only at a natural block boundary.

Milestones fire deterministically when their anchor is reached. Wall-clock time is never used. An enforced milestone and its result commit in the same fenced resolution path as other authoritative changes.

At a Committee Session boundary the engine:

1. Closes at a natural proceeding-block boundary.
2. Applies session-end milestone enforcement.
3. Compiles deterministic facts and delegate metrics.
4. Invokes the Chair summarizer.
5. Commits an immutable phase checkpoint.
6. Enters `session_hold` and pauses the run.

No delegate or Chair-agent execution occurs during a hold. The user may inspect history, continue, roll back, or end the conference. Continuing creates fresh conference agent generations for the next scheduled session while retaining the authoritative memories and artifacts from the active lineage. The final session presents **Complete conference** instead of **Continue**.

## Branch ledger and checkpoints

The selected architecture is a first-class branch ledger within one run.

Core persistence entities are:

- `run_timeline_branches`: root/child relationship, fork checkpoint, ordinal, deterministic branch seed, active/inactive status.
- `run_scheduled_session_instances`: one execution of a schedule session on a branch, including block progress and open/close steps.
- `run_phase_checkpoints`: immutable preparation/session boundary, procedural snapshot, state manifest, hashes, and committed step.
- `run_milestone_outcomes`: structured evaluation and enforcement result.
- `run_phase_summaries`: deterministic facts, narrative status/content, and evidence references.
- `run_delegate_phase_metrics`: bounded per-delegate session aggregates.

`runs` stores the active branch and latest active checkpoint. `resolution_steps` gains branch ownership, branch-local sequence, and optional scheduled-session-instance ownership. The existing run-wide step sequence remains globally monotonic so audit and runtime-stream invariants remain intact.

A branch's visible lineage is its ancestor path through the fork checkpoint plus its own later steps. The abandoned future remains immutable and queryable but is not part of the new branch's active view.

Checkpoint manifests reference immutable artifact versions and small branch-scoped mutable heads. On rollback, the system creates copy-on-write head projections for the new branch rather than copying transcripts, source content, document bodies, or full agent histories. Branch-sensitive surfaces include document status/roles, memory heads, delegate aggregates, rooms/channels, crises, participation/control state, and active agent generations. Mutable in-place state that cannot represent two futures must become append-only or branch-scoped as part of this work.

Rollback is accepted only when the run is quiescent: paused or on hold, with no active attempt or unsettled authoritative command. It always targets a completed phase checkpoint. It never truncates data.

The new branch seed is derived from the run seed, checkpoint ID, and branch ordinal. This makes an alternative branch differ from its abandoned future while remaining reproducible.

## Agent continuity, recall, and storage

Every scheduled Committee Session begins fresh conference agent sessions. Prompts are seeded with:

- The preparation brief/research bank and current private notebook.
- Compact Chair summaries and relevant public facts from ancestor checkpoints.
- A bounded recent-event window.
- Current document revisions, status, sponsor/signatory metadata, and milestone outcomes.
- The full future timetable and current-session expectations.
- Relevant private notes, channels, or crisis state permitted by visibility rules.

The full historical record remains durable but is not replayed into prompts. Checkpoint context packs contain summaries and immutable revision references. Common ancestor packs are shared between branches. Older per-session conversation history may be compacted after its checkpoint is durable; the original tool/provider audit records remain available to diagnostics and export.

Recall assembly is relevance- and budget-aware. It prefers current artifacts, unresolved commitments, the immediately prior session, and evidence cited by Chair summaries. This balances delegate continuity against provider context, database reads, and storage growth.

## Chair phase summaries

Every completed phase first produces deterministic facts:

- Speeches and speaking distribution.
- Topics and referenced agenda concepts.
- Motions and proceeding blocks.
- Document/revision/contribution activity.
- Sponsor and signatory changes.
- Milestone outcomes.
- Procedural and substantive votes.
- Per-delegate voting record and recurring alignment.

A Chair-agent invocation turns those facts into a concise narrative. It may not mutate conference state. Claims carry evidence references to committed events, documents, or ballots. The summary is immutable for its branch/checkpoint.

Chair-generation failure does not fail or block the checkpoint. The deterministic facts commit with narrative status `unavailable` and a visible reason. A later regeneration, if added in a future pass, would create another version rather than overwrite the checkpoint summary; regeneration is not part of this implementation.

## Substantive voting

The existing ballot system handles procedural motion ballots only. This pass adds a distinct substantive DR ballot flow.

When a voting milestone is reached, the run enters `session_hold` with reason `awaiting_voting_slate`. The user selects eligible approved/presented DRs. The selection is an optimistic-concurrency guarded Chair command.

For every selected DR, the engine opens a substantive ballot, collects yes/no/abstain choices, and commits the result. Abstentions are excluded from the present-and-voting denominator. The initial rule is a simple majority. Special veto, weighted voting, and committee-specific supermajorities are outside this pass.

Ballots record their kind and document target so procedural and substantive results cannot be confused. DR outcomes are `adopted` or `defeated`; dais rejection remains a separate document-review outcome. Voting facts feed the phase summary and delegate analytics.

## Journey canvas and workspace integration

The run gains a Journey screen using the approved horizontal canvas:

- Preparation and Committee Sessions are nodes.
- Completed and inactive branch paths are solid.
- The active node is emphasized.
- Future sessions on the active branch are dashed.
- Rollbacks visibly fork from their checkpoint.
- The graph is scoped to one run.

Selecting a node lazy-loads an inspector:

- Future: objectives, block limit, milestones, deadlines, and enforcement.
- Active: current block progress and upcoming milestones.
- Completed: Chair narrative, deterministic facts, milestone outcomes, documents, votes, and delegate activity.
- Inactive branch: the same historical detail plus branch state.
- Rollback-eligible checkpoint: a confirmation that creates a branch and deletes nothing.

During `session_hold`, Journey is the primary action surface. It presents Continue, Complete conference, rollback, or voting-slate controls as appropriate.

The existing Conference workspace becomes lineage-aware. Its header names the scheduled Committee Session and block count. Live mode always uses the active lineage. Users may open completed sessions and inactive branches in explicit read-only historical mode, then return to Live. Documents, proceedings, diagnostics, delegate detail, and summaries respect that selection.

The journey topology endpoint returns only topology, state, and compact counts. Node details and delegate analytics load on selection. This avoids loading full transcripts or all branch artifacts just to render the graph.

Scenario Studio gets a Conference schedule editor and DR-policy form. The Scenario Library and pre-run review show session count, block budget, major deadlines, voting plan, and DR constraints.

## API and concurrency

New operator APIs cover journey topology, node detail, continue/complete, rollback, voting-slate selection, and Scenario Studio schedule persistence. All mutations require command IDs plus expected run step, phase, active branch, and active scheduled-session instance. Existing lease/fencing machinery remains authoritative.

Rollback and continue are mutually exclusive commands at a hold. A racing loser receives a conflict and cannot create a second active branch or session. Branch activation, head materialization, command completion, runtime events, and run-pointer updates occur transactionally.

Agent role tools validate caller identity, opportunity, branch, document head, role exclusivity, deadline state, and idempotency. Errors identify the failed criterion without leaking private branch data.

## Compatibility and migration

Existing saved scenarios without a schedule inherit the four-session default and DR policy when loaded. Saving through Scenario Studio writes the explicit values.

Existing runs receive a synthetic root branch and a single legacy scheduled-session instance. They remain viewable and operable under the legacy lifecycle but do not gain rollback checkpoints retroactively. New multi-session behavior applies to runs created after the migration.

Scenario and run hashes include the full schedule and DR policy. Template and scenario snapshot immutability remains unchanged.

## Verification

Per the current UI-iteration instruction, the full automated test suite will not be run. Verification will include:

- Workspace typecheck.
- Migration and schema-load checks on a disposable database.
- Scenario YAML round-trip for schedules, milestones, and DR policy.
- Isolated API smoke coverage for session holds, continuation, rollback branching, DR cap/criteria/deadline, and substantive voting.
- Browser smoke coverage for Scenario Studio, pre-run review, Journey topology, node details, continue, voting selection, and rollback confirmation.
- Database inspection confirming one run with multiple branches, monotonic global steps, shared ancestor references, and preserved inactive futures.
- `git diff --check` and service health checks.

## Out of scope

- Rollback from arbitrary steps inside a phase.
- Editing a schedule after run creation.
- Combining graphs from different runs.
- Wall-clock conference scheduling.
- Security Council veto, weighted votes, custom supermajorities, amendments, or division of the question.
- Editing or regenerating committed Chair summaries.
