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
  /** §remediation 7.5: derived — set when the run is waiting on human
   * delegate input (an open all_required participation window). */
  blockingReason?: 'awaiting_delegate_input' | null;
}

/** Persisted run statuses (§16.5); 'stopping' added to RunStatus. */
export type ExtendedRunStatus = RunStatus | 'stopping';
