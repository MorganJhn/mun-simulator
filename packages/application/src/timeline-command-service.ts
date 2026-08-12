import { createHash } from 'node:crypto';
import type { ProceduralPhase, RunView } from '../../contracts/src/index.js';
import type { HarnessDatabase, PhaseCheckpointView } from '../../persistence/src/index.js';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { ConflictError, NotFoundError, ValidationError } from './errors.js';
import type { ProceduralState } from './step-committer.js';

export interface TimelineGuard {
  expectedStepSeq: number;
  expectedPhase: ProceduralPhase;
  expectedActiveBranchId: string;
  expectedScheduledSessionInstanceId: string | null;
}

function scheduledInstanceId(branchId: string, ordinal: number): string {
  return `${branchId}_scheduled_${String(ordinal).padStart(3, '0')}`;
}

export class TimelineCommandService {
  constructor(private readonly store: HarnessDatabase) {}

  journey(runId: string): Record<string, unknown> {
    const run = this.requiredRun(runId);
    const scenario = this.store.scenario(runId);
    const branches = this.store.timelines.topology(runId);
    const checkpoints = this.store.db.prepare('SELECT id,branch_id AS branchId,checkpoint_kind AS kind,scheduled_session_instance_id AS scheduledSessionInstanceId,step_seq AS stepSeq,created_at AS createdAt FROM run_phase_checkpoints WHERE run_id=? ORDER BY step_seq,created_at').all(runId);
    const sessions = this.store.db.prepare('SELECT id,branch_id AS branchId,definition_id AS definitionId,ordinal,title,status,block_limit AS blockLimit,blocks_completed AS blocksCompleted,created_at AS createdAt,completed_at AS completedAt FROM run_scheduled_session_instances WHERE run_id=? ORDER BY created_at,ordinal').all(runId);
    const state = this.store.state(runId) as ProceduralState;
    const completedOrdinals = new Set((sessions as Array<{ branchId: string; ordinal: number; status: string }>).filter((item) => item.branchId === run.activeBranchId && item.status === 'complete').map((item) => item.ordinal));
    const future = run.phase === 'run_complete' ? [] : scenario.conferenceSchedule.sessions.map((definition, index) => ({ definitionId: definition.id, ordinal: index + 1, title: definition.title, objectives: definition.objectives, blockLimit: definition.blockLimit, milestones: definition.milestones })).filter((item) => !completedOrdinals.has(item.ordinal) && item.ordinal > (state.scheduleCursor ?? 0));
    return { runId, activeBranchId: run.activeBranchId ?? null, activeCheckpointId: run.activeCheckpointId ?? null, phase: run.phase, status: run.status, holdReason: state.holdReason ?? null, scheduledSession: state.scheduledSession ?? null, branches, checkpoints, sessions, future };
  }

  node(runId: string, nodeId: string): Record<string, unknown> {
    this.requiredRun(runId);
    const checkpoint = this.store.timelines.checkpoint(nodeId);
    if (checkpoint?.runId === runId) {
      const summary = this.store.db.prepare('SELECT facts_json AS facts,narrative_status AS narrativeStatus,narrative,failure_reason AS failureReason,evidence_json AS evidence FROM run_phase_summaries WHERE checkpoint_id=?').get(nodeId) as { facts: string; narrativeStatus: string; narrative: string | null; failureReason: string | null; evidence: string } | undefined;
      const milestones = checkpoint.scheduledSessionInstanceId ? this.store.db.prepare('SELECT milestone_id AS milestoneId,status,facts_json AS facts,enforced_action AS enforcedAction FROM run_milestone_outcomes WHERE scheduled_session_instance_id=? ORDER BY created_at').all(checkpoint.scheduledSessionInstanceId).map((row) => ({ ...(row as Record<string, unknown>), facts: JSON.parse(String((row as Record<string, unknown>).facts)) })) : [];
      const substantiveBallots = checkpoint.scheduledSessionInstanceId ? this.store.db.prepare('SELECT id,document_id AS documentId,yes_count AS yesCount,no_count AS noCount,abstain_count AS abstainCount,present_and_voting AS presentAndVoting,passed,created_at AS createdAt FROM substantive_ballots WHERE scheduled_session_instance_id=? ORDER BY created_at,id').all(checkpoint.scheduledSessionInstanceId) : [];
      const metrics = this.store.db.prepare('SELECT delegate_id AS delegateId,metrics_json AS metrics FROM run_delegate_phase_metrics WHERE checkpoint_id=?').all(nodeId).map((row) => ({ ...(row as Record<string, unknown>), metrics: JSON.parse(String((row as Record<string, unknown>).metrics)) }));
      return { kind: 'checkpoint', checkpoint, summary: summary ? { ...summary, facts: JSON.parse(summary.facts), evidence: JSON.parse(summary.evidence) } : null, milestones, substantiveBallots, delegateMetrics: metrics };
    }
    const session = this.store.timelines.scheduledSession(nodeId);
    if (session?.runId === runId) return { kind: 'scheduled_session', session };
    const definition = this.store.scenario(runId).conferenceSchedule.sessions.find((item) => item.id === nodeId);
    if (definition) return { kind: 'future', definition };
    throw new NotFoundError('Journey node not found');
  }

