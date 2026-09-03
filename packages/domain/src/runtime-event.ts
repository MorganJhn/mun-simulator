/**
 * Runtime event domain model (revision directive §3.1, §8.1, §9).
 *
 * A runtime event is an immutable append-only fact about the running system.
 * It is NOT automatically a visible stream card; the stream projector decides
 * that. Events are grouped into families with typed payloads.
 */

export type RuntimeEventAuthority = 'observational' | 'authoritative';
export type RuntimeEventVisibility = 'public' | 'delegate_private' | 'omniscient' | 'system';
export type RuntimeEventChannel = 'proceeding' | 'ambient' | 'trace' | 'control' | 'technical';

/**
 * §Phase-4: event audience scope. `committee` is the default procedural
 * stream; `substream` marks deliberation-room content. streamSeq remains
 * globally monotonic; roomSeq is monotonic within one (run, scopeId) room.
 */
export type RuntimeEventScope = 'committee' | 'substream';

export interface RuntimeEventBase {
  id: string;
  runId: string;
  streamSeq: number;
  eventType: string;
  authority: RuntimeEventAuthority;
  visibility: RuntimeEventVisibility;
  channel: RuntimeEventChannel;
  /** §Phase-4: event audience scope; defaults to 'committee'. */
  scope?: RuntimeEventScope;
  /** §Phase-4: the room id for scope='substream' events. */
  scopeId?: string;
  /** §Phase-4: monotonic within one room; allocated at append time. */
  roomSeq?: number;
  /** §timeline-064 Task 4 (§6.2): explicit timeline scope. 'branch' events
   * belong to exactly one timeline branch (branchId required); 'global'
   * events are cross-timeline operational notices. Absent at append time is
   * derived deterministically: committed_step_id → its step's branch,
   * else step_attempt_id → the attempt's branch, else 'global'. */
  timelineScope?: 'global' | 'branch';
  branchId?: string;
  stepAttemptId?: string;
  committedStepId?: string;
  activityId?: string;
  invocationId?: string;
  traceNodeId?: string;
  actorId?: string;
  domainEventId?: string;
  status?: string;
  summary?: string;
  occurredAt: string;
}

/** Input form: id, streamSeq, and occurredAt are allocated by the store. */
export type NewRuntimeEvent = Omit<RuntimeEventBase, 'id' | 'streamSeq' | 'occurredAt'> & {
  payload: Record<string, unknown>;
};

