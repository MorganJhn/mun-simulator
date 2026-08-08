export type ProviderConfig = {
  endpoint: string;
  model: string;
  reasoningEffort: string;
  timeoutSeconds: number;
  opportunityTimeoutSeconds: number;
  concurrency: number;
};

export type Limits = {
  preparationContinuations: number;
  sourceReads: number;
  bankCodePoints: number;
  notebookCodePoints: number;
  conferenceContinuations: number;
  speechRate: number;
};

// §corrective S13 (§15.6): the web consumes the WIRE run config — imported
// from contracts so the client type can never silently drift from the API.
// (ProviderConfig/Limits below remain local: they are the SETTINGS form's
// draft shape, not the run-wire shape.)
export type { RunConfigResponse as RunConfig, RunViewResponse as Run } from '../../../packages/contracts/src/index.js';

/** §3.4/§3.5: persistent control state — the UI derives lifecycle from
 * these fields (activeAttemptId, desiredState, stopRequested,
 * pauseAfterStep), never from local pending state alone. */
export type RunControlView = {
  runId: string;
  desiredState: 'paused' | 'running';
  executionMode: 'manual' | 'continuous' | 'boundary';
  remainingStepBudget: number | null;
  pauseAfterStep: boolean;
  stopRequested: boolean;
  controlRevision: number;
  workerOwner: string | null;
  workerEpoch: number;
  leaseExpiresAt: string | null;
  heartbeatAt: string | null;
  activeAttemptId: string | null;
  /** Server-supplied reason the run is blocked (§18.6): the corrected
   * backend returns `'awaiting_delegate_input' | null`; the UI only labels
   * what the server sends. */
  blockingReason?: string | null;
  /** §audit CTRL-02 (§12): full blocking state from the server. */
  blockingState?: { kind: 'none' } | { kind: 'awaiting_delegate_input'; attemptId: string | null; windowId: string; delegateIds: string[]; actionKind: string };
  updatedAt: string;
};

export type ControlAction = 'play_next' | 'start_auto' | 'pause_after_step' | 'stop_now' | 'resume';


/** §Phase-2: generic motion view served by the v2 motions API. */
export type MotionInput =
  | { motionType: 'moderated_caucus'; topic: string; totalDurationSeconds: number; speakerTimeSeconds: number }
  | { motionType: 'unmoderated_caucus'; purpose: string; totalDurationSeconds: number }
  | { motionType: 'consultation_of_whole'; topic: string; totalDurationSeconds: number; turnDurationSeconds: number }
  | { motionType: 'present_draft_resolution'; draftResolutionId: string };

export type MotionView = {
  id: string;
  runId: string;
  proposerDelegateId: string;
  motionType: MotionInput['motionType'];
  payload: MotionInput;
  payloadHash: string;
  validity: 'valid' | 'invalid' | 'withdrawn';
  rulingCode: string | null;
  rulingSummary: string | null;
  createdStepSeq: number;
  createdAt: string;
};

export type TraceEvent = {
  id: string;
  stepId: string;
  type: string;
  content: string;
  visibility: 'public' | 'delegate_private' | 'system' | 'debug';
  actorId: string | null;
  payload: Record<string, unknown>;
  eventSeq: number;
  publicSeq: number | null;
  createdAt: string;
};

export type ScenarioSummary = {
  id: string;
  name: string;
  committee: string;
  agenda: string;
  delegates: number;
};

export type ContextReading = {
  id: string;
  delegateId: string;
  invocationId: string;
  estimatedTokens: number;
  level: string;
  estimated: number | boolean;
  createdAt: string;
};

export type Delegate = {
  id: string;
  country: string;
  rosterPosition: number;
  speakingCount: number;
};

export type Invocation = {
  id: string;
  delegate_id: string;
  reason: string;
  status: string;
  stage: string;
  payload_json?: string;
  step_seq?: number;
  step_attempt_id?: string | null;
  activity_id?: string | null;
  created_at: string;
};

export type ProviderMessage = {
  id: string;
  invocation_id: string | null;
  role: string;
  normalized_content: string;
  raw_request_json: string | null;
  raw_response_json: string | null;
  created_at: string;
};

export type ToolCallRecord = {
  id: string;
  invocationId: string;
  providerCallId: string;
  name: string;
  argumentsJson: string;
  resultJson: string;
  status: string;
  createdAt: string;
};

export type ParsedUsage = {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
};

export type ParsedMessage = {
  role: 'assistant' | 'tool';
  messageOrder: number;
  createdAt: string;
  content: string;
  toolCallIds: string[];
  reasoning: string | null;
  finishReason: string | null;
  providerRequestId: string | null;
  model: string | null;
  usage: ParsedUsage;
  adapter: string | null;
};

