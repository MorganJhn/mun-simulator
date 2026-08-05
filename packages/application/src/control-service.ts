/**
 * Control service (revision directive §16.4).
 *
 * Control actions are SHORT transactions that persist execution intent.
 * They never acquire the worker lease and never wait for simulation
 * completion — the coordinator reacts to the persisted intent.
 */
import { randomUUID } from 'node:crypto';
import type { HarnessDatabase } from '../../persistence/src/index.js';
import type { RunControlRepository } from '../../ports/src/index.js';
import type { ControlAction, RunControlView, RunExecutionMode } from '../../domain/src/run-control.js';
import type { RuntimeEventService } from './runtime-event-service.js';

/** Step types that terminate legacy `run_to_pause` (boundary execution mode). */
const NATURAL_BOUNDARY_STEPS = new Set([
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

  /** Delegate: refresh the worker lease expiry without changing ownership. */
  heartbeat(runId: string, owner: string, expiresAt: string): boolean {
    return this.repo.heartbeat(runId, owner, expiresAt);
  }

  /** Technical runtime event (e.g. technical.worker_acquired). */
  emit(runId: string, eventType: string, payload: Record<string, unknown>): void {
    this.spine.emit({ runId, eventType, authority: 'observational', visibility: 'system', channel: 'technical', payload });
  }

  isNaturalBoundary(runId: string): boolean {
    const row = this.store.db
      .prepare('SELECT type FROM resolution_steps WHERE run_id=? ORDER BY step_seq DESC LIMIT 1')
      .get(runId) as { type: string } | undefined;
    return NATURAL_BOUNDARY_STEPS.has(row?.type ?? '');
  }

  /** §16.4: apply a control action; short transaction, no lease, no waiting. */
  apply(runId: string, action: ControlAction, executionMode?: RunExecutionMode): void {
    const requestId = `ctl_${randomUUID()}`;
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
      case 'resume': {
        // §16.4: recovery first — abandon dead attempts, clear stale worker
        // fields. Full snapshot verification is the RecoveryService (Phase 8);
        // committed state is always the current state, so no restore needed.
        // Recovery is not a run command: leave the run paused so the
        // coordinator does not re-acquire the lease and resume executing.
        this.recover(runId);
        this.repo.update(runId, { desiredState: 'paused', pauseAfterStep: false });
        this.spine.controlRequested(runId, 'control.resume_requested', requestId);
        break;
      }
    }
  }

  /** Transition the run status to paused (no-op when already paused/completed/failed). */
  pauseRunStatus(runId: string): void {
    const run = this.store.getRun(runId);
    if (!run || run.status === 'paused' || run.status === 'completed' || run.status === 'failed') return;
    this.store.db.prepare("UPDATE runs SET status='paused',updated_at=? WHERE id=?").run(new Date().toISOString(), runId);
    this.spine.runStatusChanged(runId, run.status, 'paused');
  }

  /** Set the run status to running (no-op when already running). */
  runStatusRunning(runId: string): void {
    const run = this.store.getRun(runId);
    if (!run || run.status === 'running') return;
    this.store.db.prepare("UPDATE runs SET status='running',updated_at=? WHERE id=?").run(new Date().toISOString(), runId);
    this.spine.runStatusChanged(runId, run.status, 'running');
  }

  private recover(runId: string): void {
    const current = this.repo.get(runId);
    const activeId = current?.activeAttemptId ?? null;
    if (activeId && current) {
      const attempt = this.store.db
        .prepare('SELECT status,worker_owner FROM step_attempts WHERE id=?')
        .get(activeId) as { status: string; worker_owner: string } | undefined;
      const leaseAlive =
        current.workerOwner !== null && current.leaseExpiresAt !== null && Date.parse(current.leaseExpiresAt) > Date.now();
      if (attempt && attempt.status === 'running' && (!leaseAlive || current.workerOwner !== attempt.worker_owner)) {
        // Dead worker: abandon the attempt and its staged activities (§16.4, §18).
        this.store.db.prepare("UPDATE step_attempts SET status='abandoned',finished_at=? WHERE id=?").run(new Date().toISOString(), activeId);
        this.store.db.prepare("UPDATE activities SET status='abandoned' WHERE run_id=? AND step_attempt_id=?").run(runId, activeId);
        this.store.db.prepare("UPDATE invocations SET status='abandoned' WHERE run_id=? AND step_attempt_id=? AND status!='committed'").run(runId, activeId);
        // §18: preserved abandoned records — the attempt's staged transport
        // rows are marked abandoned, never deleted (inspectable, not authoritative).
        this.store.abandonAttemptRecords(runId, activeId);
        this.spine.emit({
          runId,
          eventType: 'step_attempt.abandoned',
          authority: 'observational',
          visibility: 'system',
          channel: 'technical',
          stepAttemptId: activeId,
          status: 'abandoned',
          summary: `Step attempt abandoned during recovery: worker lease expired.`,
          payload: { attemptId: activeId },
        });
      }
    }
    // Clear stale worker ownership + active attempt (§16.4 resume). The
    // worker_epoch is fencing-token HISTORY (incremented per acquisition);
    // resetting it to 0 would let the next acquisition reuse an epoch still
    // held by an abandoned attempt, violating the attempt epoch uniqueness.
    this.repo.update(runId, { activeAttemptId: null });
    this.repo.setWorker(runId, null, current?.workerEpoch ?? 0, null, null);
  }
}