export interface RuntimeEvent extends RuntimeEventBase {
  payload: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Typed payloads per family (§9.1-§9.9)
// ---------------------------------------------------------------------------

/** §9.1 step-attempt events. */
export type StepAttemptEventType =
  | 'step_attempt.started'
  | 'step_attempt.commit_started'
  | 'step_attempt.committed'
  | 'step_attempt.failed'
  | 'step_attempt.cancel_requested'
  | 'step_attempt.cancelled'
  | 'step_attempt.abandoned';

export interface StepAttemptEventPayload {
  attemptId: string;
  intendedStepSeq: number;
  phaseBefore: string;
  resolutionType: string;
  workerEpoch: number;
  /** Present on committed events. */
  committedStepId?: string;
  stepSeq?: number;
  phaseAfter?: string;
  stateAfterHash?: string;
  firstStreamSeq?: number;
  lastStreamSeq?: number;
}

/** §9.2 activity events. */
export type ActivityEventType =
  | 'activity.scheduled'
  | 'activity.started'
  | 'activity.waiting'
  | 'activity.completed'
  | 'activity.failed'
  | 'activity.cancelled'
  | 'activity.abandoned'
  | 'activity.skipped';

export interface ActivityEventPayload {
  activityId: string;
  activityType: string;
  actorId: string | null;
  ordinal: number;
  triggerType: string;
  triggerRef?: string;
  /** Present on activity.skipped events (§7.3). */
  reason?: 'procedure_not_applicable' | 'window_disabled' | 'time_expired' | 'actor_unavailable' | 'short_circuited' | 'context_exhausted';
}

/** §9.3 trace events. */
export type TraceNodeEventType = 'trace.node_added' | 'trace.node_updated' | 'trace.node_completed';

export interface TraceNodeEventPayload {
  activityId: string;
  nodeId: string;
  parentNodeId: string | null;
  nodeType: string;
  revision: number;
  status: string;
  label: string;
}

/** §9.4 provider events. No secrets; request IDs and usage only. */
export type ProviderEventType =
  | 'provider.invocation_started'
  | 'provider.invocation_completed'
  | 'provider.invocation_failed'
  | 'provider.invocation_cancelled'
  | 'provider.retry_scheduled';

export interface ProviderEventPayload {
  invocationId: string;
  activityId?: string;
  attemptId?: string;
  providerRequestId?: string;
  model?: string;
  attempt?: number;
  retryDelayMs?: number;
  usage?: { inputTokens?: number; outputTokens?: number; cachedTokens?: number };
  error?: { code?: string; message?: string; retryable?: boolean };
}

/** §9.5 tool events. */
export type ToolEventType = 'tool.call_started' | 'tool.call_completed' | 'tool.call_failed' | 'tool.call_replayed';

export interface ToolEventPayload {
  toolCallId: string;
  activityId?: string;
  attemptId?: string;
  invocationId?: string;
  name: string;
  canonicalArgumentsHash?: string;
  status: string;
  /** Same provider call id with a different name/arguments: provenance conflict. */
  provenanceConflict?: boolean;
}

/** §9.6 artifact events. */
export type ArtifactEventType =
  | 'artifact.read'
  | 'artifact.write_staged'
  | 'artifact.write_committed'
  | 'artifact.write_abandoned';

export interface ArtifactEventPayload {
  artifactType: string;
  delegateId?: string;
  revision?: number;
  bytes?: number;
  contentHash?: string;
}

/** §9.7 proceeding events (authoritative; written in the commit transaction). */
export type ProceedingEventType =
  | 'proceeding.public_event_committed'
  | 'proceeding.private_event_committed'
  | 'proceeding.phase_changed'
  | 'proceeding.step_committed';

export interface ProceedingEventPayload {
  domainEventId: string;
  type: string;
  content?: string;
  actorId?: string | null;
  committedStepId?: string;
  stepSeq?: number;
  phaseBefore?: string;
  phaseAfter?: string;
  stateAfterHash?: string;
  firstStreamSeq?: number;
  lastStreamSeq?: number;
}

/** §9.8 control events. */
export type ControlEventType =
  | 'control.play_next_requested'
  | 'control.auto_start_requested'
  | 'control.pause_after_step_requested'
  | 'control.stop_requested'
  | 'control.recover_requested'
  | 'control.resume_requested'
  | 'control.continue_deferred_requested'
  | 'control.state_changed';

export interface ControlEventPayload {
  action: string;
  requestId?: string;
  desiredState?: string;
  executionMode?: string;
  remainingStepBudget?: number | null;
  controlRevision?: number;
}

/** §9.9 technical events. */
export type TechnicalEventType =
  | 'technical.worker_acquired'
  | 'technical.worker_heartbeat_lost'
  | 'technical.worker_fenced'
  | 'technical.projection_rebuilt'
  | 'technical.recovery_started'
  | 'technical.recovery_completed';

export interface TechnicalEventPayload {
  owner?: string;
  epoch?: number;
  leaseExpiresAt?: string;
  heartbeatAt?: string;
  projectorName?: string;
  projectedThrough?: number;
  reason?: string;
  [key: string]: unknown;
}

export type RuntimeEventPayload =
  | StepAttemptEventPayload
  | ActivityEventPayload
  | TraceNodeEventPayload
  | ProviderEventPayload
  | ToolEventPayload
  | ArtifactEventPayload
  | ProceedingEventPayload
  | ControlEventPayload
  | TechnicalEventPayload
  | Record<string, unknown>;

/** Event-family literal unions for constructing typed events. */
export type RuntimeEventFamily =
  | { eventType: StepAttemptEventType; payload: StepAttemptEventPayload }
  | { eventType: ActivityEventType; payload: ActivityEventPayload }
  | { eventType: TraceNodeEventType; payload: TraceNodeEventPayload }
  | { eventType: ProviderEventType; payload: ProviderEventPayload }
  | { eventType: ToolEventType; payload: ToolEventPayload }
  | { eventType: ArtifactEventType; payload: ArtifactEventPayload }
  | { eventType: ProceedingEventType; payload: ProceedingEventPayload }
  | { eventType: ControlEventType; payload: ControlEventPayload }
  | { eventType: TechnicalEventType; payload: TechnicalEventPayload };