export type ParsedToolCall = {
  providerCallId: string;
  name: string;
  arguments: unknown;
  result: unknown;
  status: string;
  createdAt: string;
};

export type InvocationTrace = {
  invocationId: string;
  delegateId: string;
  reason: string;
  status: string;
  stage: string;
  stepSeq: number | null;
  phase: 'preparation' | 'conference' | null;
  opportunityId: string | null;
  continuation: number | null;
  promptTemplateVersion: string | null;
  allowedToolNames: string[] | null;
  createdAt: string;
  messages: ParsedMessage[];
  toolCalls: ParsedToolCall[];
  context: { estimatedTokens: number; level: string } | null;
  summary: {
    messageCount: number;
    toolCallCount: number;
    distinctTools: string[];
    reasoningChunks: number;
    validated: boolean;
    failed: boolean;
  };
};

export type Memory = {
  revision: number;
  content: string;
  codePoints: number;
  hash: string;
};

export type DelegateDebug = {
  delegate: Delegate;
  research: Memory;
  notebook: Memory;
};

export type RuntimeSettings = {
  provider: ProviderConfig & { id: 'opencode-go-v1'; apiKeyConfigured: boolean };
  runtime: { host: string; port: number };
};

export type DraftSettings = { provider: ProviderConfig; limits: Limits };

export type ResolutionStep = {
  id: string;
  stepSeq: number;
  type: string;
  status: string;
  summary: string;
  createdAt: string;
  completedAt: string;
};

export type IntegrityReport = { ok: boolean; checks: Record<string, boolean> };

// ---------------------------------------------------------------------------
// v2 stream and trace API (backend revision §20)
// ---------------------------------------------------------------------------

export type StreamMomentKind =
  | 'activity'
  | 'listener_cluster'
  | 'proceeding'
  | 'step_boundary'
  | 'control_notice'
  | 'technical_notice'
  | 'document_presentation'
  | 'question_exchange';
export type StreamMomentHierarchy = 'primary' | 'secondary' | 'ambient' | 'technical';
export type StreamMomentStatus = 'scheduled' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';

/** One materialized stream moment; stable id + revision (§11.2). */
export type StreamMoment = {
  id: string;
  runId: string;
  firstStreamSeq: number;
  lastStreamSeq: number;
  revision: number;
  projectionVersion: number;
  kind: StreamMomentKind;
  hierarchyLevel: StreamMomentHierarchy;
  visibility: string;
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
};

/** GET /api/v2/runs/:runId/stream (§20.1, §corrective F2): full-state
 * snapshot, paginated by STABLE KEYSET CURSORS. `before`/`after` are opaque
 * moment cursors — never numeric offsets — so a growing live tail cannot
 * shift already-loaded pages. `total` is display metadata only. */
export type StreamSnapshot = {
  runId: string;
  total: number;
  latestStreamSeq: number;
  moments: StreamMoment[];
  /** Opaque cursor of the oldest moment on this page, when older history
   * exists — pass it as `before` to fetch the previous page. */
  olderCursor: string | null;
  /** Opaque cursor of the newest moment on this page, when newer history
   * exists — pass it as `after` to fetch the next page. */
  newerCursor: string | null;
  /** Convenience for `olderCursor !== null`. */
  hasEarlier: boolean;
};

/** §corrective F1: GET /api/v2/runs/:runId/stream-updates — the canonical
 * LiveUpdateEnvelope feed: ONE runtime sequence → ONE update (moment delta,
 * substream delta, signals). The SSE /live edge derives the same shape. */
export type LiveSignal =
  | 'activity.updated'
  | 'trace.updated'
  | 'step.committed'
  | 'run.control_updated'
  | 'run.status_changed'
  | 'participation.updated'
  | 'document.updated'
  | 'chair.capabilities_changed'
  | 'motion.updated'
  | 'session.updated';

export type LiveUpdateEnvelope = {
  runId: string;
  streamSeq: number;
  occurredAt: string;
  runtimeEvent: unknown;
  momentDelta?: {
    kind: 'added' | 'updated';
    moment: StreamMoment;
  };
  substreamMomentDelta?: {
    kind: 'added' | 'updated';
    moment: StreamMoment;
  };
  signals: LiveSignal[];
};

export type StreamUpdatePage = {
  runId: string;
  after: number;
  latestStreamSeq: number;
  updates: LiveUpdateEnvelope[];
  nextAfter: number;
  hasMore: boolean;
};

/** GET /api/v2/runs/:runId/activities/:activityId (§20.3, §19.1/§19.2):
 * exact camelCase models — the API boundary never sends raw snake_case rows. */
