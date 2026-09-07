/**
 * Resolution outcome domain model (revision directive §8.3, §8.4).
 *
 * The reducer turns settled activity outcomes into a proposed commit (pure,
 * deterministic, no SQL). The committer applies it inside one transaction.
 */
import type { MotionInput, MotionType, ProceduralPhase, RunStatus, ToolCallInput, TraceEvent } from '../../contracts/src/index.js';
import type { ActiveSession, SessionStatus } from './session.js';
import type { CommitteeDocumentStatus, CommitteeDocumentType, DocumentEditMode, DocumentVisibilityScope, DocumentWorkflowKind, ResolutionDocumentContent } from './documents.js';
import type { DocumentConflictResolution, DocumentConflictStatus, DocumentOperation } from './document-operations.js';
import type { DeliberationRoomAccess, DeliberationRoomKind, DeliberationRoomPersistence, DeliberationRoomStatus } from './deliberation-room.js';
import type { RoomWakeReason } from './room-scheduler.js';

export interface PendingMemoryWrite {
  kind: 'research' | 'notebook';
  delegateId: string;
  content: string;
  codePoints: number;
}

export interface PendingDelegateMessage {
  id: string;
  senderDelegateId: string;
  recipientDelegateId: string;
  subject: string | null;
  text: string;
  textHash: string;
  authorControllerType: 'agent' | 'human' | 'assisted';
  authorPrincipalId: string | null;
  authorInvocationId: string | null;
  authorActivityId: string | null;
  authorCommandId: string | null;
}

/** Shared-state effects that only a committed step may apply (§4.1). */
/** A motion raised in a motion window, generic across all four kinds
 * (§ Phase 2): the payload is persisted canonically with its hash. */
export interface PendingMotion {
  id: string;
  proposerDelegateId: string;
  motionType: MotionType;
  payload: MotionInput;
  payloadHash: string;
  validity: 'valid' | 'invalid' | 'withdrawn';
  rulingCode: string | null;
  rulingSummary: string | null;
}

export interface CommitEffects {
  memoryWrites?: PendingMemoryWrite[];
  delegateMessages?: PendingDelegateMessage[];
  /** §note-exchange: durable per-delegate conversation records for the notes
   * exchanged in a note_passing commit — inserted into each affected
   * delegate's active conference session as user-role messages so the notes
   * appear in every delegate's own conversation history. */
  sessionNotes?: Array<{ delegateId: string; messageId: string; content: string }>;
  /** §backroom-diplomacy: agent channel messages bound to the COMMITTING
   * step (unlike ConferenceOperationsService, which binds the previous
   * step and writes outside the transaction). Channels themselves are
   * inserted pre-loop in the engine — metadata, no step FK. */
  channelMessages?: Array<{ id: string; runId: string; channelId: string; senderDelegateId: string; recipientJson: string; text: string; textHash: string; authorControllerType: 'agent' | 'human' | 'assisted' | 'operator'; authorPrincipalId: string | null; authorInvocationId: string | null; authorCommandId: string | null }>;
  /** §prep-revision: durable operator rejection feedback for a preparation
   * delegate returned for revision — inserted into the delegate's active
   * preparation session as a user-role message, so the next revision
   * opportunity's prompt (and the delegate's conversation tab) actually
   * contains the feedback it must work on. */
  preparationFeedback?: Array<{ delegateId: string; content: string }>;
  motions?: PendingMotion[];
  ballots?: Array<{
    id: string;
    motionId: string | null;
    requiredYes: number;
    yesCount: number;
    passed: boolean;
    votes: Array<{ id: string; delegateId: string; choice: string; valid: boolean }>;
  }>;
  randomDraws?: Array<{ id: string; purpose: string; algorithm: string; seed: string; candidates: string[]; result: string }>;
  speakingCountIncrements?: string[];
  cursorAdvances?: Array<{ delegateId: string; publicSeq: number }>;
  archivePreparationSessions?: boolean;
  startConferenceSessions?: string[];
  compactSessions?: Array<{ delegateId: string; brief: string }>;
  startFreshConferenceSessions?: Array<{ delegateId: string; brief: string }>;

