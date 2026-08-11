import type { RunView } from '../../contracts/src/index.js';
import type { CommitEffects } from '../../persistence/src/index.js';
import type { ScheduleMilestoneDefinition, ScheduledSessionDefinition } from '../../scenario/src/index.js';
import type { StepDecision } from './resolution-reducer.js';
import type { ProceduralState, StepEvent } from './step-committer.js';
import type { HarnessDatabase } from '../../persistence/src/index.js';

const event = (type: string, content: string, payload: Record<string, unknown> = {}): StepEvent => ({ visibility: 'system', type, content, actorId: null, payload });

function instanceId(branchId: string, ordinal: number): string {
  return `${branchId}_scheduled_${String(ordinal).padStart(3, '0')}`;
}

function checkpointId(branchId: string, kind: 'preparation' | 'committee_session', ordinal = 0): string {
  return `${branchId}_checkpoint_${kind === 'preparation' ? 'preparation' : `session_${String(ordinal).padStart(3, '0')}`}`;
}

function milestoneAt(milestone: ScheduleMilestoneDefinition, anchor: 'session_start' | 'session_end' | 'after_block', block?: number): boolean {
  return milestone.anchor.kind === anchor && (anchor !== 'after_block' || milestone.anchor.kind === 'after_block' && milestone.anchor.block === block);
}

export class ScheduledSessionService {
  constructor(private readonly store: HarnessDatabase) {}

  decorate(run: RunView, state: ProceduralState, decision: StepDecision): StepDecision {
    if (decision.type === 'preparation.completed' && decision.phase !== 'preparation_review' && state.scheduledSession == null) return this.completePreparation(run, state, decision);
    if ((decision.effects?.sessionCloses?.length ?? 0) > 0 && state.scheduledSession !== null) return this.closeProceedingBlock(run, state, decision);
    return decision;
  }

  private completePreparation(run: RunView, state: ProceduralState, decision: StepDecision): StepDecision {
    const branchId = run.activeBranchId;
    const definition = this.store.scenario(run.id).conferenceSchedule.sessions[0];
    if (!branchId || !definition) return decision;
    const ordinal = 1;
    const scheduledId = instanceId(branchId, ordinal);
    const preparationState = structuredClone(state) as unknown as Record<string, unknown>;
    state.scheduleCursor = ordinal;
    state.scheduledSession = { instanceId: scheduledId, definitionId: definition.id, ordinal, blocksCompleted: 0, blockLimit: definition.blockLimit };
    state.holdReason = null;
    const effects: CommitEffects = {
      ...(decision.effects ?? {}),
      scheduledSessionOpen: { branchId, definitionId: definition.id, ordinal, title: definition.title, blockLimit: definition.blockLimit },
      phaseCheckpoint: { id: checkpointId(branchId, 'preparation'), branchId, kind: 'preparation', scheduledSessionInstanceId: null, state: preparationState, manifest: { scheduleCursor: 0, completedPhase: 'preparation' } },
      milestoneOutcomes: this.milestoneEffects(run.id, branchId, scheduledId, definition, 'session_start'),
    };
    return { ...decision, effects, events: [...decision.events, event('timeline.checkpoint_created', 'Preparation was saved as a rollback checkpoint.', { checkpointKind: 'preparation' }), event('scheduled_session.opened', `${definition.title} is ready to begin.`, { scheduledSessionInstanceId: scheduledId, ordinal })] };
  }

