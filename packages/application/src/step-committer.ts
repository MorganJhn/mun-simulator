/**
 * Step committer (revision directive §12.5, §15).
 *
 * The commit unit of work: settle system activities, then one atomic
 * commitStep in the store (fencing validation, step row, domain events,
 * effects, snapshot, staged→committed record transitions, runtime events,
 * run update, attempt completion, active-attempt clear). The abort path
 * (§16.4 stop_now) cancels the attempt and commits NO shared state.
 */
import type { HarnessDatabase, CommitEffects } from '../../persistence/src/index.js';
import type { ProceduralPhase, RunView, TraceEvent } from '../../contracts/src/index.js';
import type { ActiveSession } from '../../domain/src/session.js';
import type { AttemptContext, ActivityExecutor } from './activity-executor.js';
import type { ResolutionPlan } from '../../domain/src/resolution-plan.js';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
/** The engine's procedural state shape (shared with the resolution reducers).
 * §Phase-1: moderated-caucus internals moved into `activeSession`; the run
 * phase stays coarse ('session_execution'). Session history is NOT embedded
 * here — `committee_sessions` rows persist it. */
export type ProceduralState = {
  prepared: string[];
  preparationContinuations: Record<string, number>;
  preparationFinalizations: Record<string, number>;
  preparationSourceReads: Record<string, number>;
  motionIds: string[];
  orderedMotionIds: string[];
  motionCursor: number;
  selectedMotionId: string | null;
  activeSession: ActiveSession | null;
  sessionCount: number;
  scheduledSession?: {
    instanceId: string;
    definitionId: string;
    ordinal: number;
    blocksCompleted: number;
    blockLimit: number;
  } | null;
  scheduleCursor?: number;
  holdReason?: 'session_complete' | 'awaiting_voting_slate' | null;
  evaluatedMilestoneIds?: string[];
  conferenceSessionGeneration?: number;
  votingSlate?: string[];
  votingCursor?: number;
  votingSessionInstanceId?: string | null;
  pendingPoint?: { eventId: string; delegateId: string; target: string; pointType: string; content: string };
  notePassingTurnsSincePhase?: number;
  notePassingCursor?: number;
  notePassingReturnPhase?: Exclude<ProceduralPhase, 'preparation' | 'conference_reset' | 'note_passing'> | null;
  diplomacyTurnsSincePhase?: number;
  diplomacyCursor?: number;
  diplomacyReturnPhase?: Exclude<ProceduralPhase, 'preparation' | 'conference_reset' | 'backroom_diplomacy'> | null;
  activeCrisisId?: string | null;
  activeCrisisDelegateIds?: string[];
  crisisReturnPhase?: Exclude<ProceduralPhase, 'preparation' | 'conference_reset' | 'crisis_response'> | null;
};

/** Domain trace event input as produced by phase handlers/reducers. */
export type StepEvent = Omit<TraceEvent, 'id' | 'stepId' | 'eventSeq' | 'publicSeq' | 'createdAt'>;

export type CommitInput = {
  run: RunView;
  state: ProceduralState;
  type: string;
  summary: string;
  events: StepEvent[];
  phase: ProceduralPhase;
  status?: RunView['status'];
  effects?: CommitEffects;
  attempt?: AttemptContext;
  plan?: ResolutionPlan;
  signal?: AbortSignal;
};

/** §4.6: a commit result is a discriminated union — an attempt ID is never
 * returned in a field named stepId, and cancellation/fencing report the
 * retained committed state, not a proposed next phase. */
export type CommitResult =
  | {
      outcome: 'committed';
      stepId: string;
      stepSeq: number;
      phase: ProceduralPhase;
    }
  | {
      outcome: 'cancelled';
      attemptId: string;
      retainedStepSeq: number;
      retainedPhase: ProceduralPhase;
    }
  | {
      outcome: 'fenced';
      attemptId: string;
      retainedStepSeq: number;
      retainedPhase: ProceduralPhase;
    }
  | {
      outcome: 'deferred';
      blockingReason: 'awaiting_delegate_input';
      attemptId: string;
      retainedStepSeq: number;
      retainedPhase: ProceduralPhase;
    }
  | {
      outcome: 'paused';
      blockingReason: 'hold_requires_operator_action';
      retainedStepSeq: number;
      retainedPhase: ProceduralPhase;
    };

export class StepCommitter {
  constructor(
    private readonly store: HarnessDatabase,
    private readonly executor: ActivityExecutor,
  ) {}

  /** §16.4: stop_now is observed here — cancel the attempt, settle activities, commit nothing. */
  commit(input: CommitInput): CommitResult {
    if (input.signal?.aborted && input.attempt) {
      this.executor.cancelAttempt(input.attempt);
      return { outcome: 'cancelled', attemptId: input.attempt.attemptId, retainedStepSeq: input.run.stepSeq, retainedPhase: input.run.phase };
    }
    if (input.attempt && input.plan) this.executor.completeSystemActivities(input.attempt, input.plan);
    if (input.attempt) this.store.preflightCommit(input.run.id, input.attempt.attemptId, input.run.phase, input.run.stepSeq + 1, sha256Canonical(this.store.state(input.run.id)));
    if (input.attempt) this.executor.emitCommitStarted(input.run.id, input.attempt);
    // §4: a stale/fenced worker is rejected INSIDE the commit transaction
    // (worker_fenced/stale_execution/stale_attempt_state); the run is left
    // unchanged and the engine classifies the error as fenced.
    // §corrective post-9afd2cc §3.2: capture the durable tail immediately
    // before commitStep — the commit range must be published BEFORE any
    // later post-commit runtime event (window settlements) is emitted.
    const beforeCommitStreamSeq = this.executor.runtimeTail(input.run.id);

    const result = this.store.commitStep(input.run.id, input.type, input.summary, {
      phase: input.phase,
      state: input.state,
      events: input.events,
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.effects === undefined ? {} : { effects: input.effects }),
      ...(input.attempt ? { attempt: { id: input.attempt.attemptId } } : {}),
    });

    const afterCommitStreamSeq = this.executor.runtimeTail(input.run.id);

    /**
     * CRITICAL ORDERING INVARIANT:
     * commitStep() directly appends durable runtime events. Publish them before
     * any later post-commit runtime event can be emitted.
     */
    if (afterCommitStreamSeq > beforeCommitStreamSeq) {
      this.executor.publishCommittedRuntimeRange(
        input.run.id,
        beforeCommitStreamSeq,
        afterCommitStreamSeq,
      );
    }

    // §remediation S4: windows settled atomically with this step are
    // announced AFTER the durable commit — the live edge must see the
    // settlement at the commit, never on a later event.
    if (input.effects?.participationWindowSettlements?.length) {
      this.executor.announceCommittedWindowSettlements(input.run.id, input.effects.participationWindowSettlements);
    }
    return { outcome: 'committed', stepId: result.stepId, stepSeq: result.stepSeq, phase: input.phase };
  }
}