  continue(runId: string, guard: TimelineGuard): RunView {
    return this.store.transaction(() => {
      const run = this.validateGuard(runId, guard);
      if (run.phase !== 'session_hold') throw new ConflictError('The run is not waiting between Committee Sessions.', 'invalid_phase');
      const state = this.store.state(runId) as ProceduralState;
      const schedule = this.store.scenario(runId).conferenceSchedule.sessions;
      const ordinal = (state.scheduleCursor ?? 0) + 1;
      const definition = schedule[ordinal - 1];
      if (!definition) throw new ConflictError('There is no later Committee Session.', 'conference_complete');
      const branchId = run.activeBranchId!;
      const instanceId = scheduledInstanceId(branchId, ordinal);
      this.store.timelines.openScheduledSession({ runId, branchId, definitionId: definition.id, ordinal, title: definition.title, blockLimit: definition.blockLimit });
      state.scheduleCursor = ordinal;
      state.scheduledSession = { instanceId, definitionId: definition.id, ordinal, blocksCompleted: 0, blockLimit: definition.blockLimit };
      state.holdReason = null;
      this.updateRun(runId, state, 'conference_reset', 'paused');
      return this.requiredRun(runId);
    });
  }

  complete(runId: string, guard: TimelineGuard): RunView {
    return this.store.transaction(() => {
      const run = this.validateGuard(runId, guard);
      const state = this.store.state(runId) as ProceduralState;
      const count = this.store.scenario(runId).conferenceSchedule.sessions.length;
      if (run.phase !== 'session_hold' || (state.scheduleCursor ?? 0) < count) throw new ConflictError('All scheduled Committee Sessions must finish before completing the conference.', 'conference_incomplete');
      state.holdReason = null;
      this.updateRun(runId, state, 'run_complete', 'completed');
      return this.requiredRun(runId);
    });
  }

  selectVotingSlate(runId: string, documentIds: string[], guard: TimelineGuard): RunView {
    return this.store.transaction(() => {
      const run = this.validateGuard(runId, guard);
      const state = this.store.state(runId) as ProceduralState;
      if (run.phase !== 'session_hold' || state.holdReason !== 'awaiting_voting_slate') throw new ConflictError('The run is not awaiting a substantive voting slate.', 'invalid_phase');
      const unique = [...new Set(documentIds)];
      if (unique.length === 0) throw new ValidationError('Select at least one eligible draft resolution.', 'invalid_request');
      for (const id of unique) {
        const document = this.store.db.prepare("SELECT status,document_type FROM committee_documents WHERE id=? AND run_id=?").get(id, runId) as { status: string; document_type: string } | undefined;
        if (!document || document.document_type !== 'draft_resolution' || document.status !== 'approved') throw new ValidationError(`Draft resolution ${id} is not eligible for substantive voting.`, 'invalid_request');
      }
      state.votingSlate = unique;
      state.votingCursor = 0;
      state.holdReason = null;
      this.updateRun(runId, state, 'substantive_voting', 'paused');
      return this.requiredRun(runId);
    });
  }

