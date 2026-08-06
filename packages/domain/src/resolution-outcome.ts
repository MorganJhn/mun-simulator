/**
 * Resolution outcome domain model (revision directive §8.3, §8.4).
 *
 * The reducer turns settled activity outcomes into a proposed commit (pure,
 * deterministic, no SQL). The committer applies it inside one transaction.
 */
import type { MotionInput, MotionType, ProceduralPhase, RunStatus, ToolCallInput } from '../../contracts/src/index.js';
import type { TraceEvent } from '../../contracts/src/index.js';
import type { ActiveSession, SessionStatus } from './session.js';
import type { CommitteeDocumentStatus, CommitteeDocumentType, CommitteeDocumentView, DocumentEditMode, DocumentVisibilityScope, DocumentWorkflowKind, ResolutionDocumentContent } from './documents.js';
import type { DocumentConflictResolution, DocumentConflictStatus, DocumentOperation } from './document-operations.js';

export interface PendingMemoryWrite {
  kind: 'research' | 'notebook';
  delegateId: string;
  content: string;
  codePoints: number;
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
  controllerType: 'delegate' | 'chair';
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
