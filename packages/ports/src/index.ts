/**
 * Ports: repository and adapter interfaces only (revision directive §5, §5.3).
 *
 * Domain logic must not import SQLite; application orchestration must not run
 * direct SQL. Persistence implements these interfaces, and adapters implement
 * ProviderPort / Clock / IdGenerator.
 */
import type { MotionInput, MotionType, MotionView, RunStatus, RunView } from '../../contracts/src/index.js';
import type { DocumentBranchHeadView, CommitteeDocumentRevisionView, CommitteeDocumentView } from '../../domain/src/documents.js';
import type { DocumentConflict } from '../../domain/src/document-operations.js';
import type { PendingDocumentOperationResult, ProposedStepCommit } from '../../domain/src/resolution-outcome.js';
import type { RunControlView, RunDesiredState, RunExecutionMode } from '../../domain/src/run-control.js';
import type { ActivityStatus, ActivityView, TraceNodeStatus, TraceNodeView } from '../../domain/src/activity.js';
import type { NewRuntimeEvent, RuntimeEvent } from '../../domain/src/runtime-event.js';
import type { StreamMoment } from '../../domain/src/stream-moment.js';

// ---------------------------------------------------------------------------
// Clock and ids
// ---------------------------------------------------------------------------

/** ISO-8601 timestamps; injectable for deterministic tests. */
export interface Clock {
  now(): string;
}

/** Deterministic id allocation (§7) — never derived from completion order. */
export interface IdGenerator {
  stepAttemptId(runId: string, intendedStepSeq: number, workerEpoch: number, retryOrdinal?: number): string;
  activityId(runId: string, intendedStepSeq: number, workerEpoch: number, ordinal: number, retryOrdinal?: number): string;
  traceNodeId(activityId: string, ordinal: number): string;
  runtimeEventId(runId: string, streamSeq: number): string;
  streamMomentId(runId: string, kind: string, sourceId: string): string;
}

// ---------------------------------------------------------------------------
// Runs and control
// ---------------------------------------------------------------------------

export interface RunRepository {
  get(runId: string): RunView | undefined;
  list(): RunView[];
  /** Update persisted run status/phase/step/state/error. Only a commit may do this. */
  updateSnapshot(input: {
    runId: string;
    status: RunStatus;
    phase: string;
    stepSeq: number;
    stateJson: string;
    error: string | null;
  }): void;
}

export interface RunControlRepository {
  get(runId: string): RunControlView | undefined;
  /** Idempotent row creation with paused/manual defaults. */
  ensure(runId: string): void;
  update(runId: string, patch: {
    desiredState?: RunDesiredState;
    executionMode?: RunExecutionMode;
    remainingStepBudget?: number | null;
    pauseAfterStep?: boolean;
    stopRequested?: boolean;
    activeAttemptId?: string | null;
  }): void;
  /** Worker ownership fields; 081: increments lease_epoch, never state_revision. */
  setWorker(runId: string, owner: string | null, epoch: number, leaseExpiresAt: string | null, heartbeatAt: string | null): void;
  /** Heartbeat refresh without changing ownership. */
  /** §10.1: typed heartbeat result — a failed heartbeat is a CAS loss
   * (lease taken over by another worker) and MUST abort local work. */
  heartbeat(runId: string, owner: string, epoch: number, expiresAt: string): HeartbeatResult;
  clearActiveAttempt(runId: string): void;
}

/** Fencing-token worker lease on run_control.worker_epoch (§4.6, §16.2). */
export interface WorkerLeaseRepository {
  /**
   * Acquire or take over the worker lease for a run. Increments worker_epoch
   * on every acquisition/takeover. Rejects an unexpired owner unless takeOver
   * is explicitly requested.
   */
  acquire(input: { runId: string; owner: string; ttlMs: number; takeOver?: boolean; now: string }): {
    ok: true;
    epoch: number;
    expiresAt: string;
  } | { ok: false; owner: string; expiresAt: string };
  /** Verify the lease is still held by owner with the given epoch and unexpired. */
  verify(input: { runId: string; owner: string; epoch: number; now: string }): boolean;
  release(runId: string, owner: string, epoch: number): boolean;
}

/** §10.1: typed heartbeat result — a failed heartbeat is a CAS loss
 * (lease taken over by another worker) and MUST abort local work. */
export type HeartbeatResult =
  | { ok: true; expiresAt: string }
  | { ok: false; reason: 'owner_changed' | 'epoch_changed' | 'row_missing' };

// ---------------------------------------------------------------------------
// Step attempts, activities, traces
// ---------------------------------------------------------------------------

export type StepAttemptStatus = 'running' | 'committed' | 'failed' | 'cancelled' | 'abandoned';