  /** Scheduled conference lifecycle. These are applied in the same fenced
   * transaction as the proceeding step which reaches the boundary. */
  scheduledSessionOpen?: {
    branchId: string;
    definitionId: string;
    ordinal: number;
    title: string;
    blockLimit: number;
  };
  scheduledSessionBlockIncrement?: { instanceId: string };
  scheduledSessionComplete?: { instanceId: string };
  phaseCheckpoint?: {
    id: string;
    branchId: string;
    kind: 'preparation' | 'committee_session';
    scheduledSessionInstanceId: string | null;
    state: Record<string, unknown>;
    manifest: Record<string, unknown>;
  };
  milestoneOutcomes?: Array<{
    id: string;
    branchId: string;
    scheduledSessionInstanceId: string;
    milestoneId: string;
    status: 'met' | 'partially_met' | 'missed' | 'blocked' | 'enforced';
    facts: Record<string, unknown>;
    enforcedAction: string | null;
  }>;
  phaseSummary?: {
    id: string;
    branchId: string;
    checkpointId: string;
    facts: Record<string, unknown>;
    narrativeStatus: 'available' | 'unavailable';
    narrative: string | null;
    failureReason: string | null;
    evidence: Record<string, unknown>;
    delegateMetrics: Array<{ delegateId: string; metrics: Record<string, unknown> }>;
  };
  freezeDraftResolutions?: { branchId: string };
  substantiveBallots?: Array<{
    id: string;
    branchId: string;
    scheduledSessionInstanceId: string | null;
    documentId: string;
    yesCount: number;
    noCount: number;
    abstainCount: number;
    passed: boolean;
    votes: Array<{ delegateId: string; choice: 'yes' | 'no' | 'abstain' }>;
  }>;

  /** Phase 1: committee session lifecycle effects (session kernel). */
  sessionOpens?: Array<{
    session: ActiveSession;
  }>;
  sessionUpdates?: Array<{
    sessionId: string;
    stage: string;
    remainingSeconds: number;
    stateJson: string;
    status?: SessionStatus;
  }>;
  /** Phase 7: chair-command lifecycle — completed or rejected atomically
   * with the step that executed it. */
  chairCommandResults?: Array<{
    commandId: string;
    status: 'completed' | 'rejected';
    rejectionCode?: string | null;
    rejectionSummary?: string | null;
  }>;

  sessionCloses?: Array<{
    sessionId: string;
    reason: string;
    finalStateJson: string;
  }>;

  /** Phase 3: collaborative document substrate — every array is
   * attempt-scoped and applied atomically inside the committing step. */
  documentCreates?: PendingDocumentCreate[];
  documentOperationResults?: PendingDocumentOperationResult[];
  documentRevisionCreates?: PendingDocumentRevision[];
  documentConflictChanges?: PendingDocumentConflictChange[];
  documentLockChanges?: PendingDocumentLockChange[];
  documentRoleChanges?: PendingDocumentRoleChange[];
  documentStatusChanges?: PendingDocumentStatusChange[];

  /** Phase 4: deliberation-room effects — applied atomically inside the
   * committing step (never in a nested transaction). */
  roomCreates?: PendingRoomCreate[];
  roomMembershipChanges?: PendingRoomMembershipChange[];
  roomPresenceChanges?: PendingRoomPresenceChange[];
  roomMessages?: PendingRoomMessage[];
  roomRuntimeUpdates?: PendingRoomRuntimeUpdate[];
  roomSchedulerDecisions?: PendingRoomSchedulerDecision[];
  roomWakes?: PendingRoomWake[];
  roomCycleBudgets?: PendingRoomCycleBudget[];
  roomStatusChanges?: PendingRoomStatusChange[];
  documentWorkspaceLinks?: PendingDocumentWorkspaceLink[];
  opportunityCreates?: PendingOpportunityCreate[];
  opportunityUpdates?: PendingOpportunityUpdate[];

  /** Phase 6: draft-resolution presentation questions — one row per
   * question; updates flip the status machine. Applied atomically inside
   * the committing step. */
  draftQuestions?: Array<{
    id: string;
    runId: string;
    sessionId: string;
    documentId: string;
    requesterDelegateId: string;
    questionText: string;
    questionHash: string;
    clauseId: string | null;
    status: 'submitted';
    createdStepSeq: number;
  }>;
  draftQuestionUpdates?: Array<{
    id: string;
    runId: string;
    status: 'selected' | 'answered' | 'unanswered' | 'not_selected' | 'withdrawn';
    stepSeq: number;
    selectedStepId?: string;
    answeredStepId?: string;
    answerDelegateId?: string;
    answerText?: string;
    answerHash?: string;
  }>;

  /** §remediation 8.1: durable participation windows settle atomically with
   * the step that consumed them — never in a provider loop's finally. */
  participationWindowSettlements?: Array<{
    id: string;
    status: 'settled' | 'cancelled' | 'expired';
  }>;

