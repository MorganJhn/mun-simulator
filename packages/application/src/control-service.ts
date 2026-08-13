/**
 * Control service (revision directive §16.4).
 *
 * Control actions are SHORT transactions that persist execution intent.
 * They never acquire the worker lease and never wait for simulation
 * completion — the coordinator reacts to the persisted intent.
 */
import { NotFoundError, ValidationError, appError } from './errors.js';
import { randomUUID } from 'node:crypto';
import type { HarnessDatabase } from '../../persistence/src/index.js';
import type { RunControlRepository, HeartbeatResult } from '../../ports/src/index.js';
import type { ControlAction, RunControlView, RunExecutionMode } from '../../domain/src/run-control.js';
import type { RuntimeEventService } from './runtime-event-service.js';
import { RecoveryService, RUN_COMPLETED } from './recovery-service.js';
import { hasSessionHandler, sessionHandlerFor } from './session-registry.js';

/** §audit CTRL-04 (§14): NON-session procedural boundaries — the small
 * domain predicate used when no session is active. While a session IS
 * active, `isNaturalBoundary` delegates to the session's own handler so
 * `run boundary` means the same thing per session kind that the handlers
 * assert (moderated/unmoderated: floor_window|closing; COTW: floor_window|
 * closing; presentation: question_window|closing). */
const NON_SESSION_BOUNDARY_STEPS = new Set([
  'preparation.completed',
  'motion.ordered',
  'caucus.fallback',
  'motion.ballot_closed',
  'listener_batch.completed',
  'session.compacted',
  'caucus.no_speakers',
  'caucus.time_expired',
  'run.completed',
]);

export class ControlService {
  constructor(
    private readonly store: HarnessDatabase,
    private readonly spine: RuntimeEventService,
    private readonly repo: RunControlRepository,
    private readonly recovery: RecoveryService,
    /** Phase E: the deferred-wake gate — true only when every required
     * human response for the run's open windows is present. Injected so the
     * control layer never re-derives participation state. */
    private readonly deferredWakeAllowed?: (runId: string) => boolean,
  ) {}

  view(runId: string): RunControlView | undefined {
    return this.repo.get(runId);
  }

  /** Delegate: patch the persistent control row (bumps control_revision). */
  update(runId: string, patch: Parameters<RunControlRepository['update']>[1]): void {
    this.repo.update(runId, patch);
  }

  /** Delegate: pause desired_state and clear the pause-after-step flag. */
  pauseControl(runId: string): void {
    const current = this.repo.get(runId);
    if (!current) return;
    if (current.desiredState !== 'paused' || current.pauseAfterStep) {
      this.repo.update(runId, { desiredState: 'paused', pauseAfterStep: false });
    }
  }

  /** Delegate: refresh the worker lease expiry without changing ownership.
   * §10.1: typed result — a CAS failure means the lease was lost to another
   * worker; the caller MUST abort local work. */
  heartbeat(runId: string, owner: string, epoch: number, expiresAt: string): HeartbeatResult {
    return this.repo.heartbeat(runId, owner, epoch, expiresAt);
  }

  /** Technical runtime event (e.g. technical.worker_acquired). */
  emit(runId: string, eventType: string, payload: Record<string, unknown>): void {
    this.spine.emit({ runId, eventType, authority: 'observational', visibility: 'system', channel: 'technical', payload });
  }

  isNaturalBoundary(runId: string): boolean {
    const state = this.store.state(runId) as { activeSession?: { kind: string; stage?: string } | null } | undefined;
    const session = state?.activeSession;
    if (session && typeof session.kind === 'string' && hasSessionHandler(session.kind as Parameters<typeof sessionHandlerFor>[0])) {
      // The active session's own handler is the single source of truth for
      // session boundaries — never a separate hard-coded step-type list.
      return sessionHandlerFor(session.kind as Parameters<typeof sessionHandlerFor>[0]).isNaturalBoundary(session as never);
    }
    return NON_SESSION_BOUNDARY_STEPS.has(this.store.lastStepType(runId) ?? '');
  }

