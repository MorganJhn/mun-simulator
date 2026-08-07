/**
 * Run control domain model (revision directive §16, §6.7).
 *
 * Execution intent is persistent, not a long-running HTTP command.
 */
import type { RunStatus } from '../../contracts/src/index.js';

export type RunDesiredState = 'paused' | 'running';
/** 'boundary': legacy run_to_pause — continuous until a natural boundary step. */
export type RunExecutionMode = 'manual' | 'continuous' | 'boundary';

export type ControlAction = 'play_next' | 'start_auto' | 'pause_after_step' | 'stop_now' | 'resume';

/** §3.3: v2 control request with an explicit auto-run mode. */
export interface ControlRequest {
  action: ControlAction;
  /** Only valid with start_auto: continuous (default) or boundary. */
  executionMode?: 'continuous' | 'boundary';
}

export interface RunControlView {
  runId: string;
  desiredState: RunDesiredState;
  executionMode: RunExecutionMode;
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
  /** §audit CTRL-02 (§12): derived — set when the run is waiting on human
   * delegate input. NEVER inferred from settlement policy; derived from the
   * authoritative deferred-execution predicate: an open window with an open
   * opportunity for a human/assisted-controlled delegate who has not
   * responded. */
  blockingReason?: 'awaiting_delegate_input' | null;
  /** §audit CTRL-02: the first-class blocking state (full shape). */
  blockingState?: RunBlockingState;
}

/** §audit CTRL-02 (§12): the authoritative read-model representation of why
 * a run is waiting. Persisted windows + open opportunities + effective
 * controller types — never a settlement-policy heuristic. */
export type RunBlockingState =
  | { kind: 'none' }
  | {
      kind: 'awaiting_delegate_input';
      attemptId: string | null;
      windowId: string;
      delegateIds: string[];
      actionKind: string;
    };

/** Persisted run statuses (§16.5); 'stopping' added to RunStatus. */
export type ExtendedRunStatus = RunStatus | 'stopping';
