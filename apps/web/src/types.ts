// Canonical contracts wire types that this file's local view models
// reference by name — imported (not just re-exported) so the names are
// bound in-module; they are re-exported below so import sites keep working
// unchanged.
import type {
  DelegateView as Delegate,
  SessionOrigin,
  SubstreamBudget,
  SubstreamDocument,
  SubstreamMember,
  SubstreamMessage,
  SubstreamOpportunity,
} from '../../../packages/contracts/src/index.js';
import type { ConferenceSchedule, DelegationTypeDefinition, DraftResolutionPolicy, ProcedureComponentInstance, ScenarioRunDefaults, ScenarioToolPolicy } from '../../../packages/scenario/src/index.js';

export type ProviderConfig = {
  id?: string;
  endpoint: string;
  model: string;
  reasoningEffort: string;
  timeoutSeconds: number;
  opportunityTimeoutSeconds: number;
  concurrency: number;
  maxAttempts?: number;
  streamingIdleTimeoutSeconds?: number;
};

export type Limits = {
  preparationContinuations: number;
  preparationGeneratedTokens: number;
  sourceReads: number;
  bankCodePoints: number;
  notebookCodePoints: number;
  conferenceContinuations: number;
  speechRate: number;
};

export type MessagingSettings = {
  enabled: boolean;
  mode: 'all_at_interval' | 'round_robin';
  intervalTurns: number;
};

export type DiplomacySettings = {
  enabled: boolean;
  intervalTurns: number;
  delegatesPerRound: number;
};

// §corrective S13 (§15.6): the web consumes the WIRE run config — imported
// from contracts so the client type can never silently drift from the API.
// (ProviderConfig/Limits below remain local: they are the SETTINGS form's
// draft shape, not the run-wire shape.)
/** Canonical provider DTOs (contracts/providers.ts), re-exported. */
export type {
  ProviderSummary,
  ProviderModelSummary,
  CustomProviderMutation,
  ProviderCredentialMutation,
  ProviderCapabilityProbeInput,
  ProviderRefreshResult,
  ProviderProbeResult,
  ProviderErrorSummary,
  ProviderCredentialSource,
  CustomProviderProtocol,
} from '../../../packages/contracts/src/providers.js';

export type { RunConfigResponse as RunConfig, RunViewResponse as Run, SourceIndexStatus, SourceSearchConfigView, SourceSearchRunConfig } from '../../../packages/contracts/src/index.js';

/** Task 6: roll call + GSL canonical views (contracts), re-exported. */
export type { RollCallSessionView, RollCallAttendanceType, RollCallConfig } from '../../../packages/contracts/src/roll-call.js';
export type { GslQueueView, GslConfig } from '../../../packages/contracts/src/gsl.js';

/** §3.4/§3.5: persistent control state — canonical run-control domain
 * types (contracts run-control.ts), re-exported so the client type can
 * never silently drift from the API. */
export type { RunControlView, ControlAction } from '../../../packages/contracts/src/index.js';

/** §Phase-2: generic motion view served by the v2 motions API — canonical
 * contracts types (motions.ts), re-exported. */
export type { MotionInput, MotionView } from '../../../packages/contracts/src/index.js';

/** Canonical trace-event model (contracts run.ts), re-exported. */
export type { TraceEvent } from '../../../packages/contracts/src/index.js';

export type ScenarioSummary = {
  id: string;
  name: string;
  committee: string;
  agenda: string;
  knowledgeCutoff: string;
  defaultSeed: string;
  delegates: number;
  delegations: string[];
  procedure: {
    allowedMotions: Array<'moderated_caucus' | 'unmoderated_caucus' | 'consultation_of_whole' | 'present_draft_resolution'>;
    allowPointsOfInformation: boolean;
    maxSessions: number | null;
  };
  delegationTypes?: DelegationTypeDefinition[];
  procedureComponents?: ProcedureComponentInstance[];
  toolPolicy?: ScenarioToolPolicy;
  runDefaults: ScenarioRunDefaults;
  conferenceSchedule: ConferenceSchedule;
  draftResolutionPolicy: DraftResolutionPolicy;
};

