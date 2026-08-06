/**
 * Stream moment domain model (revision directive §3.2, §8.5).
 *
 * A stream moment is the materialized user-facing projection of one or more
 * runtime events. It has a stable id and a revision; it may be updated in
 * place while work is in progress.
 */
import type { RuntimeEventVisibility } from './runtime-event.js';

export type StreamMomentKind =
  | 'activity'
  | 'listener_cluster'
  | 'proceeding'
  | 'step_boundary'
  | 'control_notice'
  | 'technical_notice'
  | 'document_presentation'
  | 'question_exchange';

export type StreamMomentHierarchyLevel = 'primary' | 'secondary' | 'ambient' | 'technical';

export type StreamMomentStatus = 'scheduled' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';

export interface StreamMoment {
  id: string;
  runId: string;
  firstStreamSeq: number;
  lastStreamSeq: number;
  revision: number;
  projectionVersion: number;

  kind: StreamMomentKind;
  hierarchyLevel: StreamMomentHierarchyLevel;
  visibility: RuntimeEventVisibility;

  activityId?: string;
  stepAttemptId?: string;
  committedStepId?: string;
  actorId?: string;

  status: StreamMomentStatus;
  title: string;
  summary?: string;
  metadata: Record<string, unknown>;

  startedAt: string;
  completedAt?: string;
}

/** Cluster metadata for a listener-cluster moment (§11.1). */
export interface ListenerClusterMetadata {
  triggerRef: string;
  activityType: string;
  stepAttemptId: string;
  listenerActivityIds: string[];
  listenerActorIds: string[];
  completedCount: number;
  failedCount: number;
  runningCount: number;
}

/** Step boundary metadata (§11.1). */
export interface StepBoundaryMetadata {
  stepId: string;
  stepSeq: number;
  attemptId: string;
  phaseBefore: string;
  phaseAfter: string;
  firstStreamSeq: number;
  lastStreamSeq: number;
  activityCount: number;
}