export type ActivityDetail = {
  activity: ActivityRecord;
  attempt?: AttemptRecord;
  committedStep?: StepRecord;
  invocations: InvocationRecord[];
  context: ContextRecord[];
  artifactEffects: unknown[];
  failure: { message: string } | null;
};

export type ActivityRecord = {
  id: string;
  runId: string;
  stepAttemptId: string | null;
  committedStepId: string | null;
  parentActivityId: string | null;
  retryOfActivityId: string | null;
  opportunityId: string | null;
  actorId: string | null;
  activityType: string;
  triggerType: string;
  triggerRef: string | null;
  status: string;
  outcomeType: string | null;
  outcomeRef: string | null;
  summary: string | null;
  startedStreamSeq: number;
  endedStreamSeq: number | null;
  startedAt: string;
  completedAt: string | null;
};

export type AttemptRecord = {
  id: string;
  runId: string;
  retryOfAttemptId: string | null;
  intendedStepSeq: number;
  phaseBefore: string;
  resolutionType: string;
  status: string;
  workerOwner: string;
  workerEpoch: number;
  firstStreamSeq: number;
  lastStreamSeq: number | null;
  startedAt: string;
  finishedAt: string | null;
  stateBeforeHash: string | null;
  retryOrdinal: number;
};

export type StepRecord = {
  id: string;
  runId: string;
  stepSeq: number;
  type: string;
  status: string;
  summary: string;
  phaseBefore: string | null;
  phaseAfter: string | null;
  stateBeforeHash: string | null;
  stateAfterHash: string | null;
  effectsJson: string | null;
  attemptId: string | null;
  firstStreamSeq: number | null;
  lastStreamSeq: number | null;
  createdAt: string;
  completedAt: string;
};

export type InvocationRecord = {
  id: string;
  reason: string;
  status: string;
  stepSeq: number | null;
  payloadJson: string | null;
  createdAt: string;
};

export type ContextRecord = {
  invocationId: string;
  estimatedTokens: number;
  level: string;
};

export type RuntimeEventView = {
  streamSeq: number;
  eventType: string;
  authority: string;
  visibility: string;
  channel: string;
  summary: string | null;
  payloadJson: string | null;
};

/** §19.3: parsed random-draw record — the frontend never parses result_json. */
export type RandomDrawRecord = {
  id: string;
  purpose: string;
  algorithm: string;
  seed: string;
  candidates: string[];
  result: string;
};

/** One persisted trace node (§20.4). */
export type TraceNodeRecord = {
  id: string;
  runId: string;
  activityId: string;
  parentNodeId: string | null;
  ordinal: number;
  revision: number;
  nodeType: string;
  status: string;
  label: string;
  summary: string | null;
  inputRef: unknown;
  outputRef: unknown;
  metadata: Record<string, unknown>;
  startedAt: string | null;
  completedAt: string | null;
};

/** GET /api/v2/runs/:runId/activities/:activityId/trace (§20.4). */
export type ActivityTraceResponse = {
  runId: string;
  activityId: string;
  nodes: TraceNodeRecord[];
  refs: Record<string, Record<string, unknown>>;
};

/** GET /api/v2/runs/:runId/steps/:stepId (§20.5, §19.1/§19.3). */
export type StepDetail = {
  step: StepRecord;
  attempt?: AttemptRecord;
  streamRange: { first: number; last: number };
  activities: ActivityRecord[];
  events: RuntimeEventView[];
  effects: Record<string, unknown>;
  stateBeforeHash: string | null;
  stateAfterHash: string | null;
  randomDraws: RandomDrawRecord[];
};

export type ExportArtifact = {
  id: string;
  path: string;
  contentHash: string;
  createdAt: string;
};

export type SessionOrigin =
  | { type: 'passed_motion'; motionId: string }
  | { type: 'chair_command'; chairCommandId: string }
  | { type: 'scenario_fallback' };

export type ActiveSession = {
  id: string;
  kind: 'moderated_caucus' | 'unmoderated_caucus' | 'consultation_of_whole' | 'draft_resolution_presentation';
  stage: string;
  status: 'opening' | 'active' | 'closing' | 'closed';
  topic: string;
  totalSeconds: number;
  remainingSeconds: number;
  origin: SessionOrigin;
  suspendedPhase: string;
  returnPhase: string;
  openedStepSeq: number;
  speakerSeconds?: number;
  priorSpeakerId?: string | null;
  currentSpeakerId?: string | null;
  [key: string]: unknown;
};

