import { createHash } from 'node:crypto';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { now } from './database.js';
import type { Sqlite } from './repositories.js';
import { IdentityRepository } from './identity-repository.js';

export interface TimelineBranchView {
  id: string;
  runId: string;
  parentBranchId: string | null;
  forkCheckpointId: string | null;
  ordinal: number;
  seed: string;
  status: 'active' | 'inactive';
  createdAt: string;
}

export interface ScheduledSessionInstanceView {
  id: string;
  runId: string;
  branchId: string;
  definitionId: string;
  ordinal: number;
  title: string;
  status: 'open' | 'complete' | 'abandoned';
  blockLimit: number;
  blocksCompleted: number;
  openedStepId: string | null;
  closedStepId: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface PhaseCheckpointView {
  id: string;
  runId: string;
  branchId: string;
  kind: 'preparation' | 'committee_session';
  scheduledSessionInstanceId: string | null;
  stepSeq: number;
  state: Record<string, unknown>;
  stateHash: string;
  manifest: Record<string, unknown>;
  manifestHash: string;
  createdAt: string;
}

export interface NewPhaseCheckpoint {
  id: string;
  runId: string;
  branchId: string;
  kind: PhaseCheckpointView['kind'];
  scheduledSessionInstanceId: string | null;
  stepSeq: number;
  state: Record<string, unknown>;
  manifest: Record<string, unknown>;
}

function branchView(row: Record<string, unknown>): TimelineBranchView {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    parentBranchId: row.parent_branch_id === null ? null : String(row.parent_branch_id),
    forkCheckpointId: row.fork_checkpoint_id === null ? null : String(row.fork_checkpoint_id),
    ordinal: Number(row.ordinal),
    seed: String(row.branch_seed),
    status: String(row.status) as TimelineBranchView['status'],
    createdAt: String(row.created_at),
  };
}

function sessionView(row: Record<string, unknown>): ScheduledSessionInstanceView {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    branchId: String(row.branch_id),
    definitionId: String(row.definition_id),
    ordinal: Number(row.ordinal),
    title: String(row.title),
    status: String(row.status) as ScheduledSessionInstanceView['status'],
    blockLimit: Number(row.block_limit),
    blocksCompleted: Number(row.blocks_completed),
    openedStepId: row.opened_step_id === null ? null : String(row.opened_step_id),
    closedStepId: row.closed_step_id === null ? null : String(row.closed_step_id),
    createdAt: String(row.created_at),
    completedAt: row.completed_at === null ? null : String(row.completed_at),
  };
}

function checkpointView(row: Record<string, unknown>): PhaseCheckpointView {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    branchId: String(row.branch_id),
    kind: String(row.checkpoint_kind) as PhaseCheckpointView['kind'],
    scheduledSessionInstanceId: row.scheduled_session_instance_id === null ? null : String(row.scheduled_session_instance_id),
    stepSeq: Number(row.step_seq),
    state: JSON.parse(String(row.state_json)) as Record<string, unknown>,
    stateHash: String(row.state_hash),
    manifest: JSON.parse(String(row.manifest_json)) as Record<string, unknown>,
    manifestHash: String(row.manifest_hash),
    createdAt: String(row.created_at),
  };
}

export class TimelineRepository {
  constructor(private readonly db: Sqlite) {}

  createRootBranch(input: { runId: string; seed: string }): TimelineBranchView {
    // v2 Task 8 (§10.1): the ROOT consumes the first timeline_branch ordinal
    // from the namespace — otherwise the sequence (next=1) would hand out a
    // duplicate of the root's ordinal to the first fork.
    const ordinal = new IdentityRepository(this.db).reserve(input.runId, 'timeline_branch');
    if (ordinal !== 1) throw new Error(`Root branch ordinal must be 1, got ${ordinal}.`);
    const id = `${input.runId}_branch_001`;
    const createdAt = now();
    this.db.prepare('INSERT INTO run_timeline_branches(id,run_id,parent_branch_id,fork_checkpoint_id,ordinal,branch_seed,status,created_at) VALUES(?,?,NULL,NULL,1,?,\'active\',?)')
      .run(id, input.runId, input.seed, createdAt);
    this.db.prepare('UPDATE runs SET active_branch_id=? WHERE id=?').run(id, input.runId);
    return this.branch(id)!;
  }

  createBranch(input: { runId: string; parentBranchId: string; forkCheckpointId: string }): TimelineBranchView {
    const parent = this.branch(input.parentBranchId);
    const checkpoint = this.checkpoint(input.forkCheckpointId);
    if (!parent || parent.runId !== input.runId) throw new Error('The parent timeline branch does not belong to this run.');
    if (!checkpoint || checkpoint.runId !== input.runId || checkpoint.branchId !== input.parentBranchId) throw new Error('The fork checkpoint does not belong to the parent timeline branch.');
    // v2 Task 8 (§10.1): ONE reservation per branch — the durable ordinal
    // feeds the id, the seed AND the row. Never MAX(ordinal)+1, never a
    // second allocation inside the caller.
    const ordinal = new IdentityRepository(this.db).reserve(input.runId, 'timeline_branch');
    const id = `${input.runId}_branch_${String(ordinal).padStart(3, '0')}`;
    const seed = createHash('sha256').update(`${this.runSeed(input.runId)}:${input.forkCheckpointId}:${ordinal}`).digest('hex').slice(0, 32);
    this.db.prepare('INSERT INTO run_timeline_branches(id,run_id,parent_branch_id,fork_checkpoint_id,ordinal,branch_seed,status,created_at) VALUES(?,?,?,?,?,?,\'inactive\',?)')
      .run(id, input.runId, input.parentBranchId, input.forkCheckpointId, ordinal, seed, now());
    return this.branch(id)!;
  }

  private runSeed(runId: string): string {
    const row = this.db.prepare('SELECT seed FROM runs WHERE id=?').get(runId) as { seed: string } | undefined;
    return row?.seed ?? '';
  }

