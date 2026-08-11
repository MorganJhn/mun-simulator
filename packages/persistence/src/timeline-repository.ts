import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { now } from './database.js';
import type { Sqlite } from './repositories.js';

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
    const id = `${input.runId}_branch_001`;
    const createdAt = now();
    this.db.prepare('INSERT INTO run_timeline_branches(id,run_id,parent_branch_id,fork_checkpoint_id,ordinal,branch_seed,status,created_at) VALUES(?,?,NULL,NULL,1,?,\'active\',?)')
      .run(id, input.runId, input.seed, createdAt);
    this.db.prepare('UPDATE runs SET active_branch_id=? WHERE id=?').run(id, input.runId);
    return this.branch(id)!;
  }

  createBranch(input: { runId: string; parentBranchId: string; forkCheckpointId: string; seed: string }): TimelineBranchView {
    const parent = this.branch(input.parentBranchId);
    const checkpoint = this.checkpoint(input.forkCheckpointId);
    if (!parent || parent.runId !== input.runId) throw new Error('The parent timeline branch does not belong to this run.');
    if (!checkpoint || checkpoint.runId !== input.runId || checkpoint.branchId !== input.parentBranchId) throw new Error('The fork checkpoint does not belong to the parent timeline branch.');
    const ordinal = Number((this.db.prepare('SELECT COALESCE(MAX(ordinal),0)+1 AS ordinal FROM run_timeline_branches WHERE run_id=?').get(input.runId) as { ordinal: number }).ordinal);
    const id = `${input.runId}_branch_${String(ordinal).padStart(3, '0')}`;
    this.db.prepare('INSERT INTO run_timeline_branches(id,run_id,parent_branch_id,fork_checkpoint_id,ordinal,branch_seed,status,created_at) VALUES(?,?,?,?,?,?,\'inactive\',?)')
      .run(id, input.runId, input.parentBranchId, input.forkCheckpointId, ordinal, input.seed, now());
    return this.branch(id)!;
  }

  activateBranch(runId: string, branchId: string, checkpointId: string | null): void {
    const branch = this.branch(branchId);
    if (!branch || branch.runId !== runId) throw new Error('The timeline branch does not belong to this run.');
    this.db.prepare("UPDATE run_timeline_branches SET status='inactive' WHERE run_id=? AND status='active'").run(runId);
    this.db.prepare("UPDATE run_timeline_branches SET status='active' WHERE id=?").run(branchId);
    this.db.prepare('UPDATE runs SET active_branch_id=?,active_checkpoint_id=?,updated_at=? WHERE id=?').run(branchId, checkpointId, now(), runId);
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
    const documents = this.db.prepare(`SELECT id,status,edit_mode AS editMode,title,topic,current_revision AS currentRevision,
      submitted_revision AS submittedRevision,submitted_content_hash AS submittedContentHash,submitted_step_id AS submittedStepId,
      reviewed_step_id AS reviewedStepId,approved_step_id AS approvedStepId,rejection_code AS rejectionCode,
      rejection_summary AS rejectionSummary,assigned_symbol AS assignedSymbol
      FROM committee_documents WHERE run_id=? ORDER BY id`).all(runId) as Array<Record<string, unknown>>;
    const roles = this.db.prepare(`SELECT r.document_id AS documentId,r.delegate_id AS delegateId,r.role
      FROM committee_document_roles r JOIN committee_documents d ON d.id=r.document_id WHERE d.run_id=? ORDER BY r.document_id,r.delegate_id,r.role`).all(runId) as Array<Record<string, unknown>>;
    const memories = this.db.prepare(`SELECT kind,delegateId,revision FROM (
      SELECT 'research' AS kind,delegate_id AS delegateId,revision,ROW_NUMBER() OVER(PARTITION BY delegate_id ORDER BY revision DESC) AS position FROM research_revisions WHERE run_id=?
      UNION ALL
      SELECT 'notebook' AS kind,delegate_id AS delegateId,revision,ROW_NUMBER() OVER(PARTITION BY delegate_id ORDER BY revision DESC) AS position FROM notebook_revisions WHERE run_id=?
    ) WHERE position=1 ORDER BY delegateId,kind`).all(runId, runId) as Array<Record<string, unknown>>;
    const policy = this.db.prepare('SELECT draft_resolution_creation_closed AS draftResolutionCreationClosed,deadline_step_id AS deadlineStepId FROM run_document_policy_state WHERE run_id=? AND branch_id=?').get(runId, branchId) as Record<string, unknown> | undefined;
    return { documents, roles, memories, documentPolicy: policy ?? { draftResolutionCreationClosed: 0, deadlineStepId: null } };
  }

  checkpoint(id: string): PhaseCheckpointView | undefined {
    const row = this.db.prepare('SELECT * FROM run_phase_checkpoints WHERE id=?').get(id) as Record<string, unknown> | undefined;
    return row ? checkpointView(row) : undefined;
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
    const sequence = this.db.prepare('SELECT COALESCE(MAX(branch_step_seq),0)+1 AS seq FROM resolution_steps WHERE run_id=? AND branch_id=?').get(runId, branch.id) as { seq: number };
    const session = this.activeScheduledSession(runId, branch.id);
    return { branchId: branch.id, branchStepSeq: Number(sequence.seq), scheduledSessionInstanceId: session?.id ?? null };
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
