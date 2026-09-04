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
    const checkpoints = this.store.timelines.journeyCheckpoints(runId);
    const sessions = this.store.timelines.journeySessions(runId);
    const state = this.store.state(runId) as ProceduralState;
    const completedOrdinals = new Set((sessions as Array<{ branchId: string; ordinal: number; status: string }>).filter((item) => item.branchId === run.activeBranchId && item.status === 'complete').map((item) => item.ordinal));
    const future = run.phase === 'run_complete' ? [] : scenario.conferenceSchedule.sessions.map((definition, index) => ({ definitionId: definition.id, ordinal: index + 1, title: definition.title, objectives: definition.objectives, blockLimit: definition.blockLimit, milestones: definition.milestones })).filter((item) => !completedOrdinals.has(item.ordinal) && item.ordinal > (state.scheduleCursor ?? 0));
    return { runId, activeBranchId: run.activeBranchId ?? null, activeCheckpointId: run.activeCheckpointId ?? null, phase: run.phase, status: run.status, holdReason: state.holdReason ?? null, scheduledSession: state.scheduledSession ?? null, branches, checkpoints, sessions, future };
  }

  node(runId: string, nodeId: string): Record<string, unknown> {
    this.requiredRun(runId);
    const checkpoint = this.store.timelines.checkpoint(nodeId);
    if (checkpoint?.runId === runId) {
      const summary = this.store.timelines.checkpointSummary(nodeId);
      const milestones = checkpoint.scheduledSessionInstanceId ? this.store.timelines.checkpointMilestones(checkpoint.scheduledSessionInstanceId) : [];
      const substantiveBallots = checkpoint.scheduledSessionInstanceId ? this.store.timelines.checkpointBallots(checkpoint.scheduledSessionInstanceId) : [];
      const metrics = this.store.timelines.checkpointDelegateMetrics(nodeId);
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
        const document = this.store.timelines.documentEligibility(runId, id);
        if (!document || document.documentType !== 'draft_resolution' || document.status !== 'approved') throw new ValidationError(`Draft resolution ${id} is not eligible for substantive voting.`, 'invalid_request');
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
      // Robust rollback: only activeBranchId is strictly validated.
      // stepSeq/phase/scheduledSession are advisory – a completed session's
      // checkpoint must always be rollback-able even if the run advanced
      // (e.g. prep → conference_reset) or UI guard is stale on those fields.
      const run = this.requiredRun(runId);
      if (run.activeBranchId !== guard.expectedActiveBranchId) {
        throw new ConflictError(`The run changed before the Journey command was applied (activeBranchId ${String(guard.expectedActiveBranchId)} -> ${String(run.activeBranchId)}).`, 'stale_command');
      }
      const checkpoint = this.store.timelines.checkpoint(checkpointId);
      if (!checkpoint || checkpoint.runId !== runId) throw new NotFoundError('Checkpoint not found');
      if (this.store.timelines.activeAttemptId(runId)) throw new ConflictError('Rollback cannot begin while a step attempt is active.', 'run_busy');
      // Any paused, quiescent running, or FAILED state is valid for rollback:
      // the checkpoint row + artifact manifest are durable and branch-scoped,
      // so a conference-phase failure can never poison the prep checkpoint.
      // Failure fields are cleared (same shared call recovery uses) since the
      // new branch resumes paused from cloned checkpoint state.
      this.store.clearRunFailure(runId);
      const parent = this.store.timelines.branch(checkpoint.branchId)!;
      // v2 Task 8 (§10.1): createBranch reserves the durable ordinal exactly
      const branch = this.store.timelines.createBranch({ runId, parentBranchId: parent.id, forkCheckpointId: checkpoint.id });
      this.restoreArtifactHeads(runId, branch.id, checkpoint);
      // §10: agent sessions are BRANCH-scoped — session ids embed the
      // branch, and uniqueness is (run_id, branch_id, delegate_id, phase,
      // generation), so the fresh branch's sessions can never collide with
      // preserved history. Old-branch sessions are marked archived (a
      // lineage-historical status — NOT deleted), and activeSessionInfo
      // selects by the run's current branch, so old lineage never
      // materializes into prompts while remaining inspectable.
      // §25: the invalidation statements live in the timeline repository
      // (persistence owns storage); the application names the intent.
      const rollbackNow = new Date().toISOString();
      this.store.timelines.invalidateRolledBackBranch(runId, branch.id, rollbackNow);
      this.store.timelines.activateBranch(runId, branch.id, checkpoint.id);
      const state = structuredClone(checkpoint.state) as unknown as ProceduralState;
      state.activeSession = null;
      state.scheduledSession = null;
      state.holdReason = 'session_complete';
      state.scheduleCursor = checkpoint.kind === 'preparation' ? 0 : this.checkpointOrdinal(checkpoint);
      // §timeline-064 Task 1 (§3.5): the checkpoint's state.sessionCount is
      // authoritative — it is preserved from the cloned checkpoint state and
      // NEVER recomputed from historical committee-session row counts, which
      // would leak abandoned-branch sessions into the new branch's
      // completion policy. Rolled-back-branch rows stay for audit only.
      this.updateRun(runId, state, 'session_hold', 'paused');
      return this.requiredRun(runId);
    });
  }

  private restoreArtifactHeads(runId: string, branchId: string, checkpoint: PhaseCheckpointView): void {
    const artifacts = checkpoint.manifest.artifactHeads as { documents?: Array<Record<string, unknown>>; roles?: Array<Record<string, unknown>>; memories?: Array<Record<string, unknown>>; documentPolicy?: Record<string, unknown>; delegateStats?: Array<{ delegateId: string; speakingCount: number }> } | undefined;
    if (!artifacts) return;
    const documents = artifacts.documents ?? [];
    const timestamp = new Date().toISOString();
    // §timeline-064 Task 3 (§5.7): rollback seeds the NEW branch's document
    // heads and roles from the checkpoint artifact — branch A's head/role
    // rows are NEVER rewritten or deleted. (Legacy withdraw/restore semantics
    // that mutated the run-global committee_documents row are gone.)
    this.store.timelines.seedDocumentBranchHeadsFromCheckpoint(runId, branchId, documents, timestamp);
    this.store.timelines.seedDocumentBranchRolesFromCheckpoint(runId, branchId, artifacts.roles ?? [], timestamp);
    for (const memory of artifacts.memories ?? []) {
      // §timeline-064 Task 2 (§4.6): a pure branch-head pointer write on the
      // NEW branch — never a synthetic memory revision row.
      this.store.memory.setMemoryBranchHead(runId, branchId, String(memory.delegateId), memory.kind === 'research' ? 'research' : 'notebook', Number(memory.revision));
    }
    const policy = artifacts.documentPolicy;
    this.store.timelines.restoreDocumentPolicy(runId, branchId, Number(policy?.draftResolutionCreationClosed ?? 0), (policy?.deadlineStepId as string | null) ?? null);
    // §timeline-064 Task 1 (§3.2/§3.4): the fork branch's speaking counts
    // are seeded from the checkpoint artifact's captured delegateStats —
    // EVERY delegate, including zeros, exactly as visible at the fork
    // point. Legacy checkpoints (no delegateStats) fall back to
    // reconstruction from immutable step effects (§3.3). Branch A's rows
    // are preserved untouched (audit); abandoned-future speech never lands
    // on B. Never sums parent+child aggregates.
    const artifactStats = artifacts.delegateStats as Array<{ delegateId: string; speakingCount: number }> | undefined;
    const checkpointStats = artifactStats
      ?? this.store.timelines.speakingStatsAtCheckpoint(runId, branchId, checkpoint.stepSeq);
    for (const stat of checkpointStats) {
      this.store.timelines.seedSpeakingStats(runId, branchId, stat.delegateId, stat.speakingCount);
    }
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
    // §remediation: the journey commands (continue/complete/rollback) mutate
    // the procedural state outside a resolution step. Refresh the snapshot
    // at the run's current step so the integrity invariant "snapshot at
    // step N equals the state before step N+1" holds for the next committed
    // attempt (its state_before_hash is taken from the live post-command
    // state). For rollback the run keeps its head step_seq while the state
    // is restored, so refreshing the head snapshot is also correct.
    this.store.timelines.updateRunState(runId, JSON.stringify(state), sha256Canonical(state), phase, status, run.stepSeq, timestamp);
  }

  private requiredRun(runId: string): RunView {
    const run = this.store.getRun(runId);
    if (!run) throw new NotFoundError('Run not found');
    return run;
  }
}
