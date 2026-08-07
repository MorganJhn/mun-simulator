import { Type, type Static } from '@sinclair/typebox';

export const RunStatus = Type.Union([
  Type.Literal('created'), Type.Literal('running'), Type.Literal('pausing'),
  Type.Literal('stopping'), Type.Literal('paused'), Type.Literal('completed'), Type.Literal('failed')
]);
export const ProceduralPhase = Type.Union([
  Type.Literal('preparation'), Type.Literal('preparation_finalization'), Type.Literal('conference_reset'),
  Type.Literal('motion_window'), Type.Literal('motion_validation'), Type.Literal('motion_ballot'),
  Type.Literal('session_execution'), Type.Literal('document_review'), Type.Literal('run_complete')
]);
export type RunStatus = Static<typeof RunStatus>;
export type ProceduralPhase = Static<typeof ProceduralPhase>;
export type Visibility = 'public' | 'delegate_private' | 'system' | 'debug';
export type MockProfile = 'happy_path' | 'no_action' | 'fault_injection';
export type InvocationReason = 'preparation_research' | 'preparation_finalize' | 'motion_intent' | 'procedural_vote' | 'floor_intent' | 'recognized_speech' | 'listen_to_utterance' | 'formal_point' | 'answer_directed_point' | 'substream_room_turn' | 'substream_direct_response' | 'substream_document_conflict' | 'cotw_floor_intent' | 'cotw_speech' | 'cotw_listen' | 'draft_resolution_presentation' | 'draft_resolution_question' | 'draft_resolution_answer';
export interface RunConfig { scenarioId: string; seed: string; mode: 'mock' | 'provider'; mockProfile: MockProfile; rosterSize: number; provider: { endpoint:string; model: string; reasoningEffort: string; timeoutSeconds: number; opportunityTimeoutSeconds:number; concurrency: number; /** §audit SEC-01: credential binding policy; 'opencode_go' default. */ credentialSource?: 'opencode_go' | 'none' | 'explicit_dev' }; limits: { preparationContinuations: number; sourceReads: number; bankCodePoints: number; notebookCodePoints: number; conferenceContinuations: number; speechRate: number }; /** §Phase-4: deterministic mock scripting (e.g. the unmoderated motion) for API/CLI runs. */ mockScripting?: { motionByRosterPosition?: Partial<Record<number, MotionInput>> }; }
export type MotionType = 'moderated_caucus' | 'unmoderated_caucus' | 'consultation_of_whole' | 'present_draft_resolution';
export type MotionInput =
  | { motionType: 'moderated_caucus'; topic: string; totalDurationSeconds: number; speakerTimeSeconds: number }
  | { motionType: 'unmoderated_caucus'; purpose: string; totalDurationSeconds: number }
  | { motionType: 'consultation_of_whole'; topic: string; totalDurationSeconds: number; turnDurationSeconds: number }
  | { motionType: 'present_draft_resolution'; draftResolutionId: string };
/** Typed motion view returned by the repository and the v2 motions API. */
export interface MotionView {
  id: string;
  runId: string;
  proposerDelegateId: string;
  motionType: MotionType;
  payload: MotionInput;
  payloadHash: string;
  validity: 'valid' | 'invalid' | 'withdrawn';
  rulingCode: string | null;
  rulingSummary: string | null;
  createdStepSeq: number;
  createdAt: string;
}
export interface TraceEvent { id: string; stepId: string; eventSeq: number; publicSeq: number | null; visibility: Visibility; type: string; actorId: string | null; content: string; payload: Record<string, unknown>; createdAt: string; }
export interface RunView { id: string; status: RunStatus; phase: ProceduralPhase; stepSeq: number; seed: string; mode: 'mock' | 'provider'; config: RunConfig; createdAt: string; updatedAt: string; }
export interface DelegateView { id: string; country: string; rosterPosition: number; speakingCount: number; }
const ProviderOverridesSchema = Type.Object({
  endpoint: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  /** §audit SEC-01: credential binding policy. 'opencode_go' attaches the
   * server-held key only to approved origins; 'none' sends no credential;
   * 'explicit_dev' uses a caller-supplied apiKey on loopback/dev origins
   * only. */
  credentialSource: Type.Optional(Type.Union([Type.Literal('opencode_go'), Type.Literal('none'), Type.Literal('explicit_dev')])),
  /** §audit SEC-01: explicit credential for credentialSource 'explicit_dev'
   * only. Never persisted. */
  apiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  reasoningEffort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 600 })),
  opportunityTimeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600 })),
  concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 }))
}, { additionalProperties: false });
const LimitOverridesSchema = Type.Object({
  preparationContinuations: Type.Optional(Type.Integer({ minimum: 0, maximum: 64 })),
  sourceReads: Type.Optional(Type.Integer({ minimum: 0, maximum: 64 })),
  bankCodePoints: Type.Optional(Type.Integer({ minimum: 1, maximum: 64000 })),
  notebookCodePoints: Type.Optional(Type.Integer({ minimum: 1, maximum: 32000 })),
  conferenceContinuations: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
  speechRate: Type.Optional(Type.Integer({ minimum: 1, maximum: 400 }))
}, { additionalProperties: false });