  activateBranch(runId: string, branchId: string, checkpointId: string | null): void {
    const branch = this.branch(branchId);
    if (!branch || branch.runId !== runId) throw new Error('The timeline branch does not belong to this run.');
    this.db.prepare("UPDATE run_timeline_branches SET status='inactive' WHERE run_id=? AND status='active'").run(runId);
    this.db.prepare("UPDATE run_timeline_branches SET status='active' WHERE id=?").run(branchId);
    this.db.prepare('UPDATE runs SET active_branch_id=?,active_checkpoint_id=?,updated_at=? WHERE id=?').run(branchId, checkpointId, now(), runId);
    // §timeline-061: the new branch gets a branch-owned head immediately.
    // The head snapshot is an immutable FORK COPY of the checkpoint's
    // branch snapshot (or the run root when the checkpoint has no
    // snapshot) — historical rows are never modified. The fork sits at the
    // run's CURRENT step seq (rollback does not rewind the run-global step
    // counter), so branch_step_seq == run.stepSeq holds on every branch and
    // the next committed step continues the sequence without collisions.
    const checkpoint = checkpointId ? this.checkpoint(checkpointId) : undefined;
    const source = checkpoint ? this.snapshotAt(runId, checkpoint.branchId, checkpoint.stepSeq) ?? this.snapshot(`${runId}_snap_root`) : this.snapshot(`${runId}_snap_root`);
    if (!source) throw new Error(`Cannot activate branch ${branchId}: no fork snapshot is available.`);
    const run = this.db.prepare('SELECT step_seq AS stepSeq FROM runs WHERE id=?').get(runId) as { stepSeq: number } | undefined;
    const forkSeq = run?.stepSeq ?? source.branchStepSeq;
    const forkId = `${branchId}_snap_fork`;
    this.db.prepare('INSERT INTO timeline_snapshots(id,run_id,branch_id,branch_step_seq,committed_step_id,parent_snapshot_id,state_json,hash,created_at) VALUES(?,?,?,?,NULL,?,?,?,?)')
      .run(forkId, runId, branchId, forkSeq, source.id, JSON.stringify(source.state), source.hash, now());
    this.upsertBranchHead(runId, branchId, { headStepId: source.committedStepId, headSnapshotId: forkId });
  }

