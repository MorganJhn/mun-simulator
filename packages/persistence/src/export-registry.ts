/**
 * §13.5: persistence-owned export descriptor registry — moved verbatim from
 * the legacy HarnessDatabase module. The narrow interface consumed by
 * packages/export is unchanged: EXPORT_TABLES, DOCUMENT_CHILD_TABLE_KEYS,
 * ExportTableKey, ExportTableDescriptor.
 */
/**
 * §Step 4A: persistence-owned export descriptor registry.
 *
 * Every exported collection is described here — table name, record type,
 * TOTAL order, and run-scoping strategy — so callers never pass ad hoc SQL
 * identifiers into `tableRows`. A descriptor's `orderBy` is valid only when
 * it ends in a unique id column or the complete declared composite
 * primary/unique key (validated against migrations 001-025).
 *
 * Scoping: `direct_run_id` filters the table's own run_id column;
 * `parent_join` scopes child rows that lack run_id through an owning parent
 * table (deliberation_room_memberships joins deliberation_rooms;
 * committee_document_* child tables join committee_documents). The export
 * never retrieves child rows solely because their ids are known.
 *
 * Authoritativeness (Step 4A §14): rows carrying `record_state` are
 * authoritative iff record_state = 'committed'. Room lifecycle tables
 * without a record_state column are written ONLY inside a committed step
 * transaction (migration 025), so their exported rows are always
 * authoritative.
 */
export type ExportTableKey = keyof typeof EXPORT_TABLES;
/** §corrective S14: the document child keys whose public export plan is a
 * parent EXISTS — the only keys `publicOnly` iteration may filter. */
export const DOCUMENT_CHILD_TABLE_KEYS = new Set<ExportTableKey>([
  'committeeDocumentRevisions',
  'committeeDocumentOperations',
  'committeeDocumentComments',
  'committeeDocumentRoles',
  'committeeDocumentLocks',
  'committeeDocumentConflicts',
  'documentWorkspaceLinks',
]);
/** §corrective F0: a fenced create-run reservation lease. `holderToken` is
 * random per acquisition; `generation` increases on every takeover. All
 * ownership mutations are CAS updates keyed on (holder_token, generation). */
/** Durable create-run reservation row (the idempotency source of truth). */
export interface ExportTableDescriptor {
  table: string;
  recordType: string;
  orderBy: readonly string[];
  scope:
    | { type: 'direct_run_id'; runIdColumn: string }
    | { type: 'parent_join'; parentTable: string; parentAlias: string; childAlias: string; joinSql: string; parentRunIdColumn: string };
  /** §corrective S14: computed authoritative flag via a fixed registry-owned
   * join — the export never materializes attempt/activity maps. */
  authoritativeJoin?: string;
  authoritativeExpression?: string;
  /** §9.3: extra row predicate (direct-scope tables only) — e.g. exports of
   * stream_moments must never leak a superseded projection generation. */
  whereSql?: string;
}