export type ScenarioToolName =
  | 'search_sources' | 'read_source' | 'read_research_bank' | 'write_research_bank' | 'write_position_paper' | 'end_preparation'
  | 'read_conference_notes' | 'write_conference_notes' | 'read_transcript' | 'inspect_current_state'
  | 'set_draft_resolution_role'
  | 'read_direct_notes' | 'send_direct_note'
  | 'read_diplomatic_channels' | 'send_channel_message' | 'read_room_messages' | 'read_crisis_updates' | 'submit_crisis_response'
  | 'raise_motion' | 'request_floor' | 'give_speech' | 'raise_point' | 'answer_point' | 'cast_vote' | 'end_turn'
  | 'submit_room_turn' | 'request_cotw_floor' | 'give_cotw_speech' | 'present_draft_resolution'
  | 'ask_draft_resolution_question' | 'answer_draft_resolution_question';

export type ScenarioResourceDraft = {
  id: string; title: string; publisher: string; publishedDate: string; sourceUrl: string;
  origin: 'external' | 'harness'; retrievedDate: string; knowledgeDate: string; documentType: string; text: string;
};

export type ScenarioEditorDraft = {
  schemaVersion: 1;
  id: string;
  title: string;
  committeeName: string;
  committeeShortName: string;
  agenda: string;
  knowledgeCutoff: string;
  defaultSeed: string;
  delegations: string[];
  delegateProfiles: Array<{ id: string; country: string; displayName: string; fictional: boolean; delegationTypeId: string; stance: string; behaviorProfile: string; communicationStyle: string; publicMetadata: Record<string,string> }>;
  delegationTypes: DelegationTypeDefinition[];
  procedureComponents: ProcedureComponentInstance[];
  toolPolicy: ScenarioToolPolicy;
  requiredExtensions: Array<{ id: string; version: string }>;
  prompts: { protocol: string; assignment: string; preparation: string; conference: string; nudges?: Record<string, string> };
  allowedTools: ScenarioToolName[];
  runDefaults: ScenarioRunDefaults;
  conferenceSchedule: ConferenceSchedule;
  draftResolutionPolicy: DraftResolutionPolicy;
  procedure: {
    allowedMotions: Array<'moderated_caucus' | 'unmoderated_caucus' | 'consultation_of_whole' | 'present_draft_resolution'>;
    precedence: Array<{ motionType: 'moderated_caucus' | 'unmoderated_caucus' | 'consultation_of_whole' | 'present_draft_resolution'; priority: number; tieBreak: 'longer_duration' | 'shorter_duration' | 'submission_order' | 'deterministic_draw' }>;
    allowPointsOfInformation: boolean;
    maxSessions: number | null;
    cotwEmptyFloor: 'allow_one_retry' | 'close_immediately' | 'chair_decides';
    fallbackCaucus: { topic: string; totalDurationSeconds: number; speakerTimeSeconds: number };
    moderatedCaucus: { minTotalSeconds: number; maxTotalSeconds: number; minSpeakerSeconds: number; maxSpeakerSeconds: number; minimumCompleteSlots: number };
    unmoderatedCaucus: { minTotalSeconds: number; maxTotalSeconds: number };
    consultationOfWhole: { minTotalSeconds: number; maxTotalSeconds: number; minTurnSeconds: number; maxTurnSeconds: number };
    presentation: { presentationSeconds: number; questionSeconds: number; maxQuestions: number; answerMode: 'lead_sponsor' | 'any_sponsor' | 'round_robin' };
    rollCall: {
      attendanceTypes: Array<{ id: string; label: string; canAbstain: boolean; canVote: boolean; description?: string }>;
      defaultsByDelegationType: Record<string, string>;
    };
    gsl: {
      mode: 'percent' | 'fixed';
      percent?: number;
      fixed?: number;
      minSpeakers?: number;
      maxSpeakers?: number;
      chairCanOverride: boolean;
      speakerSeconds?: number;
    };
  };
  resources: ScenarioResourceDraft[];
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

/** Canonical delegate roster row (contracts run.ts DelegateView), re-exported. */
export type { Delegate };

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

/** §28: parsed trace shapes are canonical in packages/traces — re-exported,
 * never re-declared (the API serves exactly these shapes from trace rows). */
export type { ParsedUsage, ParsedMessage, ParsedToolCall, InvocationTrace } from '../../../packages/traces/src/index.js';
/** §28: SettingView is canonical in packages/contracts (settings.ts). */
export type { SettingView } from '../../../packages/contracts/src/index.js';
// eslint-disable-next-line no-duplicate-imports
import type { SettingView as SettingViewContract } from '../../../packages/contracts/src/index.js';
type SettingView = SettingViewContract;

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
  provider: ProviderConfig & { id: string; apiKeyConfigured: boolean; credentialOrigin: 'environment' | 'settings' | 'none'; credentialUpdatedAt?: string };
  webSearch: { exa: boolean; tavily: boolean; brave: boolean; serper: boolean; firecrawl: boolean; searxng: boolean };
  settings: SettingView[];
  runtime: { host: string; port: number };
};