  /** §timeline-061: immutable snapshot row. */
  snapshot(id: string): { id: string; runId: string; branchId: string; branchStepSeq: number; committedStepId: string | null; parentSnapshotId: string | null; state: Record<string, unknown>; hash: string; createdAt: string } | undefined {
    const row = this.db.prepare('SELECT * FROM timeline_snapshots WHERE id=?').get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: String(row.id),
      runId: String(row.run_id),
      branchId: String(row.branch_id),
      branchStepSeq: Number(row.branch_step_seq),
      committedStepId: row.committed_step_id === null ? null : String(row.committed_step_id),
      parentSnapshotId: row.parent_snapshot_id === null ? null : String(row.parent_snapshot_id),
      state: JSON.parse(String(row.state_json)) as Record<string, unknown>,
      hash: String(row.hash),
      createdAt: String(row.created_at),
    };
  }

  snapshotAt(runId: string, branchId: string, branchStepSeq: number): ReturnType<TimelineRepository['snapshot']> {
    const row = this.db.prepare('SELECT id FROM timeline_snapshots WHERE run_id=? AND branch_id=? AND branch_step_seq=?').get(runId, branchId, branchStepSeq) as { id: string } | undefined;
    return row ? this.snapshot(row.id) : undefined;
  }

  /** Root snapshot at branch_step_seq 0 (run bootstrap). */
  insertRootSnapshot(runId: string, branchId: string, stateJson: string, hash: string): string {
    const id = `${runId}_snap_root`;
    this.db.prepare('INSERT INTO timeline_snapshots(id,run_id,branch_id,branch_step_seq,committed_step_id,parent_snapshot_id,state_json,hash,created_at) VALUES(?,?,?,0,NULL,NULL,?,?,?)').run(id, runId, branchId, stateJson, hash, now());
    return id;
  }

  /** Immutable snapshot for one committed step. */
  insertStepSnapshot(input: { runId: string; branchId: string; branchStepSeq: number; committedStepId: string; parentSnapshotId: string; stateJson: string; hash: string; createdAt: string }): string {
    const id = `${input.committedStepId}_snap`;
    this.db.prepare('INSERT INTO timeline_snapshots(id,run_id,branch_id,branch_step_seq,committed_step_id,parent_snapshot_id,state_json,hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, input.runId, input.branchId, input.branchStepSeq, input.committedStepId, input.parentSnapshotId, input.stateJson, input.hash, input.createdAt);
    return id;
  }

  branchHead(runId: string, branchId: string): { headStepId: string | null; headSnapshotId: string; updatedAt: string } | undefined {
    const row = this.db.prepare('SELECT head_step_id AS headStepId,head_snapshot_id AS headSnapshotId,updated_at AS updatedAt FROM timeline_branch_heads WHERE run_id=? AND branch_id=?').get(runId, branchId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      headStepId: row.headStepId === null ? null : String(row.headStepId),
      headSnapshotId: String(row.headSnapshotId),
      updatedAt: String(row.updatedAt),
    };
  }

  /** Advance/replace the branch head pointer. */
  upsertBranchHead(runId: string, branchId: string, input: { headStepId: string | null; headSnapshotId: string }): void {
    this.db.prepare('INSERT INTO timeline_branch_heads(run_id,branch_id,head_step_id,head_snapshot_id,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(run_id,branch_id) DO UPDATE SET head_step_id=excluded.head_step_id,head_snapshot_id=excluded.head_snapshot_id,updated_at=excluded.updated_at')
      .run(runId, branchId, input.headStepId, input.headSnapshotId, now());
  }

  /** Immutable record of a Journey-command state mutation at the run step it
   * acted on. Same-state repeats at the same step dedupe (content-derived id). */
  insertCommandState(runId: string, branchId: string, branchStepSeq: number, stateJson: string, hash: string, timestamp: string): void {
    // v2 Task 9: the id embeds the BRANCH — two branches at the same step
    // with the same state hash must not collide (INSERT OR IGNORE would
    // silently drop one branch's evidence). The branch-aware unique key
    // (run_id, branch_id, branch_step_seq, hash) defines the idempotency
    // domain: same branch/step/hash dedupes, cross-branch never does.
    this.db.prepare('INSERT OR IGNORE INTO timeline_command_states(id,run_id,branch_id,branch_step_seq,state_json,hash,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(`${runId}_cs_${branchId}_${branchStepSeq}_${hash.slice(0, 16)}`, runId, branchId, branchStepSeq, stateJson, hash, timestamp);
  }

  /** The latest command state at a branch step (last command wins). */
  commandStateAt(runId: string, branchId: string, branchStepSeq: number): { stateJson: string; hash: string } | undefined {
    const row = this.db.prepare('SELECT state_json AS stateJson,hash FROM timeline_command_states WHERE run_id=? AND branch_id=? AND branch_step_seq=? ORDER BY rowid DESC LIMIT 1').get(runId, branchId, branchStepSeq) as { stateJson: string; hash: string } | undefined;
    return row;
  }

  branch(id: string): TimelineBranchView | undefined {
    const row = this.db.prepare('SELECT * FROM run_timeline_branches WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? branchView(row) : undefined;
  }

  activeBranch(runId: string): TimelineBranchView | undefined {
    const row = this.db.prepare("SELECT * FROM run_timeline_branches WHERE run_id=? AND status='active'").get(runId) as Record<string, unknown> | undefined;
    return row ? branchView(row) : undefined;
  }

  openScheduledSession(input: { runId: string; branchId: string; definitionId: string; ordinal: number; title: string; blockLimit: number; openedStepId?: string | null }): ScheduledSessionInstanceView {
    const branch = this.branch(input.branchId);
    if (!branch || branch.runId !== input.runId) throw new Error('The scheduled session branch does not belong to this run.');
    const id = `${input.branchId}_scheduled_${String(input.ordinal).padStart(3, '0')}`;
    this.db.prepare('INSERT INTO run_scheduled_session_instances(id,run_id,branch_id,definition_id,ordinal,title,status,block_limit,blocks_completed,opened_step_id,closed_step_id,created_at,completed_at) VALUES(?,?,?,?,?,?,\'open\',?,0,?,NULL,?,NULL)')
      .run(id, input.runId, input.branchId, input.definitionId, input.ordinal, input.title, input.blockLimit, input.openedStepId ?? null, now());
    return this.scheduledSession(id)!;
  }

  scheduledSession(id: string): ScheduledSessionInstanceView | undefined {
    const row = this.db.prepare('SELECT * FROM run_scheduled_session_instances WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? sessionView(row) : undefined;
  }

  activeScheduledSession(runId: string, branchId: string): ScheduledSessionInstanceView | undefined {
    const row = this.db.prepare("SELECT * FROM run_scheduled_session_instances WHERE run_id=? AND branch_id=? AND status='open'").get(runId, branchId) as Record<string, unknown> | undefined;
    return row ? sessionView(row) : undefined;
  }

  incrementScheduledSessionBlocks(instanceId: string): ScheduledSessionInstanceView {
    const result = this.db.prepare("UPDATE run_scheduled_session_instances SET blocks_completed=blocks_completed+1 WHERE id=? AND status='open' AND blocks_completed<block_limit").run(instanceId);
    if (result.changes !== 1) throw new Error('The scheduled session cannot accept another proceeding block.');
    return this.scheduledSession(instanceId)!;
  }

  completeScheduledSession(input: { instanceId: string; closedStepId: string }): ScheduledSessionInstanceView {
    const result = this.db.prepare("UPDATE run_scheduled_session_instances SET status='complete',closed_step_id=?,completed_at=? WHERE id=? AND status='open'").run(input.closedStepId, now(), input.instanceId);
    if (result.changes !== 1) throw new Error('The scheduled session is not open.');
    return this.scheduledSession(input.instanceId)!;
  }

  insertMilestoneOutcome(input: { id: string; runId: string; branchId: string; scheduledSessionInstanceId: string; milestoneId: string; status: string; facts: Record<string, unknown>; enforcedAction: string | null; committedStepId: string }): void {
    this.db.prepare('INSERT INTO run_milestone_outcomes(id,run_id,branch_id,scheduled_session_instance_id,milestone_id,status,facts_json,enforced_action,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scheduled_session_instance_id,milestone_id) DO NOTHING')
      .run(input.id, input.runId, input.branchId, input.scheduledSessionInstanceId, input.milestoneId, input.status, JSON.stringify(input.facts), input.enforcedAction, input.committedStepId, now());
  }

  insertPhaseSummary(input: { id: string; runId: string; branchId: string; checkpointId: string; facts: Record<string, unknown>; narrativeStatus: string; narrative: string | null; failureReason: string | null; evidence: Record<string, unknown>; delegateMetrics: Array<{ delegateId: string; metrics: Record<string, unknown> }> }): void {
    this.db.prepare('INSERT INTO run_phase_summaries(id,run_id,branch_id,checkpoint_id,facts_json,narrative_status,narrative,failure_reason,evidence_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(input.id, input.runId, input.branchId, input.checkpointId, JSON.stringify(input.facts), input.narrativeStatus, input.narrative, input.failureReason, JSON.stringify(input.evidence), now());
    const insert = this.db.prepare('INSERT INTO run_delegate_phase_metrics(checkpoint_id,delegate_id,metrics_json) VALUES(?,?,?)');
    for (const item of input.delegateMetrics) insert.run(input.checkpointId, item.delegateId, JSON.stringify(item.metrics));
  }

  insertCheckpoint(input: NewPhaseCheckpoint): PhaseCheckpointView {
    const stateHash = sha256Canonical(input.state);
    const manifest = { ...input.manifest, artifactHeads: this.artifactHeads(input.runId, input.branchId) };
    const manifestHash = sha256Canonical(manifest);
    this.db.prepare('INSERT INTO run_phase_checkpoints(id,run_id,branch_id,checkpoint_kind,scheduled_session_instance_id,step_seq,state_json,state_hash,manifest_json,manifest_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(input.id, input.runId, input.branchId, input.kind, input.scheduledSessionInstanceId, input.stepSeq, JSON.stringify(input.state), stateHash, JSON.stringify(manifest), manifestHash, now());
    this.db.prepare('UPDATE runs SET active_checkpoint_id=? WHERE id=? AND active_branch_id=?').run(input.id, input.runId, input.branchId);
    return this.checkpoint(input.id)!;
  }

  private artifactHeads(runId: string, branchId: string): Record<string, unknown> {
    // §timeline-064 Task 3 (§5.7): checkpoint evidence comes from the
    // branch's own head/role rows — never the run-global mirror columns
    // (which carry the CURRENT active branch's state after a fork).
    const documents = this.db.prepare(`SELECT h.document_id AS id,h.status,h.edit_mode AS editMode,h.title,h.topic,h.current_revision AS currentRevision,
      h.submitted_revision AS submittedRevision,h.submitted_content_hash AS submittedContentHash,h.submitted_step_id AS submittedStepId,
      h.reviewed_step_id AS reviewedStepId,h.approved_step_id AS approvedStepId,h.rejection_code AS rejectionCode,
      h.rejection_summary AS rejectionSummary,h.assigned_symbol AS assignedSymbol
      FROM committee_document_branch_heads h WHERE h.run_id=? AND h.branch_id=? ORDER BY h.document_id`).all(runId, branchId) as Array<Record<string, unknown>>;
    const roles = this.db.prepare(`SELECT r.document_id AS documentId,r.delegate_id AS delegateId,r.role
      FROM committee_document_branch_roles r WHERE r.run_id=? AND r.branch_id=? ORDER BY r.document_id,r.delegate_id,r.role`).all(runId, branchId) as Array<Record<string, unknown>>;
    // §timeline-064 Task 2 (§4.3): the checkpoint's memory heads are the
    // newest revisions VISIBLE ON THIS BRANCH's lineage — never the
    // run-global newest, which can be an abandoned-future revision after a
    // prior fork. NULL committed_step_seq (bootstrap) rows are explicit
    // global facts and qualify on every branch.
    const memories = this.branchVisibleMemoryHeads(runId, branchId);
    const policy = this.db.prepare('SELECT draft_resolution_creation_closed AS draftResolutionCreationClosed,deadline_step_id AS deadlineStepId FROM run_document_policy_state WHERE run_id=? AND branch_id=?').get(runId, branchId) as Record<string, unknown> | undefined;
    // §timeline-064 Task 1 (§3.2): the checkpoint captures the visible
    // speaking aggregate AT THIS TIMELINE POINT — every delegate, including
    // zeros. Immutable evidence; rollback seeds the fork branch from it.
    const delegateStats = (this.db.prepare(`SELECT d.id AS delegateId, COALESCE(s.speaking_count,0) AS speakingCount
      FROM run_delegates d LEFT JOIN delegate_branch_stats s ON s.run_id=d.run_id AND s.branch_id=? AND s.delegate_id=d.id
      WHERE d.run_id=? ORDER BY d.roster_position`).all(branchId, runId) as Array<{ delegateId: string; speakingCount: number }>);
    const rooms = this.db.prepare('SELECT room_id AS roomId,status,latest_room_seq AS latestRoomSeq,turns_used AS turnsUsed,idle_cycles AS idleCycles,closed_step_seq AS closedStepSeq FROM deliberation_room_branch_heads WHERE run_id=? AND branch_id=? ORDER BY room_id').all(runId, branchId) as Array<Record<string, unknown>>;
    const roomMemberships = this.db.prepare('SELECT room_id AS roomId,delegate_id AS delegateId,role,status,invited_by_delegate_id AS invitedByDelegateId,joined_step_seq AS joinedStepSeq,left_step_seq AS leftStepSeq FROM deliberation_room_membership_branch_heads WHERE run_id=? AND branch_id=? ORDER BY room_id,delegate_id').all(runId, branchId) as Array<Record<string, unknown>>;
    const roomPresence = this.db.prepare('SELECT delegate_id AS delegateId,active_room_id AS activeRoomId,entered_at_room_seq AS enteredAtRoomSeq,updated_step_seq AS updatedStepSeq FROM delegate_room_presence_branch_heads WHERE run_id=? AND branch_id=? ORDER BY delegate_id').all(runId, branchId) as Array<Record<string, unknown>>;
    const roomRuntime = this.db.prepare('SELECT room_id AS roomId,delegate_id AS delegateId,last_seen_room_seq AS lastSeenRoomSeq,last_spoke_room_seq AS lastSpokeRoomSeq,next_eligible_at AS nextEligibleAt,cooldown_until AS cooldownUntil,consecutive_turns AS consecutiveTurns,turns_used AS turnsUsed,wake_reasons_json AS wakeReasonsJson,status,updated_step_seq AS updatedStepSeq FROM room_participant_runtime_branch_heads WHERE run_id=? AND branch_id=? ORDER BY room_id,delegate_id').all(runId, branchId) as Array<Record<string, unknown>>;
    const roomBudgets = this.db.prepare('SELECT room_id AS roomId,cycle,turn_budget AS turnBudget,turns_consumed AS turnsConsumed,stale_retries_used AS staleRetriesUsed,created_step_seq AS createdStepSeq FROM deliberation_room_cycle_budget_branch_heads WHERE run_id=? AND branch_id=? ORDER BY room_id,cycle').all(runId, branchId) as Array<Record<string, unknown>>;
    return { documents, roles, memories, documentPolicy: policy ?? { draftResolutionCreationClosed: 0, deadlineStepId: null }, delegateStats, rooms, roomMemberships, roomPresence, roomRuntime, roomBudgets };
  }

  /** Copy the exact checkpoint aggregate into a new branch. These are current
   * state heads, never mutations of the parent branch's audit rows. */
  seedRoomBranchHeadsFromCheckpoint(runId: string, branchId: string, artifact: Record<string, unknown>): void {
    for (const room of (artifact.rooms as Array<Record<string, unknown>> | undefined) ?? []) {
      this.db.prepare('INSERT INTO deliberation_room_branch_heads(run_id,branch_id,room_id,status,latest_room_seq,turns_used,idle_cycles,closed_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,?,?,NULL)')
        .run(runId, branchId, room.roomId, room.status, room.latestRoomSeq, room.turnsUsed, room.idleCycles, room.closedStepSeq ?? null);
    }
    for (const member of (artifact.roomMemberships as Array<Record<string, unknown>> | undefined) ?? []) {
      this.db.prepare('INSERT INTO deliberation_room_membership_branch_heads(run_id,branch_id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,?,?,?,NULL)')
        .run(runId, branchId, member.roomId, member.delegateId, member.role, member.status, member.invitedByDelegateId ?? null, member.joinedStepSeq ?? null, member.leftStepSeq ?? null);
    }
    for (const presence of (artifact.roomPresence as Array<Record<string, unknown>> | undefined) ?? []) {
      this.db.prepare('INSERT INTO delegate_room_presence_branch_heads(run_id,branch_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,NULL)')
        .run(runId, branchId, presence.delegateId, presence.activeRoomId ?? null, presence.enteredAtRoomSeq ?? null, presence.updatedStepSeq);
    }
    for (const runtime of (artifact.roomRuntime as Array<Record<string, unknown>> | undefined) ?? []) {
      this.db.prepare('INSERT INTO room_participant_runtime_branch_heads(run_id,branch_id,room_id,delegate_id,last_seen_room_seq,last_spoke_room_seq,next_eligible_at,cooldown_until,consecutive_turns,turns_used,wake_reasons_json,status,updated_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)')
        .run(runId, branchId, runtime.roomId, runtime.delegateId, runtime.lastSeenRoomSeq, runtime.lastSpokeRoomSeq ?? null, runtime.nextEligibleAt ?? null, runtime.cooldownUntil ?? null, runtime.consecutiveTurns, runtime.turnsUsed, runtime.wakeReasonsJson, runtime.status, runtime.updatedStepSeq);
    }
    for (const budget of (artifact.roomBudgets as Array<Record<string, unknown>> | undefined) ?? []) {
      this.db.prepare('INSERT INTO deliberation_room_cycle_budget_branch_heads(run_id,branch_id,room_id,cycle,turn_budget,turns_consumed,stale_retries_used,created_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,?,?,NULL)')
        .run(runId, branchId, budget.roomId, budget.cycle, budget.turnBudget, budget.turnsConsumed, budget.staleRetriesUsed, budget.createdStepSeq);
    }
  }

  /** §timeline-064 Task 1 (§3.3): reconstruct the speaking aggregate visible
   * at a checkpoint for LEGACY checkpoints created before the delegateStats
   * artifact existed. Aggregates speakingCountIncrements from immutable
   * committed step effects on the checkpoint-visible lineage — never from
   * current delegate_branch_stats, never from a run-global roster mirror. */
  speakingStatsAtCheckpoint(runId: string, branchId: string, checkpointStepSeq: number): Array<{ delegateId: string; speakingCount: number }> {
    // Visible lineage anchored at the checkpoint's branch: ancestor chain
    // root→checkpoint-branch with fork cutoffs (same CTE as visibleLineageOf).
    const chain = this.db.prepare(`
      WITH RECURSIVE chain(branch_id, parent_branch_id, fork_checkpoint_id, run_step_seq, depth) AS (
        SELECT ?, b.parent_branch_id, b.fork_checkpoint_id, ?, 0
        FROM run_timeline_branches b WHERE b.id = ?
        UNION ALL
        SELECT b.id, b.parent_branch_id, b.fork_checkpoint_id, c.run_step_seq, c.depth + 1
        FROM run_timeline_branches b JOIN chain c ON b.id = c.parent_branch_id
      )
      SELECT c.branch_id AS branchId, COALESCE(f.step_seq, c.run_step_seq) AS throughStepSeq
      FROM (SELECT branch_id, run_step_seq, LAG(fork_checkpoint_id) OVER (ORDER BY depth) AS child_fork_id FROM chain) c
      LEFT JOIN run_phase_checkpoints f ON f.id = c.child_fork_id
    `).all(branchId, checkpointStepSeq, branchId) as Array<{ branchId: string; throughStepSeq: number }>;
    // Aggregate increments from step effects, capped at the checkpoint seq.
    const rows: Array<{ delegateId: string; n: number }> = [];
    for (const entry of chain) {
      const cap = Math.min(Number(entry.throughStepSeq), checkpointStepSeq);
      const counts = this.db.prepare(`SELECT value AS delegateId, COUNT(*) AS n
        FROM resolution_steps s, json_each(json_extract(s.effects_json,'$.speakingCountIncrements')) 
        WHERE s.run_id=? AND s.branch_id=? AND s.step_seq<=? GROUP BY value`).all(runId, entry.branchId, cap) as Array<{ delegateId: string; n: number }>;
      for (const count of counts) rows.push(count);
    }
    const totals = new Map<string, number>();
    for (const row of rows) totals.set(row.delegateId, (totals.get(row.delegateId) ?? 0) + Number(row.n));
    return (this.db.prepare('SELECT id AS delegateId FROM run_delegates WHERE run_id=? ORDER BY roster_position').all(runId) as Array<{ delegateId: string }>)
      .map((d) => ({ delegateId: d.delegateId, speakingCount: totals.get(d.delegateId) ?? 0 }));
  }

  /** §timeline-064 Task 2 (§4.3): newest revision per (delegate, kind)
   * visible on branchId's lineage — branch ancestry with fork cutoffs,
   * plus explicitly-global bootstrap rows (NULL committed_step_seq). */
  private branchVisibleMemoryHeads(runId: string, branchId: string): Array<Record<string, unknown>> {
    const chain = this.db.prepare(`
      WITH RECURSIVE chain(branch_id, parent_branch_id, fork_checkpoint_id, run_step_seq, depth) AS (
        SELECT ?, b.parent_branch_id, b.fork_checkpoint_id, ?, 0
        FROM run_timeline_branches b WHERE b.id = ?
        UNION ALL
        SELECT b.id, b.parent_branch_id, b.fork_checkpoint_id, c.run_step_seq, c.depth + 1
        FROM run_timeline_branches b JOIN chain c ON b.id = c.parent_branch_id
      )
      SELECT c.branch_id AS branchId, COALESCE(f.step_seq, c.run_step_seq) AS throughStepSeq
      FROM (SELECT branch_id, run_step_seq, LAG(fork_checkpoint_id) OVER (ORDER BY depth) AS child_fork_id FROM chain) c
      LEFT JOIN run_phase_checkpoints f ON f.id = c.child_fork_id
    `).all(branchId, (this.db.prepare('SELECT step_seq AS stepSeq FROM runs WHERE id=?').get(runId) as { stepSeq: number }).stepSeq, branchId) as Array<{ branchId: string; throughStepSeq: number }>;
    const rows: Array<{ kind: string; delegateId: string; revision: number }> = [];
    for (const entry of chain) {
      rows.push(...(this.db.prepare(`SELECT 'research' AS kind,delegate_id AS delegateId,revision FROM research_revisions r
        LEFT JOIN resolution_steps s ON s.run_id=r.run_id AND s.step_seq=r.committed_step_seq
        WHERE r.run_id=? AND r.delegate_id IS NOT NULL AND (r.committed_step_seq IS NULL OR (s.branch_id=? AND s.step_seq<=?))
        ORDER BY r.revision DESC LIMIT 1`).all(runId, entry.branchId, entry.throughStepSeq) as Array<{ kind: string; delegateId: string; revision: number }>));
      rows.push(...(this.db.prepare(`SELECT 'notebook' AS kind,delegate_id AS delegateId,revision FROM notebook_revisions r
        LEFT JOIN resolution_steps s ON s.run_id=r.run_id AND s.step_seq=r.committed_step_seq
        WHERE r.run_id=? AND r.delegate_id IS NOT NULL AND (r.committed_step_seq IS NULL OR (s.branch_id=? AND s.step_seq<=?))
        ORDER BY r.revision DESC LIMIT 1`).all(runId, entry.branchId, entry.throughStepSeq) as Array<{ kind: string; delegateId: string; revision: number }>));
    }
    // Per delegate+kind: the max revision across all visible lineage entries.
    const best = new Map<string, { kind: string; delegateId: string; revision: number }>();
    for (const row of rows) {
      const key = `${row.kind}:${row.delegateId}`;
      const current = best.get(key);
      if (!current || row.revision > current.revision) best.set(key, row);
    }
    return [...best.values()].sort((a, b) => a.delegateId.localeCompare(b.delegateId) || a.kind.localeCompare(b.kind));
  }

  checkpoint(id: string): PhaseCheckpointView | undefined {
    const row = this.db.prepare('SELECT * FROM run_phase_checkpoints WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? checkpointView(row) : undefined;
  }

  /** §timeline-062: seed a branch's speaking stats from a checkpoint's
   * visible counts (fork inherits the count at the fork point only). */
  seedSpeakingStats(runId: string, branchId: string, delegateId: string, count: number): void {
    this.db.prepare('INSERT INTO delegate_branch_stats(run_id,branch_id,delegate_id,speaking_count) VALUES(?,?,?,?) ON CONFLICT(run_id,branch_id,delegate_id) DO UPDATE SET speaking_count=excluded.speaking_count')
      .run(runId, branchId, delegateId, count);
  }

  /** §timeline-062: ONE branch's speaking stats (audit — the inactive
   * branch's counts must remain queryable after a fork). */
  speakingStats(runId: string, branchId: string): Array<{ delegateId: string; speakingCount: number }> {
    return (this.db.prepare('SELECT delegate_id AS delegateId, speaking_count AS speakingCount FROM delegate_branch_stats WHERE run_id=? AND branch_id=? ORDER BY delegate_id').all(runId, branchId) as Array<{ delegateId: string; speakingCount: number }>);
  }

  /** Visible lineage of the run's active branch: the chain root→active with,
   * per branch, the highest step seq visible through it. A committed fact
   * whose owning step has (branch_id X, step_seq S) is visible iff X is in
   * the chain AND S ≤ throughStepSeq(X). For ancestors the through point is
   * the fork checkpoint step seq of the NEXT branch in the chain; for the
   * active branch it is the run's current step seq (§timeline-062 §6.6).
   * Returns [] when the run has no active branch (never the case post-048). */
  visibleLineage(runId: string): Array<{ branchId: string; throughStepSeq: number }> {
    const run = this.db.prepare('SELECT active_branch_id AS branchId, step_seq AS stepSeq FROM runs WHERE id=?').get(runId) as { branchId: string | null; stepSeq: number } | undefined;
    if (!run?.branchId) return [];
    const chain = this.lineage(runId, run.branchId);
    const out: Array<{ branchId: string; throughStepSeq: number }> = [];
    for (let index = 0; index < chain.length; index += 1) {
      const branch = chain[index]!;
      const next = chain[index + 1];
      let through = run.stepSeq;
      if (next?.forkCheckpointId) {
        const fork = this.checkpoint(next.forkCheckpointId);
        if (fork) through = fork.stepSeq;
      }
      out.push({ branchId: branch.id, throughStepSeq: through });
    }
    return out;
  }

  /** SQL fragment + params filtering a step alias (branch_id, step_seq) to
   * the visible lineage. `alias` must be a resolution_steps alias. */
  visibleLineagePredicate(alias: string, lineage: Array<{ branchId: string; throughStepSeq: number }>): { sql: string; params: Array<string | number> } {
    const clauses = lineage.map((entry) => `(${alias}.branch_id = ? AND ${alias}.step_seq <= ?)`);
    return { sql: clauses.join(' OR '), params: lineage.flatMap((entry) => [entry.branchId, entry.throughStepSeq]) };
  }

  lineage(runId: string, branchId: string): TimelineBranchView[] {
    const branch = this.branch(branchId);
    if (!branch || branch.runId !== runId) return [];
    const lineage: TimelineBranchView[] = [];
    let cursor: TimelineBranchView | undefined = branch;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor.id)) {
      lineage.unshift(cursor);
      seen.add(cursor.id);
      cursor = cursor.parentBranchId ? this.branch(cursor.parentBranchId) : undefined;
    }
    return lineage;
  }

  stepOwnership(runId: string): { branchId: string | null; branchStepSeq: number | null; scheduledSessionInstanceId: string | null } {
    const branch = this.activeBranch(runId);
    if (!branch) return { branchId: null, branchStepSeq: null, scheduledSessionInstanceId: null };
    // §timeline-061: the branch HEAD snapshot is the sequence anchor — for
    // a forked branch the head is the fork snapshot at the checkpoint seq,
    // so the next committed step continues the parent's sequence instead of
    // restarting at 1 (which would collide with the fork snapshot and break
    // the branch_step_seq == run step_seq invariant).
    const head = this.branchHead(runId, branch.id);
    const headSeq = head ? this.snapshot(head.headSnapshotId)?.branchStepSeq ?? 0 : 0;
    const session = this.activeScheduledSession(runId, branch.id);
    return { branchId: branch.id, branchStepSeq: headSeq + 1, scheduledSessionInstanceId: session?.id ?? null };
  }

  /** §25: persistence-owned session metrics (milestones/summaries) — the
   * application layer never reaches raw SQL. */
  sessionMetrics(runId: string, branchId: string, sessionId: string): {
    workingPapers: number; draftResolutions: number; approvedDraftResolutions: number;
    presentations: number; ballots: number; committedSteps: number; speeches: number;
  } {
    const documentCounts = this.db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN document_type='working_paper' AND status NOT IN ('rejected','withdrawn','superseded') THEN 1 ELSE 0 END),0) AS workingPapers,
      COALESCE(SUM(CASE WHEN document_type='draft_resolution' AND status NOT IN ('rejected','withdrawn','superseded') THEN 1 ELSE 0 END),0) AS draftResolutions,
      COALESCE(SUM(CASE WHEN document_type='draft_resolution' AND status='approved' THEN 1 ELSE 0 END),0) AS approvedDraftResolutions
      FROM committee_documents WHERE run_id=?`).get(runId) as { workingPapers: number; draftResolutions: number; approvedDraftResolutions: number };
    const presentations = (this.db.prepare(`SELECT COUNT(*) AS count FROM committee_sessions cs JOIN resolution_steps s ON s.id=cs.opened_step_id
      WHERE cs.run_id=? AND cs.session_kind='draft_resolution_presentation' AND s.scheduled_session_instance_id=?`).get(runId, sessionId) as { count: number }).count;
    const ballots = (this.db.prepare('SELECT COUNT(*) AS count FROM substantive_ballots WHERE run_id=? AND branch_id=? AND scheduled_session_instance_id=?').get(runId, branchId, sessionId) as { count: number }).count;
    const stepsRow = this.db.prepare(`SELECT COUNT(*) AS steps, COALESCE(SUM(CASE WHEN e.type='speech.delivered' THEN 1 ELSE 0 END),0) AS speeches FROM resolution_steps s LEFT JOIN trace_events e ON e.step_id=s.id WHERE s.run_id=? AND s.scheduled_session_instance_id=?`).get(runId, sessionId) as { steps: number; speeches: number };
    return {
      workingPapers: Number(documentCounts.workingPapers),
      draftResolutions: Number(documentCounts.draftResolutions),
      approvedDraftResolutions: Number(documentCounts.approvedDraftResolutions),
      presentations: Number(presentations),
      ballots: Number(ballots),
      committedSteps: Number(stepsRow.steps),
      speeches: Number(stepsRow.speeches),
    };
  }

  /** Per-delegate speeches within a scheduled session. */
  delegateSpeeches(runId: string, sessionId: string, delegateId: string): number {
    const row = this.db.prepare(`SELECT COALESCE(SUM(CASE WHEN e.type='speech.delivered' THEN 1 ELSE 0 END),0) AS speeches FROM trace_events e JOIN resolution_steps s ON s.id=e.step_id WHERE s.run_id=? AND s.scheduled_session_instance_id=? AND e.actor_id=?`).get(runId, sessionId, delegateId) as { speeches: number };
    return Number(row.speeches);
  }

  /** Phase summaries visible through a step (prompt lineage context). */
  phaseSummariesThrough(runId: string, branchId: string, stepSeq: number): Array<{ facts: string; narrativeStatus: string; narrative: string | null; checkpointKind: string; stepSeq: number }> {
    return this.db.prepare(`SELECT s.facts_json AS facts,s.narrative_status AS narrativeStatus,s.narrative,c.checkpoint_kind AS checkpointKind,c.step_seq AS stepSeq
      FROM run_phase_summaries s JOIN run_phase_checkpoints c ON c.id=s.checkpoint_id
      WHERE s.run_id=? AND s.branch_id=? AND c.step_seq<=? ORDER BY c.step_seq`).all(runId, branchId, stepSeq) as Array<{ facts: string; narrativeStatus: string; narrative: string | null; checkpointKind: string; stepSeq: number }>;
  }

  /** Document-policy state for a branch (draft-resolution deadline). */
  documentPolicyState(runId: string, branchId: string): { draftResolutionCreationClosed: number; deadlineStepId: string | null } {
    const policy = this.db.prepare('SELECT draft_resolution_creation_closed AS draftResolutionCreationClosed,deadline_step_id AS deadlineStepId FROM run_document_policy_state WHERE run_id=? AND branch_id=?').get(runId, branchId) as Record<string, unknown> | undefined;
    return policy ? { draftResolutionCreationClosed: Number(policy.draftResolutionCreationClosed ?? 0), deadlineStepId: (policy.deadlineStepId as string | null) ?? null } : { draftResolutionCreationClosed: 0, deadlineStepId: null };
  }

  /** §25: the rollback artifact invalidation lives here — persistence owns
   * the storage semantics; the application names the intent. Returns
   * nothing: §timeline-064 Task 1 (§3.5) — no historical committee-session
   * count is derived here; the checkpoint state's sessionCount is
   * authoritative. */
  invalidateRolledBackBranch(runId: string, branchId: string, rollbackNow: string): void {
    this.db.prepare("UPDATE agent_sessions SET status='archived' WHERE run_id=? AND branch_id<>?").run(runId, branchId);
    this.db.prepare("UPDATE committee_sessions SET status='abandoned',closed_step_id=NULL,completed_at=? WHERE run_id=? AND branch_id<>? AND status IN ('opening','active','closing')").run(rollbackNow, runId, branchId);
    this.db.prepare("UPDATE run_scheduled_session_instances SET status='abandoned',completed_at=? WHERE run_id=? AND branch_id<>? AND status='open'").run(rollbackNow, runId, branchId);
  }

  /** §timeline-064 Task 3 (§5.7): seed the NEW branch's document heads from
   * checkpoint artifact evidence. Only rows on branchId are written; the
   * checkpoint branch's rows are untouched. */
  seedDocumentBranchHeadsFromCheckpoint(runId: string, branchId: string, documents: Array<Record<string, unknown>>, timestamp: string): void {
    const insert = this.db.prepare(`INSERT INTO committee_document_branch_heads(run_id,branch_id,document_id,status,edit_mode,title,topic,current_revision,submitted_revision,submitted_content_hash,submitted_step_id,reviewed_step_id,approved_step_id,rejection_code,rejection_summary,assigned_symbol,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(run_id,branch_id,document_id) DO UPDATE SET status=excluded.status,edit_mode=excluded.edit_mode,title=excluded.title,topic=excluded.topic,current_revision=excluded.current_revision,submitted_revision=excluded.submitted_revision,submitted_content_hash=excluded.submitted_content_hash,submitted_step_id=excluded.submitted_step_id,reviewed_step_id=excluded.reviewed_step_id,approved_step_id=excluded.approved_step_id,rejection_code=excluded.rejection_code,rejection_summary=excluded.rejection_summary,assigned_symbol=excluded.assigned_symbol,updated_at=excluded.updated_at`);
    for (const document of documents) {
      insert.run(runId, branchId, document.id, document.status, document.editMode, document.title, document.topic, document.currentRevision,
        document.submittedRevision ?? null, document.submittedContentHash ?? null, document.submittedStepId ?? null, document.reviewedStepId ?? null,
        document.approvedStepId ?? null, document.rejectionCode ?? null, document.rejectionSummary ?? null, document.assignedSymbol ?? null, timestamp);
    }
  }

  /** §timeline-064 Task 3 (§5.7): seed the NEW branch's document roles from
   * checkpoint artifact evidence. Branch A's roles are never deleted. */
  seedDocumentBranchRolesFromCheckpoint(runId: string, branchId: string, roles: Array<Record<string, unknown>>, timestamp: string): void {
    const insert = this.db.prepare('INSERT OR IGNORE INTO committee_document_branch_roles(run_id,branch_id,document_id,delegate_id,role,created_at) VALUES(?,?,?,?,?,?)');
    for (const role of roles) {
      insert.run(runId, branchId, role.documentId, role.delegateId, role.role, timestamp);
    }
  }

  restoreDocumentPolicy(runId: string, branchId: string, draftResolutionCreationClosed: number, deadlineStepId: string | null): void {
    if (draftResolutionCreationClosed === 1) this.db.prepare('INSERT INTO run_document_policy_state(run_id,branch_id,draft_resolution_creation_closed,deadline_step_id) VALUES(?,?,1,?)').run(runId, branchId, deadlineStepId);
  }

  activeAttemptId(runId: string): string | null {
    const row = this.db.prepare('SELECT active_attempt_id AS activeAttemptId FROM run_control WHERE run_id=?').get(runId) as { activeAttemptId: string | null } | undefined;
    return row?.activeAttemptId ?? null;
  }

  /** Journey view rows (persistence-owned). */
  journeyCheckpoints(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT id,branch_id AS branchId,checkpoint_kind AS kind,scheduled_session_instance_id AS scheduledSessionInstanceId,step_seq AS stepSeq,created_at AS createdAt FROM run_phase_checkpoints WHERE run_id=? ORDER BY step_seq,created_at').all(runId) as Array<Record<string, unknown>>;
  }

  journeySessions(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT id,branch_id AS branchId,definition_id AS definitionId,ordinal,title,status,block_limit AS blockLimit,blocks_completed AS blocksCompleted,created_at AS createdAt,completed_at AS completedAt FROM run_scheduled_session_instances WHERE run_id=? ORDER BY created_at,ordinal').all(runId) as Array<Record<string, unknown>>;
  }

  checkpointSummary(checkpointId: string): { facts: string; narrativeStatus: string; narrative: string | null; failureReason: string | null; evidence: string } | undefined {
    return this.db.prepare('SELECT facts_json AS facts,narrative_status AS narrativeStatus,narrative,failure_reason AS failureReason,evidence_json AS evidence FROM run_phase_summaries WHERE checkpoint_id=?').get(checkpointId) as { facts: string; narrativeStatus: string; narrative: string | null; failureReason: string | null; evidence: string } | undefined;
  }

  checkpointMilestones(scheduledSessionInstanceId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT milestone_id AS milestoneId,status,facts_json AS facts,enforced_action AS enforcedAction FROM run_milestone_outcomes WHERE scheduled_session_instance_id=? ORDER BY created_at').all(scheduledSessionInstanceId).map((row) => ({ ...(row as Record<string, unknown>), facts: JSON.parse(String((row as Record<string, unknown>).facts)) }));
  }

  checkpointBallots(scheduledSessionInstanceId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT id,document_id AS documentId,yes_count AS yesCount,no_count AS noCount,abstain_count AS abstainCount,present_and_voting AS presentAndVoting,passed,created_at AS createdAt FROM substantive_ballots WHERE scheduled_session_instance_id=? ORDER BY created_at,id').all(scheduledSessionInstanceId) as Array<Record<string, unknown>>;
  }

  checkpointDelegateMetrics(checkpointId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT delegate_id AS delegateId,metrics_json AS metrics FROM run_delegate_phase_metrics WHERE checkpoint_id=?').all(checkpointId).map((row) => ({ ...(row as Record<string, unknown>), metrics: JSON.parse(String((row as Record<string, unknown>).metrics)) }));
  }

  /** §25: remaining persistence-owned helpers used by the journey service. */
  documentEligibility(runId: string, id: string): { status: string; documentType: string } | undefined {
    // v2 Task 4 (§6.4): voting-slate eligibility resolves the ACTIVE BRANCH
    // HEAD status; document_type is immutable identity. Abandoned-future
    // approvals are never eligible on the active branch.
    const row = this.db.prepare('SELECT h.status AS status, d.document_type AS documentType FROM committee_documents d JOIN committee_document_branch_heads h ON h.run_id=d.run_id AND h.document_id=d.id AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=d.run_id) WHERE d.id=? AND d.run_id=?').get(id, runId) as { status: string; documentType: string } | undefined;
    return row;
  }

  /** §timeline-061: Journey-command state mutations (continue/complete/
   * rollback/voting slate) are recorded as immutable command-state rows —
   * never a rewrite of a committed step's snapshot. The next committed step
   * inserts a fresh immutable snapshot; its attempt's state-before evidence
   * resolves against the command state at the previous step. */
  updateRunState(runId: string, stateJson: string, stateHash: string, phase: string, status: string, stepSeq: number, timestamp: string): void {
    const run = this.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(runId) as { branchId: string | null } | undefined;
    if (!run?.branchId) throw new Error(`Run ${runId} has no active branch.`);
    if (!this.branchHead(runId, run.branchId)) throw new Error(`Run ${runId} branch ${run.branchId} has no branch head.`);
    this.insertCommandState(runId, run.branchId, stepSeq, stateJson, stateHash, timestamp);
    this.db.prepare('UPDATE runs SET state_json=?,phase=?,status=?,updated_at=? WHERE id=?').run(stateJson, phase, status, timestamp, runId);
  }

  topology(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare(`
      SELECT b.id,b.parent_branch_id,b.fork_checkpoint_id,b.ordinal,b.status,b.created_at,
             COUNT(DISTINCT c.id) AS checkpoint_count,
             COUNT(DISTINCT s.id) AS session_count
      FROM run_timeline_branches b
      LEFT JOIN run_phase_checkpoints c ON c.branch_id=b.id
      LEFT JOIN run_scheduled_session_instances s ON s.branch_id=b.id
      WHERE b.run_id=?
      GROUP BY b.id
      ORDER BY b.ordinal
    `).all(runId) as Array<Record<string, unknown>>;
  }
}
