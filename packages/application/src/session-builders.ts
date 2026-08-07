import { DeterministicIdGenerator } from '../../persistence/src/index.js';
import type { PlannedActivity, ResolutionPlan } from '../../domain/src/resolution-plan.js';
import type { RunView, DelegateView } from '../../contracts/src/index.js';
import type { StepEvent } from './step-committer.js';

/**
 * §ARCH-05: shared mechanical builders for session planners.
 *
 * Every session handler previously carried byte-identical copies of
 * `event`, `systemActivity`, `delegateActivity`, `plan` and the
 * `planOneDelegate`/`planDelegateBatch`/`planSystemTransition` shapes.
 * They are pure functions of their inputs — id generation is
 * deterministic per (run, step, workerEpoch, ordinal), so sharing one
 * instance changes nothing in committed output.
 */

const ids = new DeterministicIdGenerator();

/** One StepEvent (visibility-tagged); the shared event-record shape. */
export function sessionEvent(
  visibility: 'public' | 'delegate_private' | 'system' | 'debug',
  type: string,
  content: string,
  actorId: string | null = null,
  payload: Record<string, unknown> = {},
): StepEvent {
  return { visibility, type, content, actorId, payload };
}

/** One planned system activity (chair/system transition, no provider work). */
export function sessionSystemActivity(run: RunView, workerEpoch: number, ordinal: number, retryOrdinal: number, activityType: string, triggerRef?: string): PlannedActivity {
  return { id: ids.activityId(run.id, run.stepSeq + 1, workerEpoch, ordinal, retryOrdinal), actorId: null, activityType: activityType as PlannedActivity['activityType'], triggerType: 'system', ...(triggerRef ? { triggerRef } : {}), ordinal, required: true };
}

/** One planned delegate activity (provider work for the named delegate). */
export function sessionDelegateActivity(run: RunView, workerEpoch: number, ordinal: number, retryOrdinal: number, delegate: DelegateView, activityType: string, reason: string, opportunityId: string): PlannedActivity {
  return { id: ids.activityId(run.id, run.stepSeq + 1, workerEpoch, ordinal, retryOrdinal), actorId: delegate.id, activityType: activityType as PlannedActivity['activityType'], triggerType: 'procedural', triggerRef: opportunityId, opportunityId, ordinal, required: true };
}

/** The session-execution resolution plan wrapper. */
export function sessionPlan(run: RunView, workerEpoch: number, retryOrdinal: number, activities: PlannedActivity[]): ResolutionPlan {
  return { runId: run.id, intendedStepSeq: run.stepSeq + 1, phaseBefore: run.phase, resolutionType: 'session_execution', commitPolicy: 'all_settled', workerEpoch, retryOrdinal, activities };
}

/** One delegate activity (single-activity shape). */
export function sessionPlanOneDelegate(run: RunView, workerEpoch: number, delegate: DelegateView, activityType: string, reason: string, retryOrdinal = 1, opportunityId?: string): ResolutionPlan {
  return sessionPlan(run, workerEpoch, retryOrdinal, [sessionDelegateActivity(run, workerEpoch, 1, retryOrdinal, delegate, activityType, reason, opportunityId ?? `opp_${run.stepSeq + 1}_${delegate.id}`)]);
}

/** One delegate activity per delegate, ordinals in roster order. */
export function sessionPlanDelegateBatch(run: RunView, workerEpoch: number, delegates: DelegateView[], activityType: string, reason: string, retryOrdinal = 1): ResolutionPlan {
  const activities = delegates.map((delegate, index) => sessionDelegateActivity(run, workerEpoch, index + 1, retryOrdinal, delegate, activityType, reason, `opp_${reason}_${run.stepSeq + 1}_${delegate.id}`));
  return sessionPlan(run, workerEpoch, retryOrdinal, activities);
}

/** Pure stage transition: one system activity carrying the stage as trigger. */
export function sessionPlanSystemTransition(run: RunView, workerEpoch: number, stage: string, retryOrdinal = 1): ResolutionPlan {
  return sessionPlan(run, workerEpoch, retryOrdinal, [sessionSystemActivity(run, workerEpoch, 1, retryOrdinal, 'chair_ruling', `${stage}.transition`)]);
}