  /** §remediation 7.2: validated human submissions consumed atomically with
   * the step that used them (validated → consumed, committed_step_id set). */
  submissionConsumptions?: Array<{
    id: string;
  }>;
}

/** § Phase 3: a new document plus its bootstrap revision (revision 0). */
export interface PendingDocumentCreate {
  id: string;
  runId: string;
  documentType: CommitteeDocumentType;
  status: CommitteeDocumentStatus;
  editMode: DocumentEditMode;
  title: string;
  topic: string;
  ownerDelegateId: string | null;
  primaryRoomId: string | null;
  createdByDelegateId: string;
  createdStepSeq: number;
  visibilityScope: DocumentVisibilityScope;
  workflowKind: DocumentWorkflowKind;
  content: ResolutionDocumentContent;
}

/** § Phase 3: one document operation row. `recordState` stages the proposal
 * against its owning step attempt; commitStep flips staged rows to committed
 * and fills committedStepId/committedRevision. */
export interface PendingDocumentOperationResult {
  id: string;
  runId: string;
  documentId: string;
  roomId: string | null;
  batchId: string;
  authorDelegateId: string;
  /** 'delegate'/'chair' are the Phase-3 paths; room turns record the
   * substream controller (agent/human/assisted). */
  controllerType: 'delegate' | 'chair' | 'agent' | 'human' | 'assisted';
  baseDocumentRevision: number;
  operation: DocumentOperation;
  operationHash: string;
  status: 'pending' | 'committed' | 'rejected' | 'withdrawn' | 'abandoned';
  rejectionCode: string | null;
  stepAttemptId: string | null;
  activityId: string | null;
  invocationId: string | null;
  committedRevision: number | null;
  committedStepId: string | null;
  recordState: 'staged' | 'committed' | 'abandoned';
}

/** § Phase 3: one immutable revision row (revision 0 at creation, then one
 * per settled batch that changes content). */
export interface PendingDocumentRevision {
  id: string;
  documentId: string;
  revision: number;
  parentRevision: number | null;
  content: ResolutionDocumentContent;
  contentHash: string;
  settlementCycle: number | null;
}

/** § Phase 3: open a conflict or advance/close an existing one. */
export interface PendingDocumentConflictChange {
  id: string;
  runId: string;
  documentId: string;
  targetId: string;
  baseDocumentRevision: number;
  competingOperationIds: string[];
  cycle: number;
  maxCycles: number;
  status: DocumentConflictStatus;
  resolution: DocumentConflictResolution;
}

/** § Phase 3: lock/unlock a document (lockedAtStepSeq/unlockedAtStepSeq). */
export interface PendingDocumentLockChange {
  id: string;
  documentId: string;
  editMode: DocumentEditMode;
  reason: string;
  lockedAtStepSeq: number;
  unlockedAtStepSeq: number | null;
}

/** § Phase 3: sponsor/signatory membership change. */
export interface PendingDocumentRoleChange {
  documentId: string;
  delegateId: string;
  role: 'sponsor' | 'signatory';
  action: 'add' | 'remove';
}

/** § Phase 3: authoritative status transition (submit/approve/reject/…).
 * `documentType` rides along on approval (working paper → draft
 * resolution); `assignedSymbol` is the Chair's symbol on approval. */
export interface PendingDocumentStatusChange {
  documentId: string;
  status: CommitteeDocumentStatus;
  editMode: DocumentEditMode;
  submittedRevision: number | null;
  submittedContentHash: string | null;
  rejectionCode: string | null;
  rejectionSummary: string | null;
  documentType?: CommitteeDocumentType;
  assignedSymbol?: string;
}

// ---------------------------------------------------------------------------
// § Phase 4: deliberation-room effects
// ---------------------------------------------------------------------------

/** Create a room (with host membership + presence + bootstrap cycle budget)
 * inside the committing step. */
export interface PendingRoomCreate {
  id: string;
  runId: string;
  kind: DeliberationRoomKind;
  title: string;
  purpose: string;
  access: DeliberationRoomAccess;
  persistence: DeliberationRoomPersistence;
  status: DeliberationRoomStatus;
  createdByDelegateId: string;
  hostDelegateId: string;
  parentSessionId: string;
  primaryDocumentId: string | null;
  maxMembers: number;
  totalTurnLimit: number;
  createdStepSeq: number;
  /** Members activated at creation (host + named delegates). */
  members: string[];
  /** Working paper created with the room (document_workspace kind). */
  workingPaper?: {
    id: string;
    title: string;
    topic: string;
    content: ResolutionDocumentContent;
  };
}