export type ChairActionName =
  | 'open_unmoderated_caucus'
  | 'open_consultation_of_whole'
  | 'open_draft_resolution_presentation'
  | 'recognize_cotw_speaker'
  | 'close_active_session'
  | 'approve_draft_resolution'
  | 'reject_draft_resolution'
  | 'adjourn_committee';

export type ChairCapabilities = {
  runId: string;
  stepSeq: number;
  phase: string;
  controlRevision: number;
  activeSessionId: string | null;
  actions: Array<{
    action: ChairActionName;
    enabled: boolean;
    reason?: string;
    eligibleDelegateIds?: string[];
    eligibleDocumentIds?: string[];
    constraints?: Record<string, unknown>;
  }>;
};

export type ChairCommandView = {
  id: string;
  runId: string;
  commandType: ChairActionName;
  payloadJson: string;
  expectedStepSeq: number;
  expectedPhase: string;
  status: 'accepted' | 'running' | 'completed' | 'rejected' | 'cancelled';
  rejectionCode: string | null;
  rejectionSummary: string | null;
  createdAt: string;
  completedAt: string | null;
};

export type CommitteeDocumentView = {
  id: string;
  runId: string;
  documentType: 'position_paper' | 'working_paper' | 'draft_resolution';
  status: string;
  editMode: string;
  ownerDelegateId: string | null;
  primaryRoomId: string | null;
  currentRevision: number;
  submittedRevision: number | null;
  submittedContentHash: string | null;
  createdByDelegateId: string;
  createdStepSeq: number;
  createdAt: string;
  updatedAt: string;
  visibilityScope: string;
  workflowKind: string;
  rejectionCode: string | null;
  rejectionSummary: string | null;
};

export type CommitteeDocumentRevisionView = {
  id: string;
  documentId: string;
  revision: number;
  contentHash: string;
  content: {
    title: string;
    topic: string;
    preambulatoryClauses: Array<{ id: string; revision: number; text: string }>;
    operativeClauses: Array<{ id: string; revision: number; text: string }>;
  };
  createdAt: string;
};

export type PresentationHistoryEntry = {
  sessionId: string;
  status: string;
  stage: string;
  committed: Array<{ revision: number; highlightedClauseIds: string[]; presentedBy: string | null }>;
  questions: Array<Record<string, unknown>>;
};

export type ProceduralState = {
  prepared?: string[];
  preparationContinuations?: Record<string, number>;
  preparationFinalizations?: Record<string, number>;
  preparationSourceReads?: Record<string, number>;
  motionIds?: string[];
  orderedMotionIds?: string[];
  motionCursor?: number;
  selectedMotionId?: string | null;
  activeSession?: ActiveSession | null;
  sessionCount?: number;
  pendingPoint?: {
    eventId: string;
    delegateId: string;
    target: string;
    pointType: string;
    content: string;
  };
  [key: string]: unknown;
};

// ---------------------------------------------------------------------------
// Corrective implementation spec (instructions(2).md) Part II: temporal model
// ---------------------------------------------------------------------------

/** Run lifecycle state (spec §4). Backend exposes running|paused|completed|
 * failed only; the derived state is computed in committeeWorkspace.selectors. */
export type RunLifecycleState =
  | 'idle'
  | 'starting'
  | 'running'
  | 'pause_queued'
  | 'paused'
  | 'stopping'
  | 'stopped'
  | 'completed'
  | 'failed';

/** View cursor (spec §5, addendum §19.4): the ONE shared historical cursor —
 * every historical consumer (stream position, procedural-state query,
 * activity classification, selected step, delegate inspector, control
 * enablement, transcript cursor) derives from this single value. */
export type ViewCursor =
  | { mode: 'live' }
  | { mode: 'historical'; stepSeq: number; activityId?: string };

/** Split timing (spec §9): execution time vs commit time are never conflated. */
export interface EventTiming {
  startedAt?: string;
  completedAt?: string;
  committedAt?: string;
  durationMs?: number;
}

/** Stream event class (spec §53). */
export type StreamEventClass =
  | 'public_record'
  | 'private_operation'
  | 'tool_summary'
  | 'system_marker'
  | 'step_header';

/** Run snapshot for the play-by-play control panel (spec §51). */
export interface RunSnapshot {
  currentStep: number | null;
  finalStep: number | null;
  currentStepLabel: string;
  nextStep: number | null;
  nextStepLabel: string | null;
  currentSpeakerId: string | null;
  activeDelegateCount: number;
  totalDelegateCount: number;
  lifecycleState: RunLifecycleState;
  playMode: 'manual' | 'auto';
  pauseQueued: boolean;
}