const OpaqueId = () => Type.String({ minLength: 1, maxLength: 128 });

export const MotionInputSchema = Type.Union([
  Type.Object({ motion_type: Type.Literal('moderated_caucus'), topic: Type.String({ minLength: 1, maxLength: 240 }), total_duration_seconds: Type.Integer({ minimum: 60, maximum: 1200 }), speaker_time_seconds: Type.Integer({ minimum: 15, maximum: 180 }) }, { additionalProperties: false }),
  Type.Object({ motion_type: Type.Literal('unmoderated_caucus'), purpose: Type.String({ minLength: 1, maxLength: 240 }), total_duration_seconds: Type.Integer({ minimum: 60, maximum: 1800 }) }, { additionalProperties: false }),
  Type.Object({ motion_type: Type.Literal('consultation_of_whole'), topic: Type.String({ minLength: 1, maxLength: 240 }), total_duration_seconds: Type.Integer({ minimum: 60, maximum: 1800 }), turn_duration_seconds: Type.Integer({ minimum: 15, maximum: 180 }) }, { additionalProperties: false }),
  Type.Object({ motion_type: Type.Literal('present_draft_resolution'), draft_resolution_id: OpaqueId() }, { additionalProperties: false }),
]);
/** §Phase-4: JSON wire form of the CAMELCASE domain MotionInput used by
 * mock scripting (the run-config script is NOT the raise_motion tool
 * contract, which stays snake_case). */
export const MockScriptingMotionSchema = Type.Union([
  Type.Object({ motionType: Type.Literal('moderated_caucus'), topic: Type.String({ minLength: 1, maxLength: 240 }), totalDurationSeconds: Type.Integer({ minimum: 60, maximum: 1200 }), speakerTimeSeconds: Type.Integer({ minimum: 15, maximum: 180 }) }, { additionalProperties: false }),
  Type.Object({ motionType: Type.Literal('unmoderated_caucus'), purpose: Type.String({ minLength: 1, maxLength: 240 }), totalDurationSeconds: Type.Integer({ minimum: 60, maximum: 1800 }) }, { additionalProperties: false }),
  Type.Object({ motionType: Type.Literal('consultation_of_whole'), topic: Type.String({ minLength: 1, maxLength: 240 }), totalDurationSeconds: Type.Integer({ minimum: 60, maximum: 1800 }), turnDurationSeconds: Type.Integer({ minimum: 15, maximum: 180 }) }, { additionalProperties: false }),
  Type.Object({ motionType: Type.Literal('present_draft_resolution'), draftResolutionId: OpaqueId() }, { additionalProperties: false }),
]);

export const CreateRunSchema = Type.Object({
  scenarioId: Type.String({ minLength: 1, maxLength: 128 }),
  seed: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  mode: Type.Optional(Type.Union([Type.Literal('mock'), Type.Literal('provider')])),
  mockProfile: Type.Optional(Type.Union([Type.Literal('happy_path'), Type.Literal('no_action'), Type.Literal('fault_injection')])),
  model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  reasoningEffort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  provider: Type.Optional(ProviderOverridesSchema),
  limits: Type.Optional(LimitOverridesSchema),
  mockScripting: Type.Optional(Type.Object({ motionByRosterPosition: Type.Optional(Type.Record(Type.String(), MockScriptingMotionSchema)) }, { additionalProperties: false }))
}, { additionalProperties: false });
export const ProviderProbeSchema = Type.Object({
  mode: Type.Optional(Type.Union([Type.Literal('mock'), Type.Literal('provider')])), mockProfile: Type.Optional(Type.Union([Type.Literal('happy_path'), Type.Literal('no_action'), Type.Literal('fault_injection')])), endpoint: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })), credentialSource: Type.Optional(Type.Union([Type.Literal('opencode_go'), Type.Literal('none'), Type.Literal('explicit_dev')])), apiKey: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })), model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })), reasoningEffort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 }))
}, { additionalProperties: false });
export const CommandSchema = Type.Object({ commandId: Type.String({ minLength: 1, maxLength: 128 }), type: Type.Union([Type.Literal('advance_one_step'), Type.Literal('run_to_pause'), Type.Literal('pause'), Type.Literal('resume'), Type.Literal('export')]) }, { additionalProperties: false });
// §Phase-7: procedural Chair control is a SEPARATE command type and endpoint
// (never a ControlAction — execution control stays play_next/start_auto/
// pause_after_step/stop_now/resume).
export type ProcedureChairCommandAction = 'open_unmoderated_caucus' | 'open_consultation_of_whole' | 'open_draft_resolution_presentation' | 'recognize_cotw_speaker' | 'close_active_session' | 'approve_draft_resolution' | 'reject_draft_resolution' | 'adjourn_committee';
export type ProcedureChairCommand =
  | { action: 'open_unmoderated_caucus'; purpose: string; totalDurationSeconds: number }
  | { action: 'open_consultation_of_whole'; topic: string; totalDurationSeconds: number; turnDurationSeconds: number }
  | { action: 'open_draft_resolution_presentation'; draftResolutionId: string }
  | { action: 'recognize_cotw_speaker'; delegateId: string }
  | { action: 'close_active_session'; reason: string }
  | { action: 'approve_draft_resolution'; documentId: string; expectedRevision: number; assignedSymbol?: string }
  | { action: 'reject_draft_resolution'; documentId: string; expectedRevision: number; rejectionCode: string; summary: string; revisable: boolean }
  | { action: 'adjourn_committee'; reason: string };

