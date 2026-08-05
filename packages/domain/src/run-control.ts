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
}

/** Persisted run statuses (§16.5); 'stopping' added to RunStatus. */
export type ExtendedRunStatus = RunStatus | 'stopping';
