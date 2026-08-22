/**
 * Activity and trace node domain model (revision directive §3.3, §3.5, §6.3, §6.4).
 *
 * An activity is one semantic operation performed by one actor (never
 * provider-specific language). A trace node is one explicit node in an
 * activity's persisted execution tree.
 */

export type ActivityType =
  | 'research_assignment'
  | 'preparation_finalization'
  | 'conference_session_reset'
  | 'pass_diplomatic_note'
  | 'coordinate_backroom_diplomacy'
  | 'respond_to_crisis'
  | 'prepare_motion'
  | 'evaluate_motion'
  | 'validate_and_order_motions'
  | 'cast_vote'
  | 'open_caucus'
  | 'request_floor'
  | 'recognize_speaker'
  | 'draft_speech'
  | 'deliver_speech'
  | 'listen_to_speech'
  | 'update_notes'
  | 'raise_point'
  | 'answer_point'
  | 'compact_delegate_session'
  | 'chair_ruling'
  | 'complete_run'
  | 'deliberation_room_turn'
  | 'administer_deliberation_room'
  | 'settle_deliberation_cycle'
  | 'request_cotw_floor'
  | 'deliver_cotw_speech'
  | 'listen_to_cotw_speech'
  | 'present_draft_resolution'
  | 'ask_draft_resolution_question'
  | 'answer_draft_resolution_question'
  | 'submit_roll_call'
  | 'request_gsl'
  | 'deliver_gsl_speech';

export type ActivityStatus = 'scheduled' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'abandoned' | 'skipped';

export type ActivityOutcomeType = 'terminal_action' | 'observation' | 'no_action' | 'failure' | 'suggestion';

export interface ActivityView {
  id: string;
  runId: string;
  stepAttemptId: string;
  committedStepId: string | null;
  parentActivityId: string | null;
  retryOfActivityId: string | null;
  opportunityId: string | null;
  actorId: string | null;
  activityType: ActivityType;
  triggerType: string;
  triggerRef: string | null;
  status: ActivityStatus;
  outcomeType: ActivityOutcomeType | null;
  outcomeRef: string | null;
  summary: string | null;
  startedStreamSeq: number;
  endedStreamSeq: number | null;
  startedAt: string;
  completedAt: string | null;
}

export type TraceNodeType =
  | 'activity_root'
  | 'trigger'
  | 'context_delivery'
  | 'agent_cycle'
  | 'provider_invocation'
  | 'reasoning'
  | 'message'
  | 'tool_call'
  | 'tool_result'
  | 'artifact_read'
  | 'artifact_write'
  | 'state_read'
  | 'public_action'
  | 'private_action'
  | 'retry'
  | 'failure'
  | 'cancellation'
  | 'outcome';

export type TraceNodeStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'abandoned';

export interface TraceNodeView {
  id: string;
  runId: string;
  activityId: string;
  parentNodeId: string | null;
  ordinal: number;
  revision: number;
  nodeType: TraceNodeType;
  status: TraceNodeStatus;
  label: string;
  summary: string | null;
  inputRef: unknown | null;
  outputRef: unknown | null;
  metadata: Record<string, unknown>;
  startedAt: string | null;
  completedAt: string | null;
}

/** Listener cluster key (§11.1): runId + stepAttemptId + triggerRef + activityType. */
export interface ListenerClusterKey {
  runId: string;
  stepAttemptId: string;
  triggerRef: string;
  activityType: 'listen_to_speech';
}