export interface StepAttemptRow {
  id: string;
  runId: string;
  retryOfAttemptId: string | null;
  intendedStepSeq: number;
  phaseBefore: string;
  resolutionType: string;
  status: StepAttemptStatus;
  workerOwner: string;
  workerEpoch: number;
  firstStreamSeq: number;
  lastStreamSeq: number | null;
  startedAt: string;
  finishedAt: string | null;
  failureJson: string | null;
}

export interface StepAttemptRepository {
  insert(attempt: StepAttemptRow): void;
  get(attemptId: string): StepAttemptRow | undefined;
  updateStatus(attemptId: string, status: StepAttemptStatus, finishedAt: string, failureJson?: string | null): void;
  /** Record the stream range covered by the attempt (commit side). */
  setStreamRange(attemptId: string, lastStreamSeq: number): void;
  listByRun(runId: string): StepAttemptRow[];
  latestForRun(runId: string): StepAttemptRow | undefined;
  /** Active (unfinished) attempt rows for a run, newest first. */
  activeForRun(runId: string): StepAttemptRow[];
}

export interface ActivityRepository {
  insert(activity: ActivityView): void;
  get(activityId: string): ActivityView | undefined;
  updateStatus(input: {
    activityId: string;
    status: ActivityStatus;
    completedAt: string | null;
    startedStreamSeq?: number | null;
    endedStreamSeq?: number | null;
    outcomeType?: string | null;
    outcomeRef?: string | null;
    summary?: string | null;
  }): void;
  linkCommittedStep(activityId: string, committedStepId: string): void;
  listByAttempt(attemptId: string): ActivityView[];
  listByRun(runId: string): ActivityView[];
  /** Guard: refuse writes after the attempt left an executable state. */
  attemptState(attemptId: string): StepAttemptStatus | undefined;
}

export interface TraceRepository {
  insertNode(node: TraceNodeView): void;
  updateNode(input: {
    nodeId: string;
    revision: number;
    status: TraceNodeStatus;
    summary?: string | null;
    outputRef?: unknown | null;
    completedAt?: string | null;
  }): void;
  /** Flat node list for one activity, deterministic order (parent, ordinal). */
  /** §12.4: entity queries are scoped by run. */
  tree(runId: string, activityId: string): TraceNodeView[];
  get(nodeId: string): TraceNodeView | undefined;
}

// ---------------------------------------------------------------------------
// Runtime events and stream moments
// ---------------------------------------------------------------------------

export interface RuntimeEventStore {
  /** Append one event; allocates stream_seq inside one transaction (§10.1). */
  append(input: NewRuntimeEvent): RuntimeEvent;
  appendMany(input: NewRuntimeEvent[]): RuntimeEvent[];
  list(runId: string, afterStreamSeq: number, limit: number): RuntimeEvent[];
  latestSequence(runId: string): number;
  /** Ensure the per-run sequence row exists. */
  ensureRun(runId: string): void;
}

export interface StreamMomentRepository {
  /** Write a moment under an explicit projection generation (§10.5). */
  upsert(moment: StreamMoment, generation: number): void;
  get(momentId: string): StreamMoment | undefined;
  /** §9.3: internal lookup under an explicit (write) generation — the shadow
   * rebuild chains updates onto the generation it is building. */
  getInGeneration(momentId: string, runId: string, generation: number): StreamMoment | undefined;
  /** Chronological moments for a run, newest last. */
  listForRun(runId: string, projectorName?: string): StreamMoment[];
  listPage(runId: string, offset: number, limit: number, publicOnly?: boolean, projectorName?: string): StreamMoment[];
  countForRun(runId: string, publicOnly?: boolean, projectorName?: string): number;
  deleteForRun(runId: string, projectorName?: string): void;
  /** §9.3: the atomic shadow-rebuild flip — next generation becomes the
   * readable one, tail anchors, lease releases. False if the lease is not
   * held. */
  flipProjection(runId: string, projectorName: string, projectionVersion: number, lastStreamSeq: number, owner: string, activeBranchId?: string | null, lineageHash?: string): boolean;
  /** §9.3: bounded cleanup of superseded generations (post-flip). */
  deleteGenerationBefore(runId: string, projectorName: string, activeGeneration: number, limit: number): number;
  getProjectionState(runId: string, projectorName: string): { projectionVersion: number; lastStreamSeq: number; projectionGeneration?: number; activeGeneration?: number; rebuildInProgress?: boolean; rebuildOwner?: string | null; rebuildLeaseExpiresAt?: string | null; activeBranchId?: string | null; lineageHash?: string } | undefined;
  setProjectionState(runId: string, projectorName: string, projectionVersion: number, lastStreamSeq: number): void;
}

// ---------------------------------------------------------------------------
// Unit of work and publisher
// ---------------------------------------------------------------------------

