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

export type RunConfig = {
  scenarioId: string;
  seed: string;
  mode: 'mock' | 'provider';
  mockProfile: 'happy_path' | 'no_action' | 'fault_injection';
  rosterSize: number;
  provider: ProviderConfig;
  limits: Limits;
};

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
  updatedAt: string;
};

export type ControlAction = 'play_next' | 'start_auto' | 'pause_after_step' | 'stop_now' | 'resume';

export type Run = {
  id: string;
  status: string;
  phase: string;
  stepSeq: number;
  seed: string;
  mode: 'mock' | 'provider';
  config: RunConfig;
  createdAt: string;
  updatedAt: string;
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
  | 'technical_notice';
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

/** GET /api/v2/runs/:runId/stream (§20.1, §10.2): full-state snapshot,
 * paginated by stable moment ordering. `after` is an OFFSET, not a stream
 * sequence — incremental updates have their own cursor. */
export type StreamSnapshot = {
  runId: string;
  offset: number;
  limit: number;
  total: number;
  hasMore: boolean;
  latestStreamSeq: number;
  moments: StreamMoment[];
};

/** GET /api/v2/runs/:runId/stream-updates (§10.2): incremental feed paged by
 * runtime-event sequence — the ONLY incremental cursor. */
export type StreamUpdatePage = {
  runId: string;
  after: number;
  latestStreamSeq: number;
  updates: Array<{
    streamSeq: number;
    momentDelta?: {
      kind: 'added' | 'updated';
      moment: StreamMoment;
    };
    runtimeEvent?: unknown;
  }>;
  nextAfter: number;
  hasMore: boolean;
};

/** GET /api/v2/runs/:runId/activities/:activityId (§20.3). */
export type ActivityDetail = {
  activity: Record<string, unknown>;
  attempt?: Record<string, unknown>;
  committedStep?: Record<string, unknown>;
  invocations: Array<Record<string, unknown>>;
  context: Array<Record<string, unknown>>;
  artifactEffects: unknown[];
  failure: { message: string } | null;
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

/** GET /api/v2/runs/:runId/steps/:stepId (§20.5). */
export type StepDetail = {
  step: Record<string, unknown>;
  attempt?: Record<string, unknown>;
  streamRange: { first: number; last: number };
  activities: Array<Record<string, unknown>>;
  events: Array<Record<string, unknown>>;
  effects: Record<string, unknown>;
  stateBeforeHash: string | null;
  stateAfterHash: string | null;
  randomDraws: unknown[];
};

export type ExportArtifact = {
  id: string;
  path: string;
  contentHash: string;
  createdAt: string;
};

export type ProceduralState = {
  prepared?: string[];
  preparationContinuations?: Record<string, number>;
  preparationFinalizations?: Record<string, number>;
  preparationSourceReads?: Record<string, number>;
  motionIds?: string[];
  orderedMotionIds?: string[];
  motionCursor?: number;
  selectedMotion?: {
    id: string;
    totalSeconds: number;
    speakerSeconds: number;
    topic: string;
    fallback: boolean;
  };
  caucusRemaining?: number;
  priorSpeaker?: string | null;
  currentSpeaker?: string | null;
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

/** View cursor (spec §5): what the user is inspecting, distinct from run state. */
export type ViewCursor =
  | { mode: 'live' }
  | { mode: 'historical'; step: number; activityId?: string };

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
