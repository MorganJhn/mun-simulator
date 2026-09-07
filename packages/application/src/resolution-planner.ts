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
import { INVOCATIONS } from '../../domain/src/invocation-registry.js';
import type { PlannedActivity, ResolutionPlan } from '../../domain/src/resolution-plan.js';
import { derivedSeed, Xoshiro128StarStar } from '../../domain/src/prng.js';
import { sessionHandlerFor } from './session-registry.js';
import type { ProceduralState } from './step-committer.js';

const ids = new DeterministicIdGenerator();

/** §backroom-diplomacy: the round's participant set — stable seeded chunks
 * of the roster (derivedSeed, never Math.random) rotated by diplomacyCursor.
 * Shared by planner + engine so the plan and the round always agree.
 * A 1-member tail chunk folds into the previous group (a solo channel is
 * meaningless). */
export function backroomParticipants(run: RunView, delegates: DelegateView[], state: ProceduralState): DelegateView[] {
  const schedule = run.config.diplomacy;
  if (!schedule || !schedule.enabled || delegates.length === 0) return [];
  const groups = backroomGroups(run.config.seed, delegates, schedule.delegatesPerRound);
  return groups[(state.diplomacyCursor ?? 0) % groups.length]!;
}

export function backroomGroups(seed: string, delegates: DelegateView[], perRound: number): DelegateView[][] {
  const shuffled = [...delegates];
  const prng = new Xoshiro128StarStar(derivedSeed(seed, 'backroom_diplomacy_groups', 0));
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(prng.next() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }
  const size = Math.min(perRound, shuffled.length);
  const groups: DelegateView[][] = [];
  for (let start = 0; start < shuffled.length; start += size) {
    const chunk = shuffled.slice(start, start + size);
    if (chunk.length === 1 && groups.length > 0) groups[groups.length - 1]!.push(chunk[0]!);
    else groups.push(chunk);
  }
  return groups;
}

/** § Phase 6: planner activity types derive from the canonical
 * InvocationRegistry — one owner, no mirrored tables. */
const delegateActivityType: Record<string, ActivityType> = Object.fromEntries(
  Object.entries(INVOCATIONS)
    .filter(([, spec]) => spec.activityType !== null)
    .map(([reason, spec]) => [reason, spec.activityType]),
) as Record<string, ActivityType>;

const systemActivityType: Record<ProceduralPhase, ActivityType> = {
  preparation: 'chair_ruling',
  preparation_review: 'chair_ruling',
  conference_reset: 'conference_session_reset',
  roll_call: 'chair_ruling',
  gsl: 'chair_ruling',
  note_passing: 'chair_ruling',
  backroom_diplomacy: 'chair_ruling',
  crisis_response: 'chair_ruling',
  motion_window: 'chair_ruling',
  motion_validation: 'validate_and_order_motions',
  motion_ballot: 'chair_ruling',
  session_execution: 'chair_ruling',
  session_hold: 'chair_ruling',
  substantive_voting: 'chair_ruling',
  run_complete: 'complete_run',
};