/** Delegate roster row model (spec §52). */
export interface DelegateRosterItem {
  id: string;
  countryName: string;
  flagCode?: string;
  lifecycle: 'active' | 'completed' | 'failed';
  activityLabel?: string;
  activityId?: string;
  activityStartedAt?: string;
  speechCount: number;
  isCurrentSpeaker: boolean;
}

export type InspectorTab = 'overview' | 'state' | 'delegates' | 'context' | 'calls' | 'transcript';
export type EventFilter = 'all' | 'public' | 'procedure' | 'agent' | 'errors';
export type Page = 'runs' | 'workspace' | 'settings' | 'diagnostics';

/** The four workspace destinations (Sol directive §2.2). */
export type WorkspaceDest = 'committee' | 'delegates' | 'transcript' | 'diagnostics';

/** Local children of the Diagnostics destination. */
export type DiagTab = 'state' | 'context' | 'calls' | 'integrity';

/** Activity rail display policy per destination. */
export type ActivityState = 'pinned' | 'hidden';

// ---------------------------------------------------------------------------
// Phase 4 — substreams / deliberation rooms (contract §C, §UI)
// ---------------------------------------------------------------------------

export type SubstreamRoomAccess = 'open' | 'request_to_join' | 'invite_only';
export type SubstreamRoomPersistence = 'ephemeral' | 'persistent';

/** GET /api/v2/runs/:runId/substreams — one lobby card (contract §C). */
export type SubstreamSummary = {
  id: string;
  kind: string;
  title: string;
  purpose: string;
  access: SubstreamRoomAccess;
  persistence: SubstreamRoomPersistence;
  status: string;
  hostDelegateId: string | null;
  memberCount: number;
  maxMembers: number;
  latestRoomSeq: number;
  primaryDocumentId: string | null;
  parentSessionId: string | null;
  createdStepSeq: number;
};

export type SubstreamMember = {
  roomId: string;
  delegateId: string;
  role: string;
  status: string;
  invitedByDelegateId: string | null;
  joinedStepSeq: number | null;
  leftStepSeq: number | null;
};

export type SubstreamMessage = {
  roomSeq: number;
  senderDelegateId: string;
  text: string;
  textHash: string;
  basedOnRoomSeq: number | null;
  replyToMessageId: string | null;
  addressedDelegateIds: string[];
  referencedDocumentIds: string[];
  referencedClauseIds: string[];
  responseRequested: boolean;
  controllerType: string | null;
  createdAt: string;
};

export type SubstreamBudget = {
  roomId: string;
  cycle: number;
  turnBudget: number;
  turnsConsumed: number;
  staleRetriesUsed: number;
};

export type SubstreamDocument = {
  id: string;
  title: string;
  topic: string;
  currentRevision: number;
  primaryRoomId: string | null;
};

export type SubstreamOpportunity = {
  id: string;
  windowId: string;
  delegateId: string;
  actionKind: string;
  status: string;
  cycle: number | null;
  roomId: string | null;
  createdAt: string;
  submissionJson: string | null;
};

export type SubstreamSession = {
  id: string;
  cycle: number;
  stage: string;
  remainingSeconds: number;
  finalCycle: boolean;
};

/** GET /api/v2/runs/:runId/substreams/:roomId (contract §C) — message
 * history travels ONLY on the paged /messages transport (§corrective S10). */
export type SubstreamDetail = {
  room: SubstreamSummary;
  session: SubstreamSession | null;
  members: SubstreamMember[];
  budgets: SubstreamBudget[];
  document: SubstreamDocument | null;
  myOpportunities: SubstreamOpportunity[];
};

export type SubstreamMessagesResponse = { messages: SubstreamMessage[]; oldestRoomSeq: number | null; latestRoomSeq: number; hasOlder: boolean; hasNewer: boolean; nextBefore: number | null; nextAfter: number };
export type SubstreamMembersResponse = { members: SubstreamMember[] };
export type SubstreamActionResponse = { room: SubstreamSummary; members: SubstreamMember[]; myMembership: SubstreamMember | null };
export type SubstreamSubmissionResponse = { opportunityId: string; status: string };

/** POST action bodies (snake_case, matching the API's request schema). */
export type SubstreamRoomAction =
  | { action: 'request_to_join' }
  | { action: 'respond_to_invite'; invite_id: string; accept: boolean }
  | { action: 'enter_room' }
  | { action: 'leave_room' };

export type SubstreamActionBody = {
  expected_parent_session_id: string;
  expected_cycle: number;
  action: SubstreamRoomAction;
};

export type SubstreamSubmissionBody = {
  expected_parent_session_id: string;
  expected_cycle: number;
  expected_room_seq: number;
  submission: Record<string, unknown>;
};