  rollback(runId: string, checkpointId: string, guard: TimelineGuard): RunView {
    return this.store.transaction(() => {
      const run = this.validateGuard(runId, guard);
      if (run.phase !== 'session_hold' && run.status !== 'paused') throw new ConflictError('Rollback requires a quiescent paused run.', 'run_not_quiescent');
      const checkpoint = this.store.timelines.checkpoint(checkpointId);
      if (!checkpoint || checkpoint.runId !== runId) throw new NotFoundError('Checkpoint not found');
      const control = this.store.db.prepare('SELECT active_attempt_id AS activeAttemptId FROM run_control WHERE run_id=?').get(runId) as { activeAttemptId: string | null } | undefined;
      if (control?.activeAttemptId) throw new ConflictError('Rollback cannot begin while a step attempt is active.', 'run_busy');
      const parent = this.store.timelines.branch(checkpoint.branchId)!;
      const ordinal = Number((this.store.db.prepare('SELECT COALESCE(MAX(ordinal),0)+1 AS n FROM run_timeline_branches WHERE run_id=?').get(runId) as { n: number }).n);
      const seed = createHash('sha256').update(`${run.seed}:${checkpoint.id}:${ordinal}`).digest('hex').slice(0, 32);
      const branch = this.store.timelines.createBranch({ runId, parentBranchId: parent.id, forkCheckpointId: checkpoint.id, seed });
      this.restoreArtifactHeads(runId, branch.id, checkpoint);
      // §rollback-artifacts: agent sessions are generation-scoped, not
      // branch-scoped — the reset step reuses generation numbers, so the
      // rolled-back timeline's conference sessions (and their provider
      // message + telemetry history) must be removed with the branch, or
      // the next conference_reset collides on the
      // (run_id, delegate_id, phase, generation) unique key — and old
      // lineage would otherwise leak into the fresh timeline.
      const staleSessions = (this.store.db.prepare("SELECT id FROM agent_sessions WHERE run_id=? AND phase='conference'").all(runId) as Array<{ id: string }>).map((row) => row.id);
      if (staleSessions.length > 0) {
        const placeholders = staleSessions.map(() => '?').join(',');
        this.store.db.prepare(`DELETE FROM provider_messages WHERE session_id IN (${placeholders})`).run(...staleSessions);
        this.store.db.prepare(`DELETE FROM context_telemetry WHERE session_id IN (${placeholders})`).run(...staleSessions);
        this.store.db.prepare(`DELETE FROM agent_sessions WHERE id IN (${placeholders})`).run(...staleSessions);
      }
      // §rollback-sessions: the one_open_session_per_run partial unique
      // index forbids a second open committee session — the rolled-back
      // branch's open session (and its scheduled instance) is CLOSED so
      // the new timeline can open its own. History stays intact (read-only).
      const rollbackNow = new Date().toISOString();
      this.store.db.prepare("UPDATE committee_sessions SET status='closed',closed_step_id=COALESCE(closed_step_id,opened_step_id),completed_at=? WHERE run_id=? AND status IN ('opening','active','closing')").run(rollbackNow, runId);
      this.store.db.prepare("UPDATE run_scheduled_session_instances SET status='complete',completed_at=? WHERE run_id=? AND branch_id<>? AND status='open'").run(rollbackNow, runId, branch.id);
      this.store.timelines.activateBranch(runId, branch.id, checkpoint.id);
      const state = structuredClone(checkpoint.state) as unknown as ProceduralState;
      state.activeSession = null;
      state.scheduledSession = null;
      state.holdReason = 'session_complete';
      state.scheduleCursor = checkpoint.kind === 'preparation' ? 0 : this.checkpointOrdinal(checkpoint);
      // §9: committee_sessions ids come from the DURABLE identity sequence
      // (never from this counter) — rolled-back-branch rows are preserved,
      // and the sequence guarantees fresh ids cannot collide with them.
      // sessionCount remains a presentation/completion statistic, repaired
      // here to match the committed rows after a rollback.
      state.sessionCount = Number((this.store.db.prepare('SELECT COUNT(*) AS n FROM committee_sessions WHERE run_id=?').get(runId) as { n: number }).n);
      this.updateRun(runId, state, 'session_hold', 'paused');
      return this.requiredRun(runId);
    });
  }

