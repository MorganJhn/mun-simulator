/**
 * Resolution outcome domain model (revision directive §8.3, §8.4).
 *
 * The reducer turns settled activity outcomes into a proposed commit (pure,
 * deterministic, no SQL). The committer applies it inside one transaction.
 */
import type { MotionInput, MotionType, ProceduralPhase, RunStatus, ToolCallInput } from '../../contracts/src/index.js';
import type { TraceEvent } from '../../contracts/src/index.js';
import type { ActiveSession, SessionStatus } from './session.js';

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