  private closeProceedingBlock(run: RunView, state: ProceduralState, decision: StepDecision): StepDecision {
    const scheduled = state.scheduledSession!;
    const branchId = run.activeBranchId;
    const definition = this.store.scenario(run.id).conferenceSchedule.sessions[scheduled.ordinal - 1];
    if (!branchId || !definition) return decision;
    scheduled.blocksCompleted += 1;
    const milestoneOutcomes = this.milestoneEffects(run.id, branchId, scheduled.instanceId, definition, 'after_block', scheduled.blocksCompleted);
    const atLimit = scheduled.blocksCompleted >= scheduled.blockLimit;
    if (!atLimit) {
      const filtered = decision.events.filter((item) => item.type !== 'run.completed');
      const next: StepDecision = {
        ...decision,
        type: 'proceeding_block.closed',
        summary: 'proceeding_block.closed',
        phase: 'motion_window',
        events: [...filtered, event('scheduled_session.block_completed', `Proceeding block ${scheduled.blocksCompleted} of ${scheduled.blockLimit} completed.`, { scheduledSessionInstanceId: scheduled.instanceId, blocksCompleted: scheduled.blocksCompleted, blockLimit: scheduled.blockLimit })],
        effects: { ...(decision.effects ?? {}), scheduledSessionBlockIncrement: { instanceId: scheduled.instanceId }, milestoneOutcomes, ...(milestoneOutcomes.some((item) => item.enforcedAction === 'freeze_draft_resolutions') ? { freezeDraftResolutions: { branchId } } : {}) },
      };
      delete next.status;
      return next;
    }

    const endOutcomes = this.milestoneEffects(run.id, branchId, scheduled.instanceId, definition, 'session_end');
    const checkpoint = checkpointId(branchId, 'committee_session', scheduled.ordinal);
    const needsSlate = definition.milestones.some((item) => item.anchor.kind === 'session_end' && item.enforcement === 'select_voting_slate');
    state.holdReason = needsSlate ? 'awaiting_voting_slate' : 'session_complete';
    state.votingSessionInstanceId = needsSlate ? scheduled.instanceId : null;
    state.scheduledSession = null;
    const facts = this.summaryFacts(run.id, scheduled.instanceId, definition, scheduled.blocksCompleted);
    const stateRecord = structuredClone(state) as unknown as Record<string, unknown>;
    const effects: CommitEffects = {
      ...(decision.effects ?? {}),
      scheduledSessionBlockIncrement: { instanceId: scheduled.instanceId },
      scheduledSessionComplete: { instanceId: scheduled.instanceId },
      milestoneOutcomes: [...milestoneOutcomes, ...endOutcomes],
      ...([...milestoneOutcomes, ...endOutcomes].some((item) => item.enforcedAction === 'freeze_draft_resolutions') ? { freezeDraftResolutions: { branchId } } : {}),
      phaseCheckpoint: { id: checkpoint, branchId, kind: 'committee_session', scheduledSessionInstanceId: scheduled.instanceId, state: stateRecord, manifest: { scheduleCursor: scheduled.ordinal, completedPhase: definition.id, scheduledSessionInstanceId: scheduled.instanceId } },
      phaseSummary: { id: `${checkpoint}_summary`, branchId, checkpointId: checkpoint, facts, narrativeStatus: 'available', narrative: this.narrative(definition, facts), failureReason: null, evidence: { scheduledSessionInstanceId: scheduled.instanceId, throughStepSeq: run.stepSeq + 1 }, delegateMetrics: this.delegateMetrics(run.id, scheduled.instanceId) },
    };
    return {
      ...decision,
      type: 'scheduled_session.completed',
      summary: 'scheduled_session.completed',
      phase: 'session_hold',
      status: 'paused',
      events: [...decision.events.filter((item) => item.type !== 'run.completed'), event('scheduled_session.completed', `${definition.title} ended after ${scheduled.blocksCompleted} proceeding blocks.`, { scheduledSessionInstanceId: scheduled.instanceId, ordinal: scheduled.ordinal }), event('timeline.checkpoint_created', `${definition.title} was saved as a rollback checkpoint.`, { checkpointId: checkpoint })],
      effects,
    };
  }

  private milestoneEffects(runId: string, branchId: string, sessionId: string, definition: ScheduledSessionDefinition, anchor: 'session_start' | 'session_end' | 'after_block', block?: number): NonNullable<CommitEffects['milestoneOutcomes']> {
    return definition.milestones.filter((item) => milestoneAt(item, anchor, block)).map((item) => {
      const evaluated = this.evaluateMilestone(runId, branchId, sessionId, item);
      return {
        id: `${sessionId}_milestone_${item.id}`,
        branchId,
        scheduledSessionInstanceId: sessionId,
        milestoneId: item.id,
        status: item.enforcement === 'none' ? evaluated.status : 'enforced' as const,
        facts: { kind: item.kind, title: item.title, anchor: item.anchor, guidance: item.guidance, ...evaluated.facts },
        enforcedAction: item.enforcement === 'none' ? null : item.enforcement,
      };
    });
  }