export type DraftSettings = { provider: ProviderConfig; limits: Limits; messaging: MessagingSettings; diplomacy: DiplomacySettings };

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

/** One materialized stream moment; stable id + revision (§11.2) — canonical
 * domain type (contracts stream-moment.ts), re-exported. */
export type { StreamMoment } from '../../../packages/contracts/src/index.js';

/** GET /api/v2/runs/:runId/stream (§20.1, §corrective F2): canonical
 * contracts response type (responses.ts StreamSnapshotResponse),
 * re-exported. */
export type { StreamSnapshotResponse as StreamSnapshot } from '../../../packages/contracts/src/index.js';
/** §revision 2.0 D: direct historical navigation response (anchor + page). */
export type { StreamAnchorResponse } from '../../../packages/contracts/src/index.js';

/** §corrective F1: GET /api/v2/runs/:runId/stream-updates — canonical
 * contracts types (responses.ts), re-exported. */
export type { LiveSignal, LiveUpdateEnvelope } from '../../../packages/contracts/src/index.js';
export type { StreamUpdatesResponse as StreamUpdatePage } from '../../../packages/contracts/src/index.js';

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

export type { SessionOrigin };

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

/** Canonical chair-control types (contracts chair.ts), re-exported. The
 * local `ChairActionName` was identical to the domain's
 * `ProcedureChairCommandAction`. */
export type {
  ChairCapabilities,
  ChairCommandView,
  ProcedureChairCommandAction as ChairActionName,
} from '../../../packages/contracts/src/index.js';

/** Canonical committee-document types (contracts documents.ts), re-exported. */
export type { CommitteeDocumentView, CommitteeDocumentRevisionView } from '../../../packages/contracts/src/index.js';
export type { DocumentContributionView, DocumentTemplateBlock, DocumentTemplateDefinition, DocumentTemplateView, RunDocumentTemplateSnapshot, StructuredDocumentContent } from '../../../packages/contracts/src/index.js';
export type { PreparationDelegateSummary, PreparationFeedPage, PreparationOverview, PreparationStreamSegmentView, PreparationTask } from '../../../packages/contracts/src/index.js';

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
  notePassingTurnsSincePhase?: number;
  notePassingCursor?: number;
  notePassingReturnPhase?: string | null;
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
export type Page = 'runs' | 'scenarios' | 'preparation' | 'conference' | 'settings' | 'runtime' | 'diagnostics';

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

/** §Phase-4: canonical substream wire types (contracts responses.ts),
 * re-exported. The server always sends basedOnRoomSeq and controllerType
 * non-null (verified against substream-service.ts row mapping), so the
 * local nullable mirrors were defensive and are dropped. */
export type {
  SubstreamMember,
  SubstreamMessage,
  SubstreamBudget,
  SubstreamDocument,
  SubstreamOpportunity,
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

/** Task 6: transcript event keys for roll call + GSL (public record) */
export const TRANSCRIPT_ROLL_CALL_KEYS = ['roll_call.opened', 'roll_call.response', 'roll_call.closed'] as const;
export const TRANSCRIPT_GSL_KEYS = ['gsl.opened', 'gsl.requested', 'gsl.approved', 'gsl.removed', 'gsl.recognized', 'gsl.speech_delivered', 'gsl.threshold_reached', 'gsl.closed'] as const;