export function resolutionTypeFor(phase: ProceduralPhase): string {
  switch (phase) {
    case 'preparation': return 'research_assignment';
    case 'preparation_review': return 'preparation_review';
    case 'conference_reset': return 'conference_reset';
    case 'note_passing': return 'note_passing';
    case 'motion_window': return 'motion_window';
    case 'motion_validation': return 'motion_validation';
    case 'motion_ballot': return 'motion_ballot';
    case 'session_execution': return 'session_execution';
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
  activeSession?: { kind?: string; stage?: string } | null;
  pendingPoint?: { eventId: string; delegateId: string; target: string; pointType: string; content: string } | null;
  notePassingCursor?: number;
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
  state: ProceduralState;
  delegates: DelegateView[];
  scenario: Scenario;
  workerEpoch: number;
  retryOrdinal?: number;
  /** §gsl-transition: approved-unspoken GSL speakers (delegate ids, speaking order). */
  gslSpeakers?: string[];
  /** §Phase-4: committed room facts for unmoderated-caucus planning. */
  rooms?: import('./deliberation-room-context.js').RoomPlanContext;
}): ResolutionPlan {
  const { run, delegates, workerEpoch, retryOrdinal = 1 } = input;
  const state = input.state as StateView & ProceduralState;
  const phase = run.phase;
  const activities: PlannedActivity[] = [];
  const add = (activity: PlannedActivity) => { activities.push({ ...activity, ordinal: activities.length + 1, id: ids.activityId(run.id, run.stepSeq + 1, workerEpoch, activities.length + 1, retryOrdinal) }); };

  switch (phase) {
    case 'preparation': {
      const pending = delegates.filter((item) => !(state.prepared ?? []).includes(item.id));
      if (!pending.length) { add(systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'preparation.completed')); break; }
      for (const delegate of pending) {
        const continuation = state.preparationContinuations?.[delegate.id] ?? 0;
        const reason = continuation >= run.config.limits.preparationContinuations ? 'preparation_finalize' : 'preparation_research';
        add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, reason, `opp_prepare_${run.stepSeq + 1}_${delegate.id}`));
      }
      break;
    }
    case 'conference_reset':
    case 'motion_validation':
      add(systemActivity(run, workerEpoch, 1, retryOrdinal, systemActivityType[phase]));
      break;
    case 'note_passing': {
      const messaging = run.config.messaging;
      const participants = messaging?.mode === 'all_at_interval'
        ? delegates
        : delegates.length > 0 ? [delegates[(state.notePassingCursor ?? 0) % delegates.length]!] : [];
      for (const delegate of participants) add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, 'note_passing', `opp_note_${run.stepSeq + 1}_${delegate.id}`));
      if (participants.length === 0) add(systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'note_passing.empty'));
      break;
    }
    case 'backroom_diplomacy': {
      // §backroom-diplomacy: the group chunks are derived in the engine
      // handler (same helper) — the planner only needs the participant set
      // for THIS round (cursor group), mirrored from note_passing.
      const participants = backroomParticipants(run, delegates, state);
      for (const delegate of participants) add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, 'backroom_diplomacy', `opp_diplo_${run.stepSeq + 1}_${delegate.id}`));
      if (participants.length === 0) add(systemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', 'backroom_diplomacy.empty'));
      break;
    }
    case 'motion_window':
      for (const delegate of delegates) add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, 'motion_intent', `opp_motion_${run.stepSeq + 1}_${delegate.id}`));
      break;
    case 'roll_call':
      for (const delegate of delegates) add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, 'roll_call', `opp_roll_call_${run.stepSeq + 1}_${delegate.id}`));
      break;
    case 'gsl': {
      // Approved (unspoken) speakers give their speeches first; only when
      // nobody is queued to speak does the Chair collect new requests.
      const speakers = input.gslSpeakers ?? [];
      if (speakers.length > 0) {
        for (const speakerId of speakers) {
          const delegate = delegates.find((item) => item.id === speakerId);
          if (delegate) add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, 'gsl_speech', `opp_gsl_speech_${run.stepSeq + 1}_${delegate.id}`));
        }
        break;
      }
      for (const delegate of delegates) add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, 'gsl_request', `opp_gsl_request_${run.stepSeq + 1}_${delegate.id}`));
      break;
    }
    case 'motion_ballot':
      for (const delegate of delegates) add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, 'procedural_vote', `opp_vote_${run.stepSeq + 1}_${delegate.id}`));
      break;
    case 'substantive_voting':
      for (const delegate of delegates) add(delegateActivity(run, workerEpoch, activities.length + 1, retryOrdinal, delegate, 'procedural_vote', `opp_substantive_vote_${run.stepSeq + 1}_${delegate.id}`));
      break;
    case 'session_execution': {
      // §Phase-1: the active session's handler owns the stage machine.
      const session = state.activeSession;
      if (!session) throw new Error('session_execution requires activeSession');
      return sessionHandlerFor(session.kind).plan({
        run,
        state,
        session,
        delegates,
        workerEpoch,
        retryOrdinal,
        pointsEnabled: input.scenario.procedure.allowPointsOfInformation,
        ...(input.rooms ? { rooms: input.rooms } : {}),
      });
    }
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