export interface PendingRoomMembershipChange {
  roomId: string;
  delegateId: string;
  action: 'activate' | 'invite' | 'join_request' | 'respond_join_request' | 'leave' | 'remove';
  accept?: boolean;
  invitedByDelegateId?: string | null;
  stepSeq: number;
}

export interface PendingRoomPresenceChange {
  runId: string;
  delegateId: string;
  activeRoomId: string | null;
  enteredAtRoomSeq: number | null;
  stepSeq: number;
}

/** One appended room message (serialized append inside the commit). */
export interface PendingRoomMessage {
  id: string;
  runId: string;
  roomId: string;
  roomSeq: number;
  senderDelegateId: string;
  basedOnRoomSeq: number;
  replyToMessageId: string | null;
  addressedDelegateIds: string[];
  referencedDocumentIds: string[];
  referencedClauseIds: string[];
  responseRequested: boolean;
  text: string;
  textHash: string;
  controllerType: 'agent' | 'human' | 'assisted';
  invocationId: string | null;
  userCommandId: string | null;
}

export interface PendingRoomRuntimeUpdate {
  roomId: string;
  delegateId: string;
  lastSeenRoomSeq: number;
  lastSpokeRoomSeq: number | null;
  nextEligibleAt: string | null;
  cooldownUntil: string | null;
  consecutiveTurns: number;
  turnsUsed: number;
  wakeReasons: RoomWakeReason[];
  status: 'idle' | 'queued' | 'thinking' | 'submitting' | 'waiting';
  stepSeq: number;
}

export interface PendingRoomSchedulerDecision {
  id: string;
  runId: string;
  parentSessionId: string;
  cycle: number;
  stepSeq: number;
  decisionOrdinal: number;
  roomId: string;
  delegateId: string;
  score: number;
  reason: RoomWakeReason;
  wakeRef: string | null;
}

export interface PendingRoomWake {
  id: string;
  runId: string;
  roomId: string;
  delegateId: string;
  cycle: number;
  wakeOrdinal: number;
  reason: RoomWakeReason;
  dueAt: string;
  disposition: 'scheduled' | 'dispatched' | 'cancelled' | 'expired' | 'fulfilled';
  stepSeq: number | null;
}

export interface PendingRoomCycleBudget {
  id: string;
  runId: string;
  roomId: string;
  cycle: number;
  turnBudget: number;
  turnsConsumed: number;
  staleRetriesUsed: number;
  createdStepSeq: number;
}

export interface PendingRoomStatusChange {
  roomId: string;
  status: DeliberationRoomStatus;
  closedStepSeq: number | null;
  idleCycles?: number;
}

export interface PendingDocumentWorkspaceLink {
  id: string;
  runId: string;
  documentId: string;
  roomId: string;
  isPrimary: boolean;
  linkedAtStepSeq: number;
  unlinkedAtStepSeq: number | null;
}

export interface PendingOpportunityCreate {
  id: string;
  runId: string;
  windowId: string;
  delegateId: string;
  actionKind: 'substream_room_turn';
  contextSnapshotId: string;
  contextHash: string;
  status: 'open' | 'submitted' | 'declined' | 'expired' | 'cancelled' | 'consumed';
  cycle: number | null;
  roomId: string | null;
  createdStepSeq: number;
}

export interface PendingOpportunityUpdate {
  id: string;
  runId: string;
  status: 'open' | 'submitted' | 'declined' | 'expired' | 'cancelled' | 'consumed';
  submissionJson?: string | null;
  stepSeq: number;
}

export interface StructuredFailure {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface ActivityOutcome {
  activityId: string;
  actorId: string | null;
  status: 'completed' | 'failed' | 'cancelled';
  terminalAction?: ToolCallInput;
  memoryWrites: PendingMemoryWrite[];
  sourceReads: number;
  cursorAdvance?: number;
  diagnostics: Record<string, unknown>;
  failure?: StructuredFailure;
}

export type ProposedTraceEvent = Omit<TraceEvent, 'id' | 'stepId' | 'eventSeq' | 'publicSeq' | 'createdAt'>;

export interface ProposedStepCommit {
  runId: string;
  attemptId: string;
  expectedStepSeq: number;
  expectedPhase: ProceduralPhase;

  stepType: string;
  summary: string;
  phaseAfter: ProceduralPhase;
  statusAfter?: RunStatus;
  stateAfter: Record<string, unknown>;

  events: ProposedTraceEvent[];
  effects: CommitEffects;
  activityOutcomes: ActivityOutcome[];
}

export type ResolutionResult = ProposedStepCommit | StructuredFailure;