export const EXPORT_TABLES = {
  resolutionSteps: { table: 'resolution_steps', recordType: 'step', orderBy: ['step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  traceEvents: { table: 'trace_events', recordType: 'event', orderBy: ['event_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  proceduralSnapshots: { table: 'timeline_snapshots', recordType: 'state_snapshot', orderBy: ['branch_id', 'branch_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  sessions: { table: 'agent_sessions', recordType: 'session', orderBy: ['generation', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  motions: { table: 'motions', recordType: 'motion', orderBy: ['created_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  committeeSessions: { table: 'committee_sessions', recordType: 'committee_session', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  motionsV2: { table: 'motions_v2', recordType: 'motion_v2', orderBy: ['created_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  committeeDocuments: { table: 'committee_documents', recordType: 'committee_document', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  committeeDocumentRevisions: { table: 'committee_document_revisions', recordType: 'committee_document_revision', orderBy: ['revision', 'id'], scope: { type: 'parent_join', parentTable: 'committee_documents', parentAlias: 'document', childAlias: 'child', joinSql: 'document.id = child.document_id', parentRunIdColumn: 'run_id' } },
  committeeDocumentOperations: { table: 'committee_document_operations', recordType: 'committee_document_operation', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  committeeDocumentConflicts: { table: 'committee_document_conflicts', recordType: 'committee_document_conflict', orderBy: ['id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  committeeDocumentLocks: { table: 'committee_document_locks', recordType: 'committee_document_lock', orderBy: ['locked_at_step_seq', 'id'], scope: { type: 'parent_join', parentTable: 'committee_documents', parentAlias: 'document', childAlias: 'child', joinSql: 'document.id = child.document_id', parentRunIdColumn: 'run_id' } },
  committeeDocumentRoles: { table: 'committee_document_roles', recordType: 'committee_document_role', orderBy: ['created_at', 'document_id', 'delegate_id', 'role'], scope: { type: 'parent_join', parentTable: 'committee_documents', parentAlias: 'document', childAlias: 'child', joinSql: 'document.id = child.document_id', parentRunIdColumn: 'run_id' } },
  committeeDocumentComments: { table: 'committee_document_comments', recordType: 'committee_document_comment', orderBy: ['created_at', 'id'], scope: { type: 'parent_join', parentTable: 'committee_documents', parentAlias: 'document', childAlias: 'child', joinSql: 'document.id = child.document_id', parentRunIdColumn: 'run_id' } },
  invocations: { table: 'invocations', recordType: 'invocation', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  providerMessages: { table: 'provider_messages', recordType: 'provider_message', orderBy: ['message_order', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  contextTelemetry: { table: 'context_telemetry', recordType: 'context_telemetry', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  toolCalls: { table: 'tool_calls', recordType: 'tool_call', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  researchRevisions: { table: 'research_revisions', recordType: 'research_revision', orderBy: ['revision', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  notebookRevisions: { table: 'notebook_revisions', recordType: 'notebook_revision', orderBy: ['revision', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  sourceAccesses: { table: 'source_accesses', recordType: 'source_access', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  ballots: { table: 'ballots', recordType: 'ballot', orderBy: ['created_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  randomDraws: { table: 'random_draws', recordType: 'random_draw', orderBy: ['step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  stepAttempts: { table: 'step_attempts', recordType: 'step_attempt', orderBy: ['intended_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  // §corrective S14 (§16.3): activity authoritativeness is a computed
  // iterator field — the export never materializes attempt/activity maps.
  activities: { table: 'activities', recordType: 'activity', orderBy: ['started_stream_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' }, authoritativeJoin: 'LEFT JOIN step_attempts att ON att.id = activities.step_attempt_id', authoritativeExpression: "CASE WHEN att.status = 'committed' THEN 1 ELSE 0 END" },
  activityTraceNodes: { table: 'activity_trace_nodes', recordType: 'activity_trace_node', orderBy: ['ordinal', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' }, authoritativeJoin: 'LEFT JOIN activities act ON act.id = activity_trace_nodes.activity_id LEFT JOIN step_attempts att ON att.id = act.step_attempt_id', authoritativeExpression: "CASE WHEN att.status = 'committed' THEN 1 ELSE 0 END" },
  runtimeEvents: { table: 'runtime_events', recordType: 'runtime_event', orderBy: ['stream_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  streamMoments: { table: 'stream_moments', recordType: 'stream_moment', orderBy: ['last_stream_seq', 'id', 'projection_generation'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' }, whereSql: "stream_moments.projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)" },
  runControl: { table: 'run_control', recordType: 'run_control', orderBy: ['run_id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  // §Step 4A §9-§11: Phase-4 deliberation-room tables. Orders follow the
  // recommended total orders, verified against the migration 025 PKs.
  deliberationRooms: { table: 'deliberation_rooms', recordType: 'deliberation_room', orderBy: ['created_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  deliberationRoomMemberships: { table: 'deliberation_room_memberships', recordType: 'deliberation_room_membership', orderBy: ['room_id', 'delegate_id', 'joined_step_seq', 'id'], scope: { type: 'parent_join', parentTable: 'deliberation_rooms', parentAlias: 'room', childAlias: 'child', joinSql: 'room.id = child.room_id', parentRunIdColumn: 'run_id' } },
  delegateRoomPresence: { table: 'delegate_room_presence', recordType: 'delegate_room_presence', orderBy: ['delegate_id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  deliberationRoomMessages: { table: 'deliberation_room_messages', recordType: 'deliberation_room_message', orderBy: ['room_id', 'room_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  deliberationRoomCycleBudgets: { table: 'deliberation_room_cycle_budgets', recordType: 'deliberation_room_cycle_budget', orderBy: ['room_id', 'cycle', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  roomParticipantRuntime: { table: 'room_participant_runtime', recordType: 'room_participant_runtime', orderBy: ['room_id', 'delegate_id', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  roomSchedulerDecisions: { table: 'room_scheduler_decisions', recordType: 'room_scheduler_decision', orderBy: ['parent_session_id', 'cycle', 'decision_ordinal', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  roomWakes: { table: 'room_wakes', recordType: 'room_wake', orderBy: ['room_id', 'cycle', 'wake_ordinal', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  documentWorkspaceLinks: { table: 'document_workspace_links', recordType: 'document_workspace_link', orderBy: ['document_id', 'linked_at_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  delegateActionOpportunities: { table: 'delegate_action_opportunities', recordType: 'delegate_action_opportunity', orderBy: ['window_id', 'delegate_id', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  // §Phase-7: Chair controls + controller-neutral delegate tables.
  draftResolutionQuestions: { table: 'draft_resolution_questions', recordType: 'draft_resolution_question', orderBy: ['session_id', 'created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  chairCommands: { table: 'chair_commands', recordType: 'chair_command', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  participationWindows: { table: 'participation_windows', recordType: 'participation_window', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  delegateActionSubmissions: { table: 'delegate_action_submissions', recordType: 'delegate_action_submission', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  delegateSuggestions: { table: 'delegate_suggestions', recordType: 'delegate_suggestion', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  delegateControlAssignments: { table: 'delegate_control_assignments', recordType: 'delegate_control_assignment', orderBy: ['active_from_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  delegateMessages: { table: 'delegate_messages', recordType: 'delegate_message', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  delegateMessageDeliveries: { table: 'delegate_message_deliveries', recordType: 'delegate_message_delivery', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  timelineBranches: { table: 'run_timeline_branches', recordType: 'timeline_branch', orderBy: ['ordinal', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  scheduledSessionInstances: { table: 'run_scheduled_session_instances', recordType: 'scheduled_session_instance', orderBy: ['branch_id', 'ordinal', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  phaseCheckpoints: { table: 'run_phase_checkpoints', recordType: 'phase_checkpoint', orderBy: ['step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  milestoneOutcomes: { table: 'run_milestone_outcomes', recordType: 'milestone_outcome', orderBy: ['scheduled_session_instance_id', 'milestone_id', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  phaseSummaries: { table: 'run_phase_summaries', recordType: 'phase_summary', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  delegatePhaseMetrics: { table: 'run_delegate_phase_metrics', recordType: 'delegate_phase_metric', orderBy: ['checkpoint_id', 'delegate_id'], scope: { type: 'parent_join', parentTable: 'run_phase_checkpoints', parentAlias: 'checkpoint', childAlias: 'child', joinSql: 'checkpoint.id = child.checkpoint_id', parentRunIdColumn: 'run_id' } },
  documentPolicyStates: { table: 'run_document_policy_state', recordType: 'document_policy_state', orderBy: ['branch_id', 'run_id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  substantiveBallots: { table: 'substantive_ballots', recordType: 'substantive_ballot', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  substantiveVotes: { table: 'substantive_votes', recordType: 'substantive_vote', orderBy: ['ballot_id', 'delegate_id'], scope: { type: 'parent_join', parentTable: 'substantive_ballots', parentAlias: 'ballot', childAlias: 'child', joinSql: 'ballot.id = child.ballot_id', parentRunIdColumn: 'run_id' } },
  draftResolutionOutcomes: { table: 'draft_resolution_outcomes', recordType: 'draft_resolution_outcome', orderBy: ['branch_id', 'document_id', 'run_id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  preparationDelegateStates: { table: 'preparation_delegate_states', recordType: 'preparation_delegate_state', orderBy: ['delegate_id', 'run_id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  preparationTaskStates: { table: 'preparation_task_states', recordType: 'preparation_task_state', orderBy: ['delegate_id', 'task', 'run_id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  preparationRounds: { table: 'preparation_rounds', recordType: 'preparation_round', orderBy: ['ordinal', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  preparationRoundOutcomes: { table: 'preparation_round_outcomes', recordType: 'preparation_round_outcome', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  preparationBudgetEntries: { table: 'preparation_budget_entries', recordType: 'preparation_budget_entry', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  preparationInterventions: { table: 'preparation_interventions', recordType: 'preparation_intervention', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  preparationCompletionRequests: { table: 'preparation_completion_requests', recordType: 'preparation_completion_request', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  preparationValidationFindings: { table: 'preparation_validation_findings', recordType: 'preparation_validation_finding', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  preparationProviderIncidents: { table: 'preparation_provider_incidents', recordType: 'preparation_provider_incident', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  preparationProviderState: { table: 'preparation_provider_state', recordType: 'preparation_provider_state', orderBy: ['run_id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  preparationStreamSegments: { table: 'preparation_stream_segments', recordType: 'preparation_stream_segment', orderBy: ['seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
} as const satisfies Record<string, ExportTableDescriptor>;