  private restoreArtifactHeads(runId: string, branchId: string, checkpoint: PhaseCheckpointView): void {
    const artifacts = checkpoint.manifest.artifactHeads as { documents?: Array<Record<string, unknown>>; roles?: Array<Record<string, unknown>>; memories?: Array<Record<string, unknown>>; documentPolicy?: Record<string, unknown> } | undefined;
    if (!artifacts) return;
    const documents = artifacts.documents ?? [];
    const documentIds = documents.map((item) => String(item.id));
    if (documentIds.length === 0) this.store.db.prepare("UPDATE committee_documents SET status='withdrawn',edit_mode='frozen' WHERE run_id=?").run(runId);
    else this.store.db.prepare(`UPDATE committee_documents SET status='withdrawn',edit_mode='frozen' WHERE run_id=? AND id NOT IN (${documentIds.map(() => '?').join(',')})`).run(runId, ...documentIds);
    const restoreDocument = this.store.db.prepare(`UPDATE committee_documents SET status=?,edit_mode=?,title=?,topic=?,current_revision=?,submitted_revision=?,submitted_content_hash=?,submitted_step_id=?,reviewed_step_id=?,approved_step_id=?,rejection_code=?,rejection_summary=?,assigned_symbol=?,updated_at=? WHERE id=? AND run_id=?`);
    const timestamp = new Date().toISOString();
    for (const document of documents) restoreDocument.run(document.status, document.editMode, document.title, document.topic, document.currentRevision, document.submittedRevision ?? null, document.submittedContentHash ?? null, document.submittedStepId ?? null, document.reviewedStepId ?? null, document.approvedStepId ?? null, document.rejectionCode ?? null, document.rejectionSummary ?? null, document.assignedSymbol ?? null, timestamp, document.id, runId);
    this.store.db.prepare('DELETE FROM committee_document_roles WHERE document_id IN (SELECT id FROM committee_documents WHERE run_id=?)').run(runId);
    const restoreRole = this.store.db.prepare('INSERT INTO committee_document_roles(document_id,delegate_id,role,created_at) VALUES(?,?,?,?)');
    for (const role of artifacts.roles ?? []) restoreRole.run(role.documentId, role.delegateId, role.role, timestamp);
    for (const memory of artifacts.memories ?? []) {
      const table = memory.kind === 'research' ? 'research_revisions' : 'notebook_revisions';
      const delegateId = String(memory.delegateId);
      const targetRevision = Number(memory.revision);
      const current = this.store.db.prepare(`SELECT revision FROM ${table} WHERE run_id=? AND delegate_id=? ORDER BY revision DESC LIMIT 1`).get(runId, delegateId) as { revision: number } | undefined;
      if (!current || current.revision === targetRevision) continue;
      const target = this.store.db.prepare(`SELECT content,code_points AS codePoints,hash FROM ${table} WHERE run_id=? AND delegate_id=? AND revision=?`).get(runId, delegateId, targetRevision) as { content: string; codePoints: number; hash: string } | undefined;
      if (target) this.store.db.prepare(`INSERT INTO ${table}(run_id,delegate_id,revision,content,code_points,hash,parent_revision,committed_step_seq) VALUES(?,?,?,?,?,?,?,?)`).run(runId, delegateId, current.revision + 1, target.content, target.codePoints, target.hash, current.revision, checkpoint.stepSeq);
    }
    const policy = artifacts.documentPolicy;
    if (Number(policy?.draftResolutionCreationClosed ?? 0) === 1) this.store.db.prepare('INSERT INTO run_document_policy_state(run_id,branch_id,draft_resolution_creation_closed,deadline_step_id) VALUES(?,?,1,?)').run(runId, branchId, policy?.deadlineStepId ?? null);
  }

  private checkpointOrdinal(checkpoint: PhaseCheckpointView): number {
    if (!checkpoint.scheduledSessionInstanceId) return 0;
    return this.store.timelines.scheduledSession(checkpoint.scheduledSessionInstanceId)?.ordinal ?? Number(checkpoint.manifest.scheduleCursor ?? 0);
  }

  private validateGuard(runId: string, guard: TimelineGuard): RunView {
    const run = this.requiredRun(runId);
    const state = this.store.state(runId) as ProceduralState;
    const actualScheduled = state.scheduledSession?.instanceId ?? null;
    const mismatches: string[] = [];
    if (run.stepSeq !== guard.expectedStepSeq) mismatches.push(`stepSeq ${guard.expectedStepSeq} -> ${run.stepSeq}`);
    if (run.phase !== guard.expectedPhase) mismatches.push(`phase ${guard.expectedPhase} -> ${run.phase}`);
    if (run.activeBranchId !== guard.expectedActiveBranchId) mismatches.push(`activeBranchId ${String(guard.expectedActiveBranchId)} -> ${String(run.activeBranchId)}`);
    if (actualScheduled !== guard.expectedScheduledSessionInstanceId) mismatches.push(`scheduledSession ${String(guard.expectedScheduledSessionInstanceId)} -> ${String(actualScheduled)}`);
    if (mismatches.length > 0) throw new ConflictError(`The run changed before the Journey command was applied (${mismatches.join('; ')}).`, 'stale_command');
    return run;
  }

  private updateRun(runId: string, state: ProceduralState, phase: ProceduralPhase, status: RunView['status']): void {
    const run = this.requiredRun(runId);
    const timestamp = new Date().toISOString();
    this.store.db.prepare('UPDATE runs SET state_json=?,phase=?,status=?,updated_at=? WHERE id=?').run(JSON.stringify(state), phase, status, timestamp, runId);
    // §remediation: the journey commands (continue/complete/rollback) mutate
    // the procedural state outside a resolution step. Refresh the snapshot
    // at the run's current step so the integrity invariant "snapshot at
    // step N equals the state before step N+1" holds for the next committed
    // attempt (its state_before_hash is taken from the live post-command
    // state). For rollback the run keeps its head step_seq while the state
    // is restored, so refreshing the head snapshot is also correct.
    this.store.db.prepare('INSERT INTO procedural_snapshots(run_id,step_seq,state_json,hash,created_at) VALUES(?,?,?,?,?) ON CONFLICT(run_id,step_seq) DO UPDATE SET state_json=excluded.state_json,hash=excluded.hash,created_at=excluded.created_at').run(runId, run.stepSeq, JSON.stringify(state), sha256Canonical(state), timestamp);
  }

  private requiredRun(runId: string): RunView {
    const run = this.store.getRun(runId);
    if (!run) throw new NotFoundError('Run not found');
    return run;
  }
}