/** One atomic commit transaction (§12.5). Implementation lives in persistence. */
/** §Phase-2: generic motion repository (motions_v2). */
export interface MotionRepository {
  insertMany(
    runId: string,
    stepSeq: number,
    motions: Array<{
      id: string;
      proposerDelegateId: string;
      motionType: MotionType;
      payload: MotionInput;
      payloadHash: string;
      validity: 'valid' | 'invalid' | 'withdrawn';
      rulingCode: string | null;
      rulingSummary: string | null;
    }>,
  ): void;

  get(runId: string, motionId: string): MotionView | undefined;

  listValidForWindow(runId: string, motionIds: string[]): MotionView[];
}

export interface SimulationUnitOfWork {
  commit(proposal: ProposedStepCommit, input: {
    now: string;
    workerOwner: string;
    workerEpoch: number;
    stateBeforeJson: string;
    stateBeforeHash: string;
  }): { stepId: string; stepSeq: number; firstStreamSeq: number; lastStreamSeq: number };
}

// ---------------------------------------------------------------------------
// § Phase 3: collaborative documents
// ---------------------------------------------------------------------------

export interface DocumentVisibilityQuery {
  runId: string;
  /** Viewer delegate id (null for the Chair/operator). */
  viewerDelegateId: string | null;
  /** Operator/Chair view sees every scope. */
  operator: boolean;
}

/** § Phase 3: read + staging surface for committee documents. Writes are
 * repository-mediated and attempt-scoped; commitStep applies the commit-side
 * effects inside the step transaction. */
export interface DocumentRepository {
  get(runId: string, documentId: string): CommitteeDocumentView | undefined;

  /** v2 Task 1: reserve the next durable revision number for a document —
   * globally unique and monotonic per document, independent of branch heads. */
  reserveDocumentRevision(documentId: string): number;

  /** v2 Task 2: ONE authoritative live document-head API. Presence is proven
   * by the head row's own identity column (a LEFT JOIN yields NULL, not
   * undefined). Returns undefined when no provable head exists on the branch
   * — callers must fail closed, never fall back to the legacy mirror. */
  activeDocumentHead(runId: string, documentId: string): DocumentBranchHeadView | undefined;

  documentHeadOnBranch(runId: string, branchId: string, documentId: string): DocumentBranchHeadView | undefined;

  activeDocumentRoleDelegateIds(runId: string, documentId: string, role: 'sponsor' | 'signatory'): string[];

  currentRevision(runId: string, documentId: string): CommitteeDocumentRevisionView;

  /** Documents the viewer may see, newest first. */
  listVisible(input: DocumentVisibilityQuery): CommitteeDocumentView[];

  /** Every document of the run (operator scope; used for deterministic id
   * allocation and audit). */
  listAll(runId: string): CommitteeDocumentView[];

  /** Stage operation rows against an owning step attempt (record_state
   * 'staged'). Cancellation marks them abandoned; commitStep commits them. */
  insertOperations(input: PendingDocumentOperationResult[]): void;

  /** Open conflicts for the document at the current base revision. */
  listOpenConflicts(runId: string, documentId: string): DocumentConflict[];
  /** §corrective S11 (§13.2): open conflicts for MANY documents in one
   * query (the planning snapshot). */
  listOpenConflicts(runId: string, documentIds: string[]): DocumentConflict[];

  /** §remediation Part IV: ids of documents that may be presented — type
   * draft_resolution, approved, frozen, with the submitted candidate
   * pointers and the approval step stamped. Ordered by id (deterministic).
   * The engine consumes this instead of a placeholder empty set. */
  listApprovedDraftResolutionIds(runId: string): string[];

  /** §Phase-6: delegate ids holding a 'sponsor' role on the document, in
   * roster order (join with run_delegates; deterministic). */
  sponsorDelegateIds(runId: string, documentId: string): string[];
}

/** § Phase 3: resolved-duplicate suppression — a materially identical
 * proposal for the same (document, delegate, target, base revision) that
 * already committed AS AN ACCEPTED OPERATION (record_state 'committed'
 * AND status 'committed') is rejected with `duplicate_resolved_proposal`.
 * A committed rejected/withdrawn ruling never suppresses a later proposal:
 * the delegate may retry once the document is editable again. */
export interface DocumentOperationRepository {
  hasResolvedDuplicate(
    documentId: string,
    delegateId: string,
    operationHash: string,
    baseRevision: number,
  ): boolean;
}

/** Provider adapter port — implemented by packages/providers. */
export type ProviderPort = import('../../providers/src/index.js').ProviderAdapter;

// Types used by the interfaces above are part of the port surface.
export type {
  ActivityStatus,
  ActivityView,
  TraceNodeStatus,
  TraceNodeType,
  TraceNodeView,
} from '../../domain/src/activity.js';
export type { RunControlView, RunDesiredState, RunExecutionMode } from '../../domain/src/run-control.js';
