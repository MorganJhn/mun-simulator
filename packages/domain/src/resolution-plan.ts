/**
 * Resolution plan domain model (revision directive §8.2, §14).
 *
 * The planner converts current authoritative state into one deterministic
 * semantic plan. Activity ids are preallocated in deterministic plan order.
 */
import type { ProceduralPhase } from '../../contracts/src/index.js';
import type { ActivityType } from './activity.js';

export type CommitPolicy = 'all_settled' | 'ordered_single';

export interface PlannedActivity {
  id: string;
  actorId: string | null;
  activityType: ActivityType;
  opportunityId?: string;
  triggerType: string;
  triggerRef?: string;
  ordinal: number;
  required: boolean;
}

export interface ResolutionPlan {
  runId: string;
  intendedStepSeq: number;
  phaseBefore: ProceduralPhase;
  resolutionType: string;
  commitPolicy: CommitPolicy;
  workerEpoch: number;
  /** §5.3-§5.4: retry identity is separate from the fencing epoch. */
  retryOrdinal: number;
  activities: PlannedActivity[];
}
