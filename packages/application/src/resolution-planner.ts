/**
 * Resolution planner (revision directive §5.1, §8.2, §14).
 *
 * Pure and deterministic: converts the current authoritative state into one
 * semantic plan with preallocated activity ids in roster/plan order. The
 * engine executes the plan; the reducer consumes the settled outcomes.
 */
import { DeterministicIdGenerator } from '../../persistence/src/index.js';
import type { DelegateView, ProceduralPhase, RunView } from '../../contracts/src/index.js';
import type { Scenario } from '../../scenario/src/index.js';
import type { ActivityType } from '../../domain/src/activity.js';
import type { PlannedActivity, ResolutionPlan } from '../../domain/src/resolution-plan.js';

const ids = new DeterministicIdGenerator();

/** §14 phase-to-activity mappings for one delegate opportunity. */
const delegateActivityType: Record<string, ActivityType> = {
  preparation_research: 'research_assignment',
  preparation_finalize: 'preparation_finalization',
  motion_intent: 'prepare_motion',
  procedural_vote: 'cast_vote',
  floor_intent: 'request_floor',
  recognized_speech: 'deliver_speech',
  listen_to_utterance: 'listen_to_speech',
  formal_point: 'raise_point',
  answer_directed_point: 'answer_point',
};

const systemActivityType: Record<ProceduralPhase, ActivityType> = {
  preparation: 'chair_ruling',
  preparation_finalization: 'chair_ruling',
  conference_reset: 'conference_session_reset',
  motion_window: 'chair_ruling',
  motion_validation: 'validate_and_order_motions',
  motion_ballot: 'chair_ruling',
  caucus_open: 'open_caucus',
  floor_window: 'chair_ruling',
  speaker_recognition: 'recognize_speaker',
  speech: 'chair_ruling',
  listener_batch: 'chair_ruling',
  formal_point_window: 'chair_ruling',
  point_response: 'chair_ruling',
  caucus_closed: 'chair_ruling',
  run_complete: 'complete_run',
};

export function resolutionTypeFor(phase: ProceduralPhase): string {
  switch (phase) {
    case 'preparation': return 'research_assignment';
    case 'conference_reset': return 'conference_reset';
    case 'motion_window': return 'motion_window';
    case 'motion_validation': return 'motion_validation';
    case 'motion_ballot': return 'motion_ballot';
    case 'caucus_open': return 'caucus_open';
    case 'floor_window': return 'floor_window';
    case 'speaker_recognition': return 'speaker_recognition';
    case 'speech': return 'speech';
    case 'listener_batch': return 'listener_batch';
    case 'formal_point_window': return 'formal_point_window';
    case 'point_response': return 'point_response';
    case 'caucus_closed': return 'completion';
    default: return phase;
  }
}

/** One planned system activity (chair/system transition, no provider work). */
function systemActivity(run: RunView, workerEpoch: number, ordinal: number, retryOrdinal: number, activityType: ActivityType, triggerRef?: string): PlannedActivity {
  return { id: ids.activityId(run.id, run.stepSeq + 1, workerEpoch, ordinal, retryOrdinal), actorId: null, activityType, triggerType: 'system', ...(triggerRef ? { triggerRef } : {}), ordinal, required: true };
}

/** One planned delegate activity mirroring the engine's per-delegate loop. */
function delegateActivity(run: RunView, workerEpoch: number, ordinal: number, retryOrdinal: number, delegate: DelegateView, reason: string, opportunityId: string): PlannedActivity {
  return { id: ids.activityId(run.id, run.stepSeq + 1, workerEpoch, ordinal, retryOrdinal), actorId: delegate.id, activityType: delegateActivityType[reason] ?? 'chair_ruling', triggerType: 'procedural', triggerRef: opportunityId, opportunityId, ordinal, required: true };
}

interface StateView {
  prepared?: string[];
  preparationContinuations?: Record<string, number>;
  preparationFinalizations?: Record<string, number>;
  currentSpeaker?: string | null;
  caucusRemaining?: number;
  selectedMotion?: { totalSeconds?: number; speakerSeconds?: number; topic?: string; fallback?: boolean } | null;
  pendingPoint?: { eventId: string; delegateId: string; target: string; pointType: string; content: string } | null;
}

/** Compaction step: one delegate activity, system-triggered. */
export function planCompaction(run: RunView, delegate: DelegateView, workerEpoch: number, retryOrdinal = 1): ResolutionPlan {
  // §7.4: compaction is its own activity type; never prepare_motion.
  const activity: PlannedActivity = {
    id: ids.activityId(run.id, run.stepSeq + 1, workerEpoch, 1, retryOrdinal),
    actorId: delegate.id,
    activityType: 'compact_delegate_session',
    triggerType: 'context_compaction',
    triggerRef: `opp_compact_${run.stepSeq + 1}_${delegate.id}`,
    ordinal: 1,
    required: true,
  };
  return {
    runId: run.id,
    intendedStepSeq: run.stepSeq + 1,
    phaseBefore: run.phase,
    resolutionType: 'compaction',
    commitPolicy: 'ordered_single',
    workerEpoch,
    retryOrdinal,
    activities: [activity],
  };
}