  private evaluateMilestone(runId: string, branchId: string, sessionId: string, milestone: ScheduleMilestoneDefinition): { status: 'met' | 'partially_met' | 'missed'; facts: Record<string, unknown> } {
    const documentCounts = this.store.db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN document_type='working_paper' AND status NOT IN ('rejected','withdrawn','superseded') THEN 1 ELSE 0 END),0) AS workingPapers,
      COALESCE(SUM(CASE WHEN document_type='draft_resolution' AND status NOT IN ('rejected','withdrawn','superseded') THEN 1 ELSE 0 END),0) AS draftResolutions,
      COALESCE(SUM(CASE WHEN document_type='draft_resolution' AND status='approved' THEN 1 ELSE 0 END),0) AS approvedDraftResolutions
      FROM committee_documents WHERE run_id=?`).get(runId) as { workingPapers: number; draftResolutions: number; approvedDraftResolutions: number };
    const counts = {
      workingPapers: Number(documentCounts.workingPapers),
      draftResolutions: Number(documentCounts.draftResolutions),
      approvedDraftResolutions: Number(documentCounts.approvedDraftResolutions),
    };
    if (milestone.kind === 'working_paper_expected') return { status: counts.workingPapers > 0 ? 'met' : 'missed', facts: counts };
    if (milestone.kind === 'draft_resolution_expected') return { status: counts.draftResolutions > 0 ? 'met' : 'missed', facts: counts };
    if (milestone.kind === 'bloc_merger_expected') {
      const cap = this.store.scenario(runId).draftResolutionPolicy.maxActiveDraftResolutions;
      const workProducts = counts.workingPapers + counts.draftResolutions;
      return { status: workProducts === 0 ? 'missed' : counts.draftResolutions > cap ? 'partially_met' : 'met', facts: { ...counts, activeDraftResolutionCap: cap } };
    }
    if (milestone.kind === 'draft_resolution_presentation_expected') {
      const row = this.store.db.prepare(`SELECT COUNT(*) AS count FROM committee_sessions cs JOIN resolution_steps s ON s.id=cs.opened_step_id
        WHERE cs.run_id=? AND cs.session_kind='draft_resolution_presentation' AND s.scheduled_session_instance_id=?`).get(runId, sessionId) as { count: number };
      const presentations = Number(row.count);
      return { status: presentations > 0 ? 'met' : 'missed', facts: { ...counts, presentations } };
    }
    if (milestone.kind === 'substantive_vote_expected') {
      const row = this.store.db.prepare('SELECT COUNT(*) AS count FROM substantive_ballots WHERE run_id=? AND branch_id=? AND scheduled_session_instance_id=?').get(runId, branchId, sessionId) as { count: number };
      const ballots = Number(row.count);
      return { status: ballots > 0 ? 'met' : 'missed', facts: { ...counts, ballots } };
    }
    if (milestone.kind === 'draft_resolution_deadline') return { status: 'met', facts: counts };
    return { status: 'partially_met', facts: { ...counts, evaluation: 'manual_review_required' } };
  }

  private summaryFacts(runId: string, sessionId: string, definition: ScheduledSessionDefinition, blocksCompleted: number): Record<string, unknown> {
    const row = this.store.db.prepare(`SELECT COUNT(*) AS steps, COALESCE(SUM(CASE WHEN e.type='speech.delivered' THEN 1 ELSE 0 END),0) AS speeches FROM resolution_steps s LEFT JOIN trace_events e ON e.step_id=s.id WHERE s.run_id=? AND s.scheduled_session_instance_id=?`).get(runId, sessionId) as { steps: number; speeches: number };
    return { title: definition.title, objectives: definition.objectives, blocksCompleted, committedSteps: Number(row.steps), speeches: Number(row.speeches) };
  }

  private delegateMetrics(runId: string, sessionId: string): Array<{ delegateId: string; metrics: Record<string, unknown> }> {
    return this.store.delegates(runId).map((delegate) => {
      const row = this.store.db.prepare(`SELECT COALESCE(SUM(CASE WHEN e.type='speech.delivered' THEN 1 ELSE 0 END),0) AS speeches FROM trace_events e JOIN resolution_steps s ON s.id=e.step_id WHERE s.run_id=? AND s.scheduled_session_instance_id=? AND e.actor_id=?`).get(runId, sessionId, delegate.id) as { speeches: number };
      return { delegateId: delegate.id, metrics: { speeches: Number(row.speeches), country: delegate.country } };
    });
  }

  private narrative(definition: ScheduledSessionDefinition, facts: Record<string, unknown>): string {
    return `${definition.title} concluded after ${String(facts.blocksCompleted)} proceeding blocks. The committee recorded ${String(facts.speeches)} speeches across ${String(facts.committedSteps)} committed procedural steps.`;
  }
}