  /** §16.4: apply a control action; short transaction, no lease, no waiting. */
  apply(runId: string, action: ControlAction, executionMode?: RunExecutionMode): void {
    const requestId = `ctl_${randomUUID()}`;
    // §3.3: executionMode is only meaningful for start_auto.
    if (executionMode !== undefined && action !== 'start_auto') {
      throw new ValidationError('executionMode is only valid with start_auto.', 'invalid_request');
    }
    // §2.6: a completed run is immutable — every mutating control is rejected.
    const run = this.store.getRun(runId);
    if (!run) throw new NotFoundError(`Run ${runId} not found.`, 'run_not_found');
    if (run.status === 'completed') {
      throw appError(`Run ${runId} is completed and cannot accept control actions.`, RUN_COMPLETED);
    }
    switch (action) {
      case 'play_next': {
        this.repo.update(runId, { desiredState: 'running', executionMode: 'manual', remainingStepBudget: 1, pauseAfterStep: false, stopRequested: false });
        this.spine.controlRequested(runId, 'control.play_next_requested', requestId);
        break;
      }
      case 'start_auto': {
        this.repo.update(runId, { desiredState: 'running', executionMode: executionMode ?? 'continuous', remainingStepBudget: null, pauseAfterStep: false, stopRequested: false });
        this.spine.controlRequested(runId, 'control.auto_start_requested', requestId);
        break;
      }
      case 'pause_after_step': {
        const current = this.repo.get(runId);
        if (current?.activeAttemptId) {
          // An attempt is settling: let it commit, pause before the next one.
          this.repo.update(runId, { pauseAfterStep: true });
        } else {
          // No active attempt: transition directly to paused and clear the flag.
          this.repo.update(runId, { desiredState: 'paused', pauseAfterStep: false });
          this.pauseRunStatus(runId);
        }
        this.spine.controlRequested(runId, 'control.pause_after_step_requested', requestId);
        break;
      }
      case 'stop_now': {
        this.repo.update(runId, { stopRequested: true, desiredState: 'paused' });
        this.spine.controlRequested(runId, 'control.stop_requested', requestId);
        break;
      }
      // §16: recovery (a failed/stale run back to quiescent); execution is
      // start_auto/play_next — the control verb is named for what it does.
      case 'recover': {
        // §2: recovery decides — a live worker is rejected (run_worker_alive),
        // a dead worker's attempt is abandoned transactionally, a failed run
        // becomes paused. Recovery never starts execution; the user issues
        // play_next or start_auto afterward.
        this.recovery.recover(runId);
        this.repo.update(runId, { desiredState: 'paused', pauseAfterStep: false, stopRequested: false });
        this.spine.controlRequested(runId, 'control.resume_requested', requestId);
        break;
      }
      case 'continue_deferred': {
        // Phase E (§29.4/§30-§32): INTERNAL deferred-wake transition — never
        // exposed on the public API schema. Wakes a run paused on a deferred
        // participation window once every required human response is present,
        // PRESERVING the prior execution mode and remaining step budget
        // (only desired_state flips). Idempotent: an already-running run is
        // left untouched, and a stop_now remains authoritative (a stopped
        // run is never woken by a submission).
        if (this.deferredWakeAllowed === undefined) {
          throw new ValidationError('Deferred wake is unavailable for this application.', 'invalid_request');
        }
        const current = this.repo.get(runId);
        if (!current || current.desiredState === 'running' || current.stopRequested) break;
        if (!this.deferredWakeAllowed(runId)) break;
        this.repo.update(runId, { desiredState: 'running' });
        this.spine.controlRequested(runId, 'control.continue_deferred_requested', requestId);
        break;
      }
    }
  }

  continueDelegate(runId: string): void {
    const current = this.repo.get(runId);
    if (!current || current.desiredState === 'running' || current.stopRequested) return;
    this.repo.update(runId, { desiredState: 'running' });
    this.spine.controlRequested(runId, 'control.continue_delegate_requested', randomUUID());
  }

  /** Transition the run status to paused (no-op when already paused/completed/failed). */
  pauseRunStatus(runId: string): void {
    const run = this.store.getRun(runId);
    if (!run || run.status === 'paused' || run.status === 'completed' || run.status === 'failed') return;
    this.store.markRunPaused(runId);
    this.spine.runStatusChanged(runId, run.status, 'paused');
  }

  /** Set the run status to running (no-op when already running). */
  runStatusRunning(runId: string): void {
    const run = this.store.getRun(runId);
    if (!run || run.status === 'running') return;
    this.store.markRunRunning(runId);
    this.spine.runStatusChanged(runId, run.status, 'running');
  }
}