/** Deterministic plan for the next step (§14 phase mappings). */
export function planNextStep(input: {
  run: RunView;
  state: Record<string, unknown>;
  delegates: DelegateView[];
  scenario: Scenario;
  workerEpoch: number;
  retryOrdinal?: number;
}): ResolutionPlan {
  const { run, delegates, workerEpoch, retryOrdinal = 1 } = input;
  const state = input.state as StateView;
  const phase = run.phase;
  const activities: PlannedActivity[] = [];
  const add = (activity: PlannedActivity) => { activities.push({ ...activity, ordinal: activities.length + 1, id: ids.activityId(run.id, run.stepSeq + 1, workerEpoch, activities.length + 1, retryOrdinal) }); };

  switch (phase) {
    case 'preparation': {
      const delegate = delegates.find((item) => !(state.prepared ?? []).includes(item.id));
      if (!delegate) { add(systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'preparation.completed')); break; }
      const continuation = state.preparationContinuations?.[delegate.id] ?? 0;
      const reason = continuation >= run.config.limits.preparationContinuations ? 'preparation_finalize' : 'preparation_research';
      add(delegateActivity(run, workerEpoch, 1, retryOrdinal, delegate, reason, `opp_prepare_${run.stepSeq + 1}_${delegate.id}`));
      break;
    }
    case 'preparation_finalization': {
      const delegate = delegates.find((item) => !(state.prepared ?? []).includes(item.id));
      if (!delegate) { add(systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'preparation.completed')); break; }
      add(delegateActivity(run, workerEpoch, 1, retryOrdinal, delegate, 'preparation_finalize', `opp_prepare_${run.stepSeq + 1}_${delegate.id}`));
      break;
    }
    case 'conference_reset':
    case 'motion_validation':
    case 'caucus_open':
    case 'speaker_recognition':
      add(systemActivity(run, workerEpoch, 1, retryOrdinal, systemActivityType[phase]));
      break;
    case 'motion_window':
      for (const delegate of delegates) add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, 'motion_intent', `opp_motion_${run.stepSeq + 1}_${delegate.id}`));
      break;
    case 'motion_ballot':
      for (const delegate of delegates) add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, 'procedural_vote', `opp_vote_${run.stepSeq + 1}_${delegate.id}`));
      break;
    case 'floor_window': {
      // §7.2: an expired caucus leaves no real work; plan one chair ruling.
      const expired = (state.caucusRemaining ?? 0) < (state.selectedMotion?.speakerSeconds ?? 60);
      if (expired) { add(systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'floor.expired')); break; }
      for (const delegate of delegates) add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, 'floor_intent', `opp_floor_${run.stepSeq + 1}_${delegate.id}`));
      break;
    }
    case 'speech': {
      const speaker = delegates.find((item) => item.id === state.currentSpeaker);
      if (speaker) add(delegateActivity(run, workerEpoch, 1, retryOrdinal, speaker, 'recognized_speech', `opp_speech_${run.stepSeq + 1}_${speaker.id}`));
      else add(systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'speech.absent'));
      break;
    }
    case 'listener_batch':
      for (const delegate of delegates) {
        if (delegate.id === state.currentSpeaker) continue;
        add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, 'listen_to_utterance', `opp_listen_${run.stepSeq + 1}_${delegate.id}`));
      }
      break;
    case 'formal_point_window': {
      // §7.2: points disabled by procedure leave no real work.
      if (!input.scenario.procedure.allowPointsOfInformation) { add(systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'points.disabled')); break; }
      for (const delegate of delegates) add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, 'formal_point', `opp_point_${run.stepSeq + 1}_${delegate.id}`));
      break;
    }
    case 'point_response': {
      const target = state.pendingPoint?.target;
      const delegate = delegates.find((item) => item.id === target);
      if (delegate) add(delegateActivity(run, workerEpoch, 1, retryOrdinal, delegate, 'answer_directed_point', `opp_point_answer_${state.pendingPoint!.eventId}`));
      else add(systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'point.response_not_required'));
      break;
    }
    case 'caucus_closed':
      add(systemActivity(run, workerEpoch, 1, retryOrdinal, 'complete_run'));
      break;
    default:
      add(systemActivity(run, workerEpoch, 1, retryOrdinal, systemActivityType[phase] ?? 'chair_ruling'));
  }

  return {
    runId: run.id,
    intendedStepSeq: run.stepSeq + 1,
    phaseBefore: phase,
    resolutionType: resolutionTypeFor(phase),
    commitPolicy: 'all_settled',
    workerEpoch,
    retryOrdinal,
    activities,
  };
}