export interface ChairCommandRequest {
  command: ProcedureChairCommand;
  expectedStepSeq: number;
  expectedPhase: ProceduralPhase;
  expectedControlRevision: number;
  expectedActiveSessionId: string | null;
}

export type ChairCommandStatus = 'accepted' | 'running' | 'completed' | 'rejected' | 'cancelled';

export interface ChairCommandView {
  id: string;
  runId: string;
  commandType: ProcedureChairCommandAction;
  payload: ProcedureChairCommand;
  requestHash: string;
  expectedStepSeq: number;
  expectedPhase: ProceduralPhase;
  expectedControlRevision: number;
  expectedActiveSessionId: string | null;
  status: ChairCommandStatus;
  acceptedStepId: string | null;
  rejectionCode: string | null;
  rejectionSummary: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface ChairCapabilities {
  runId: string;
  stepSeq: number;
  phase: ProceduralPhase;
  controlRevision: number;
  activeSessionId: string | null;
  actions: Array<{
    action: ProcedureChairCommandAction;
    enabled: boolean;
    reason?: string;
    eligibleDelegateIds?: string[];
    eligibleDocumentIds?: string[];
    constraints?: Record<string, unknown>;
  }>;
}

export type DelegateControllerType = 'agent' | 'human' | 'assisted';
export type ParticipationWindowKind = 'motion_intent' | 'procedural_vote' | 'floor_request' | 'recognized_speech' | 'substream_room_turn' | 'document_action' | 'presentation_question' | 'presentation_answer';
export type ParticipationWindowSettlementPolicy = 'all_required' | 'deadline' | 'chair_closes';
export type ParticipationWindowStatus = 'open' | 'ready_to_settle' | 'settling' | 'settled' | 'cancelled' | 'expired';
export type DelegateActionSubmissionStatus = 'received' | 'validated' | 'rejected' | 'consumed';
export type DelegateChannelKind = 'direct_note' | 'group_note' | 'deliberation_room';

export interface DelegateControlAssignment {
  id: string;
  runId: string;
  delegateId: string;
  controllerType: DelegateControllerType;
  principalId: string | null;
  agentProfileId: string | null;
  activeFromStepSeq: number;
  activeThroughStepSeq: number | null;
  status: 'scheduled' | 'active' | 'ended';
}

export interface ParticipationWindow {
  id: string;
  runId: string;
  kind: ParticipationWindowKind;
  phase: ProceduralPhase;
  sessionId: string | null;
  settlementPolicy: ParticipationWindowSettlementPolicy;
  status: ParticipationWindowStatus;
}

export interface DelegateActionSubmission {
  id: string;
  runId: string;
  opportunityId: string;
  delegateId: string;
  actionType: string;
  payloadJson: string;
  payloadHash: string;
  expectedStepSeq: number;
  expectedPhase: ProceduralPhase;
  expectedSessionId: string | null;
  expectedOpportunityRevision: number;
  principalId: string;
  commandId: string;
  status: DelegateActionSubmissionStatus;
}

export const ChairCommandRequestSchema = Type.Object({
  command: Type.Union([
    Type.Object({ action: Type.Literal('open_unmoderated_caucus'), purpose: Type.String({ minLength: 1, maxLength: 240 }), totalDurationSeconds: Type.Integer({ minimum: 60, maximum: 3600 }) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('open_consultation_of_whole'), topic: Type.String({ minLength: 1, maxLength: 240 }), totalDurationSeconds: Type.Integer({ minimum: 60, maximum: 3600 }), turnDurationSeconds: Type.Integer({ minimum: 15, maximum: 600 }) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('open_draft_resolution_presentation'), draftResolutionId: Type.String({ minLength: 1, maxLength: 240 }) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('recognize_cotw_speaker'), delegateId: Type.String({ minLength: 1, maxLength: 240 }) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('close_active_session'), reason: Type.String({ minLength: 1, maxLength: 500 }) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('approve_draft_resolution'), documentId: Type.String({ minLength: 1, maxLength: 240 }), expectedRevision: Type.Integer({ minimum: 0 }), assignedSymbol: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('reject_draft_resolution'), documentId: Type.String({ minLength: 1, maxLength: 240 }), expectedRevision: Type.Integer({ minimum: 0 }), rejectionCode: Type.String({ minLength: 1, maxLength: 64 }), summary: Type.String({ minLength: 1, maxLength: 1000 }), revisable: Type.Boolean() }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('adjourn_committee'), reason: Type.String({ minLength: 1, maxLength: 500 }) }, { additionalProperties: false }),
  ]),
  expectedStepSeq: Type.Integer({ minimum: 0 }),
  expectedPhase: ProceduralPhase,
  expectedControlRevision: Type.Integer({ minimum: 0 }),
  expectedActiveSessionId: Type.Union([Type.String({ minLength: 1, maxLength: 240 }), Type.Null()]),
}, { additionalProperties: false });
export const TOOL_NAMES = ['search_sources', 'read_source', 'read_research_bank', 'write_research_bank', 'end_preparation', 'read_conference_notes', 'write_conference_notes', 'read_transcript', 'inspect_current_state', 'raise_motion', 'request_floor', 'give_speech', 'raise_point', 'answer_point', 'cast_vote', 'end_turn', 'submit_room_turn', 'request_cotw_floor', 'give_cotw_speech', 'present_draft_resolution', 'ask_draft_resolution_question', 'answer_draft_resolution_question'] as const;
export type ToolName = typeof TOOL_NAMES[number];
export const RunIdParamsSchema = Type.Object({ runId: OpaqueId() }, { additionalProperties: false });
export const MotionIdParamsSchema = Type.Object({ runId: OpaqueId(), motionId: OpaqueId() }, { additionalProperties: false });
export const DelegateParamsSchema = Type.Object({ runId: OpaqueId(), delegateId: OpaqueId() }, { additionalProperties: false });
export const DocumentIdParamsSchema = Type.Object({ runId: OpaqueId(), documentId: OpaqueId() }, { additionalProperties: false });
export const SessionIdParamsSchema = Type.Object({ runId: OpaqueId(), sessionId: OpaqueId() }, { additionalProperties: false });
export const DocumentRevisionParamsSchema = Type.Object({ runId: OpaqueId(), documentId: OpaqueId(), revision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false });
export const ExportParamsSchema = Type.Object({ runId: OpaqueId(), '*': Type.String({ minLength: 1, maxLength: 1024 }) }, { additionalProperties: false });
export const StateQuerySchema = Type.Object({ stepSeq: Type.Optional(Type.String({ pattern: '^[1-9][0-9]*$' })) }, { additionalProperties: false });
export const ProviderParamsSchema = Type.Object({ providerId: OpaqueId() }, { additionalProperties: false });
export const RunConfigSchema = Type.Object({
  scenarioId: Type.String({ minLength: 1, maxLength: 128 }), seed: Type.String({ minLength: 1, maxLength: 128 }), mode: Type.Union([Type.Literal('mock'), Type.Literal('provider')]), mockProfile: Type.Union([Type.Literal('happy_path'), Type.Literal('no_action'), Type.Literal('fault_injection')]), rosterSize: Type.Integer({ minimum: 1 }),
  provider: Type.Object({ endpoint: Type.String(), model: Type.String(), reasoningEffort: Type.String(), timeoutSeconds: Type.Integer(), opportunityTimeoutSeconds: Type.Integer(), concurrency: Type.Integer() }),
  limits: Type.Object({ preparationContinuations: Type.Integer(), sourceReads: Type.Integer(), bankCodePoints: Type.Integer(), notebookCodePoints: Type.Integer(), conferenceContinuations: Type.Integer(), speechRate: Type.Integer() })
}, { additionalProperties: false });
export const RuntimeSettingsSchema = Type.Object({
  provider: Type.Object({
    id: Type.Literal('opencode-go-v1'),
    apiKeyConfigured: Type.Boolean(),
    endpoint: Type.String({ minLength: 1, maxLength: 2048 }),
    model: Type.String({ minLength: 1, maxLength: 256 }),
    reasoningEffort: Type.String({ minLength: 1, maxLength: 64 }),
    timeoutSeconds: Type.Integer({ minimum: 1, maximum: 600 }),
    opportunityTimeoutSeconds: Type.Integer({ minimum: 1, maximum: 3600 }),
    concurrency: Type.Integer({ minimum: 1, maximum: 50 })
  }, { additionalProperties: false }),
  runtime: Type.Object({
    host: Type.String({ minLength: 1 }),
    port: Type.Integer({ minimum: 1, maximum: 65535 })
  }, { additionalProperties: false })
}, { additionalProperties: false });
export const RunViewSchema = Type.Object({ id: OpaqueId(), status: RunStatus, phase: ProceduralPhase, stepSeq: Type.Integer({ minimum: 0 }), seed: Type.String({ minLength: 1, maxLength: 128 }), mode: Type.Union([Type.Literal('mock'), Type.Literal('provider')]), config: RunConfigSchema, createdAt: Type.String(), updatedAt: Type.String() }, { additionalProperties: false });
export const ToolCallViewSchema = Type.Object({ id: OpaqueId(), invocationId: OpaqueId(), providerCallId: OpaqueId(), name: Type.String({ minLength: 1 }), argumentsJson: Type.String(), resultJson: Type.String(), status: Type.String({ minLength: 1 }), createdAt: Type.String() }, { additionalProperties: false });
export const ErrorResponseSchema = Type.Object({ error: Type.Object({ code: Type.String({ minLength: 1 }), message: Type.String({ minLength: 1 }), request_id: Type.String({ minLength: 1 }), details: Type.Object({}, { additionalProperties: true }) }, { additionalProperties: false }) }, { additionalProperties: false });
// ---------------------------------------------------------------------------
// § Phase 3: document operations — snake_case transport schema. The domain
// model (packages/domain/src/document-operations.ts) is the camelCase twin.
// ---------------------------------------------------------------------------
const ClauseText = () => Type.String({ minLength: 1, maxLength: 4000 });
const ClauseId = () => OpaqueId();
const SetTitleOperationSchema = Type.Object({
  type: Type.Literal('set_title'),
  expected_document_revision: Type.Integer({ minimum: 0 }),
  title: Type.String({ minLength: 1, maxLength: 400 }),
}, { additionalProperties: false });
const AddClauseOperationSchema = Type.Object({
  type: Type.Literal('add_clause'),
  clause_id: ClauseId(),
  section: Type.Union([Type.Literal('preambulatory'), Type.Literal('operative')]),
  after_clause_id: Type.Union([ClauseId(), Type.Null()]),
  text: ClauseText(),
}, { additionalProperties: false });
const EditClauseOperationSchema = Type.Object({
  type: Type.Literal('edit_clause'),
  clause_id: ClauseId(),
  expected_clause_revision: Type.Integer({ minimum: 0 }),
  text: ClauseText(),
}, { additionalProperties: false });
const DeleteClauseOperationSchema = Type.Object({
  type: Type.Literal('delete_clause'),
  clause_id: ClauseId(),
  expected_clause_revision: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
const MoveClauseOperationSchema = Type.Object({
  type: Type.Literal('move_clause'),
  clause_id: ClauseId(),
  after_clause_id: Type.Union([ClauseId(), Type.Null()]),
}, { additionalProperties: false });
const AddSubclauseOperationSchema = Type.Object({
  type: Type.Literal('add_subclause'),
  clause_id: ClauseId(),
  subclause_id: ClauseId(),
  after_subclause_id: Type.Union([ClauseId(), Type.Null()]),
  text: ClauseText(),
}, { additionalProperties: false });
const EditSubclauseOperationSchema = Type.Object({
  type: Type.Literal('edit_subclause'),
  clause_id: ClauseId(),
  subclause_id: ClauseId(),
  expected_subclause_revision: Type.Integer({ minimum: 0 }),
  text: ClauseText(),
}, { additionalProperties: false });
const DeleteSubclauseOperationSchema = Type.Object({
  type: Type.Literal('delete_subclause'),
  clause_id: ClauseId(),
  subclause_id: ClauseId(),
  expected_subclause_revision: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
const CommentOperationSchema = Type.Object({
  type: Type.Literal('comment'),
  target_id: ClauseId(),
  text: Type.String({ minLength: 1, maxLength: 1000 }),
}, { additionalProperties: false });
/** Union of complete objects — an intersection with additionalProperties:
 * false on the first member rejects every variant (verified in Phase 2). */
export const DocumentOperationSchema = Type.Union([
  SetTitleOperationSchema,
  AddClauseOperationSchema,
  EditClauseOperationSchema,
  DeleteClauseOperationSchema,
  MoveClauseOperationSchema,
  AddSubclauseOperationSchema,
  EditSubclauseOperationSchema,
  DeleteSubclauseOperationSchema,
  CommentOperationSchema,
]);
export const DocumentOperationBatchSchema = Type.Object({
  opportunity_id: OpaqueId(),
  document_id: OpaqueId(),
  expected_document_revision: Type.Integer({ minimum: 0 }),
  operations: Type.Array(DocumentOperationSchema, { minItems: 1, maxItems: 5 }),
  rationale: Type.String({ minLength: 1, maxLength: 1000 }),
}, { additionalProperties: false });

export const ToolSchemas = {
  search_sources: Type.Object({ query: Type.String({ minLength: 1, maxLength: 500 }), max_results: Type.Integer({ minimum: 1, maximum: 8 }) }, { additionalProperties: false }),
  read_source: Type.Object({ source_id: OpaqueId(), chunk_index: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  read_research_bank: Type.Object({ revision: Type.Literal('latest') }, { additionalProperties: false }),
  write_research_bank: Type.Object({ content: Type.String({ minLength: 0, maxLength: 16000 }), expected_revision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  end_preparation: Type.Object({ outcome: Type.Literal('complete') }, { additionalProperties: false }),
  read_conference_notes: Type.Object({ revision: Type.Literal('latest') }, { additionalProperties: false }),
  write_conference_notes: Type.Object({ content: Type.String({ minLength: 0, maxLength: 8000 }), expected_revision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  read_transcript: Type.Object({ anchor_event_id: OpaqueId(), max_events: Type.Integer({ minimum: 1, maximum: 50 }) }, { additionalProperties: false }),
  inspect_current_state: Type.Object({ scope: Type.Literal('current') }, { additionalProperties: false }),
  // Union of complete objects (not an intersection): an intersection whose
  // first member is additionalProperties:false rejects the variant fields.
  raise_motion: Type.Union([
    Type.Object({ opportunity_id: OpaqueId(), motion_type: Type.Literal('moderated_caucus'), topic: Type.String({ minLength: 1, maxLength: 240 }), total_duration_seconds: Type.Integer({ minimum: 60, maximum: 1200 }), speaker_time_seconds: Type.Integer({ minimum: 15, maximum: 180 }) }, { additionalProperties: false }),
    Type.Object({ opportunity_id: OpaqueId(), motion_type: Type.Literal('unmoderated_caucus'), purpose: Type.String({ minLength: 1, maxLength: 240 }), total_duration_seconds: Type.Integer({ minimum: 60, maximum: 1800 }) }, { additionalProperties: false }),
    Type.Object({ opportunity_id: OpaqueId(), motion_type: Type.Literal('consultation_of_whole'), topic: Type.String({ minLength: 1, maxLength: 240 }), total_duration_seconds: Type.Integer({ minimum: 60, maximum: 1800 }), turn_duration_seconds: Type.Integer({ minimum: 15, maximum: 180 }) }, { additionalProperties: false }),
    Type.Object({ opportunity_id: OpaqueId(), motion_type: Type.Literal('present_draft_resolution'), draft_resolution_id: OpaqueId() }, { additionalProperties: false }),
  ]),
  request_floor: Type.Object({ opportunity_id: OpaqueId() }, { additionalProperties: false }),
  give_speech: Type.Object({ opportunity_id: OpaqueId(), text: Type.String({ minLength: 1, maxLength: 12000 }) }, { additionalProperties: false }),
  raise_point: Type.Object({ opportunity_id: OpaqueId(), point_type: Type.Union([Type.Literal('order'), Type.Literal('personal_privilege'), Type.Literal('parliamentary_inquiry'), Type.Literal('information')]), target: Type.String({ minLength: 1, maxLength: 128 }), content: Type.String({ minLength: 1, maxLength: 1000 }) }, { additionalProperties: false }),
  answer_point: Type.Object({ opportunity_id: OpaqueId(), point_event_id: OpaqueId(), text: Type.String({ minLength: 1, maxLength: 4000 }) }, { additionalProperties: false }),
  cast_vote: Type.Object({ opportunity_id: OpaqueId(), ballot_id: OpaqueId(), choice: Type.Union([Type.Literal('yes'), Type.Literal('no'), Type.Literal('abstain')]) }, { additionalProperties: false }),
  end_turn: Type.Object({ opportunity_id: OpaqueId(), outcome: Type.Union([Type.Literal('observation_complete'), Type.Literal('no_action')]) }, { additionalProperties: false }),
  // §Phase-5: consultation of the whole — floor request and speech tools.
  request_cotw_floor: Type.Object({ opportunity_id: OpaqueId() }, { additionalProperties: false }),
  give_cotw_speech: Type.Object({
    opportunity_id: OpaqueId(),
    text: Type.String({ minLength: 1, maxLength: 12000 }),
    references: Type.Array(Type.Object({ event_id: OpaqueId() }, { additionalProperties: false }), { maxItems: 12 }),
  }, { additionalProperties: false }),
  // §Phase-6: draft-resolution presentation tools.
  present_draft_resolution: Type.Object({
    opportunity_id: OpaqueId(),
    draft_resolution_id: OpaqueId(),
    revision: Type.Integer({ minimum: 0 }),
    text: Type.String({ minLength: 1, maxLength: 16000 }),
    highlighted_clause_ids: Type.Array(OpaqueId(), { maxItems: 24 }),
  }, { additionalProperties: false }),
  ask_draft_resolution_question: Type.Object({
    opportunity_id: OpaqueId(),
    draft_resolution_id: OpaqueId(),
    clause_id: Type.Optional(OpaqueId()),
    text: Type.String({ minLength: 1, maxLength: 2000 }),
  }, { additionalProperties: false }),
  answer_draft_resolution_question: Type.Object({
    opportunity_id: OpaqueId(),
    draft_resolution_id: OpaqueId(),
    question_id: OpaqueId(),
    text: Type.String({ minLength: 1, maxLength: 8000 }),
    cited_clause_ids: Type.Array(OpaqueId(), { maxItems: 24 }),
  }, { additionalProperties: false }),
  // §Phase-4: one submission ends the room turn. The message/document batch
  // are optional; room_actions carry administration; terminal_action decides
  // how the turn concludes.
  submit_room_turn: Type.Object({
    // Room-turn ids embed the run id, room id, AND delegate id — well past
    // the 128-char OpaqueId bound — so the fields get their own bound.
    opportunity_id: Type.String({ minLength: 1, maxLength: 240 }),
    room_id: Type.String({ minLength: 1, maxLength: 240 }),
    message: Type.Optional(Type.Object({
      text: Type.String({ minLength: 1, maxLength: 4000 }),
      based_on_room_seq: Type.Optional(Type.Integer({ minimum: 0 })),
      reply_to_message_id: Type.Optional(OpaqueId()),
      addressed_delegate_ids: Type.Optional(Type.Array(OpaqueId(), { maxItems: 8 })),
      referenced_document_ids: Type.Optional(Type.Array(OpaqueId(), { maxItems: 4 })),
      referenced_clause_ids: Type.Optional(Type.Array(OpaqueId(), { maxItems: 12 })),
      response_requested: Type.Optional(Type.Boolean()),
    }, { additionalProperties: false })),
    document_operation_batch: Type.Optional(Type.Object({
      document_id: OpaqueId(),
      expected_document_revision: Type.Integer({ minimum: 0 }),
      operations: Type.Array(DocumentOperationSchema, { minItems: 1, maxItems: 5 }),
      rationale: Type.String({ minLength: 1, maxLength: 1000 }),
    }, { additionalProperties: false })),
    room_actions: Type.Array(Type.Object({
      action: Type.Union([
        Type.Literal('create_room'), Type.Literal('invite_delegate'), Type.Literal('request_to_join'),
        Type.Literal('respond_to_join_request'), Type.Literal('enter_room'), Type.Literal('leave_room'),
        Type.Literal('close_room'), Type.Literal('propose_document_operations'),
      ]),
      kind: Type.Optional(Type.Union([Type.Literal('negotiation'), Type.Literal('bilateral'), Type.Literal('bloc'), Type.Literal('document_workspace'), Type.Literal('sponsor_consultation')])),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 240 })),
      purpose: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
      access: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('request_to_join'), Type.Literal('invite_only')])),
      persistence: Type.Optional(Type.Union([Type.Literal('ephemeral'), Type.Literal('persistent')])),
      members: Type.Optional(Type.Array(OpaqueId(), { maxItems: 11 })),
      delegate_id: Type.Optional(OpaqueId()),
      accept: Type.Optional(Type.Boolean()),
      room_id: Type.Optional(OpaqueId()),
      document_id: Type.Optional(OpaqueId()),
      expected_document_revision: Type.Optional(Type.Integer({ minimum: 0 })),
      operations: Type.Optional(Type.Array(DocumentOperationSchema, { minItems: 1, maxItems: 5 })),
      rationale: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
    }, { additionalProperties: false }), { maxItems: 4 }),
    terminal_action: Type.Union([
      Type.Literal('post_room_message'),
      Type.Literal('propose_document_operations'),
      Type.Literal('administer_room'),
      Type.Literal('request_room_switch'),
      Type.Literal('yield_room_turn'),
      Type.Literal('leave_room'),
    ]),
  }, { additionalProperties: false })
} as const;
// §Phase-4/§C: v2 substream API — room ids embed run+room+delegate and can
// exceed the 128-char OpaqueId bound, so roomId is a plain string ≤ 240.
export const SubstreamRoomParamsSchema = Type.Object({ runId: OpaqueId(), roomId: Type.String({ minLength: 1, maxLength: 240 }) }, { additionalProperties: false });
export const SubstreamMessagesQuerySchema = Type.Object({
  after: Type.Optional(Type.String({ pattern: '^[0-9]+$' })),
  limit: Type.Optional(Type.String({ pattern: '^[0-9]+$' })),
}, { additionalProperties: false });
// Human room actions — union of complete objects (each carrying the shared
// expected_parent_session_id/expected_cycle guard fields).
export const SubstreamActionBodySchema = Type.Object({
  expected_parent_session_id: Type.String({ minLength: 1, maxLength: 240 }),
  expected_cycle: Type.Integer({ minimum: 1 }),
  action: Type.Union([
    Type.Object({ action: Type.Literal('request_to_join') }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('respond_to_invite'), invite_id: Type.String({ minLength: 1, maxLength: 240 }), accept: Type.Boolean() }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('enter_room') }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('leave_room') }, { additionalProperties: false }),
  ]),
}, { additionalProperties: false });
export const SubstreamSubmissionBodySchema = Type.Object({
  expected_parent_session_id: Type.String({ minLength: 1, maxLength: 240 }),
  expected_cycle: Type.Integer({ minimum: 1 }),
  expected_room_seq: Type.Integer({ minimum: 0 }),
  submission: ToolSchemas.submit_room_turn,
}, { additionalProperties: false });
export type RoomTurnSubmissionToolArgs = Static<typeof ToolSchemas.submit_room_turn>;
export type ToolCallInput = { id: string; name: ToolName; arguments: Record<string, unknown> };

export type ToolResult = { ok: true; data: Record<string, unknown> } | { ok: false; error: { code: 'invalid_arguments'|'tool_unavailable'|'opportunity_mismatch'|'procedure_invalid'|'revision_conflict'|'content_too_large'|'budget_exhausted'|'duplicate_tool_call'|'duplicate_mutation'|'speech_too_long'|'anchor_not_visible'|'mandatory_action_required'|'provider_failure'; message: string; retryable: boolean } };

// Revision domain contracts (revision directive §8): re-exported from domain.
export type {
  ActivityEventPayload,
  ActivityEventType,
  ArtifactEventPayload,
  ArtifactEventType,
  ControlEventPayload,
  ControlEventType,
  NewRuntimeEvent,
  ProceedingEventPayload,
  ProceedingEventType,
  ProviderEventPayload,
  ProviderEventType,
  RuntimeEvent,
  RuntimeEventAuthority,
  RuntimeEventBase,
  RuntimeEventChannel,
  RuntimeEventFamily,
  RuntimeEventPayload,
  RuntimeEventVisibility,
  StepAttemptEventPayload,
  StepAttemptEventType,
  TechnicalEventPayload,
  TechnicalEventType,
  ToolEventPayload,
  ToolEventType,
  TraceNodeEventPayload,
  TraceNodeEventType,
} from '../../domain/src/runtime-event.js';
export type {
  ListenerClusterMetadata,
  StreamMoment,
  StreamMomentHierarchyLevel,
  StreamMomentKind,
  StreamMomentStatus,
  StepBoundaryMetadata,
} from '../../domain/src/stream-moment.js';
export type {
  ActivityOutcomeType,
  ActivityStatus,
  ActivityType,
  ActivityView,
  ListenerClusterKey,
  TraceNodeStatus,
  TraceNodeType,
  TraceNodeView,
} from '../../domain/src/activity.js';
export type {
  CommitPolicy,
  PlannedActivity,
  ResolutionPlan,
} from '../../domain/src/resolution-plan.js';
export type {
  ActivityOutcome,
  CommitEffects,
  PendingMemoryWrite,
  ProposedStepCommit,
  ProposedTraceEvent,
  ResolutionResult,
  StructuredFailure,
} from '../../domain/src/resolution-outcome.js';
export type {
  ControlAction,
  ExtendedRunStatus,
  RunControlView,
  RunDesiredState,
  RunExecutionMode,
} from '../../domain/src/run-control.js';
export type {
  ActiveSession,
  ActiveSessionBase,
  ModeratedCaucusSession,
  SessionKind,
  SessionOrigin,
  SessionStatus,
} from '../../domain/src/session.js';
export type {
  CommitteeDocumentStatus,
  CommitteeDocumentView,
  CommitteeDocumentRevisionView,
  DocumentEditMode,
  DocumentLockPolicy,
  DocumentRole,
  DocumentVisibilityScope,
  DocumentWorkflowKind,
  EditModeInput,
  ResolutionClause,
  ResolutionDocumentContent,
  ResolutionSubclause,
} from '../../domain/src/documents.js';
export type {
  AppliedOperation,
  ApplyOperationsResult,
  DocumentConflict,
  DocumentConflictPolicy,
  DocumentConflictResolution,
  DocumentConflictStatus,
  DocumentOperation,
  DocumentOperationBatch,
  DocumentPolicy,
  OperationHashInput,
  OperationValidation,
  RejectedDocumentOperation,
} from '../../domain/src/document-operations.js';
export type {
  PendingDocumentConflictChange,
  PendingDocumentCreate,
  PendingDocumentLockChange,
  PendingDocumentOperationResult,
  PendingDocumentRevision,
  PendingDocumentRoleChange,
  PendingDocumentStatusChange,
} from '../../domain/src/resolution-outcome.js';
