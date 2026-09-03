/**
 * Recovery service (remediation addendum §2).
 *
 * Recovery inspects one consistent snapshot and decides, never blindly
 * clears: a live worker is rejected (`run_worker_alive`, HTTP 409), a dead
 * worker's attempt is abandoned transactionally, and a failed run is
 * transitioned to paused with its failure fields cleared. Events are emitted
 * only after the recovery transaction commits.
 */
import { NotFoundError, appError } from './errors.js';
import type { HarnessDatabase } from '../../persistence/src/index.js';
import type { RunControlRepository } from '../../ports/src/index.js';
import type { RecoveryDecision } from '../../domain/src/recovery.js';
import type { RuntimeEventService } from './runtime-event-service.js';

export const RUN_WORKER_ALIVE = 'run_worker_alive';
export const RUN_COMPLETED = 'run_completed';
export const RECOVERY_CONFLICT = 'recovery_conflict';

export class RecoveryService {
  constructor(
    private readonly store: HarnessDatabase,
    private readonly spine: RuntimeEventService,
    private readonly repo: RunControlRepository,
  ) {}

  /** Read a consistent recovery snapshot. Lease liveness is checked before the attempt pointer. */
  decide(runId: string, now = new Date()): RecoveryDecision {
    return this.store.transaction(() => {
      const run = this.store.getRun(runId);
      if (!run) throw new NotFoundError(`Run ${runId} not found.`, 'run_not_found');
      if (run.status === 'completed') throw appError('Completed runs are immutable.', RUN_COMPLETED);
      const control = this.repo.get(runId);
      if (!control) throw new NotFoundError(`Run control ${runId} not found.`, 'run_not_found');
      const live = control.workerOwner !== null && control.leaseExpiresAt !== null && Date.parse(control.leaseExpiresAt) > now.getTime();
      if (live) return { kind: 'reject_live_worker', owner: control.workerOwner!, epoch: control.workerEpoch, leaseExpiresAt: control.leaseExpiresAt! };
      const active = control.activeAttemptId;
      if (!active) return { kind: 'pause_only' };
      const attempt = this.store.attemptRow(runId, active);
      if (!attempt) return { kind: 'clear_stale_control', activeAttemptId: active, reason: 'attempt_missing' };
      if (attempt.status !== 'running') return { kind: 'clear_stale_control', activeAttemptId: active, reason: 'attempt_terminal' };
      const reason = control.workerOwner === null ? 'missing_worker' : control.workerOwner !== attempt.worker_owner ? 'owner_mismatch' : control.workerEpoch !== attempt.worker_epoch ? 'epoch_mismatch' : 'lease_expired';
      return { kind: 'abandon_running_attempt', attemptId: active, reason };
    });
  }

  /** Decide and apply under one transaction; all successful recovery converges to paused. */
  recover(runId: string, now = new Date()): { decision: RecoveryDecision; statusChanged: boolean } {
    let result: { decision: RecoveryDecision; statusChanged: boolean; priorStatus: string; abandonedActivities: string[] } | undefined;
    this.store.transaction(() => {
      const run = this.store.getRun(runId);
      if (!run) throw new NotFoundError(`Run ${runId} not found.`, 'run_not_found');
      if (run.status === 'completed') throw appError(`Run ${runId} is completed and cannot be recovered.`, RUN_COMPLETED);
      const control = this.repo.get(runId);
      if (!control) throw new NotFoundError(`Run control ${runId} not found.`, 'run_not_found');
      const leaseAlive = control.workerOwner !== null && control.leaseExpiresAt !== null && Date.parse(control.leaseExpiresAt) > now.getTime();
      if (leaseAlive) throw appError(`A live worker (${control.workerOwner}, epoch ${control.workerEpoch}) still holds the lease for run ${runId}.`, RUN_WORKER_ALIVE);
      const activeAttemptId = control.activeAttemptId;
      const attempt = activeAttemptId ? this.store.attemptRow(runId, activeAttemptId) : undefined;
      let decision: RecoveryDecision;
      if (!activeAttemptId) decision = { kind: 'pause_only' };
      else if (!attempt) decision = { kind: 'clear_stale_control', activeAttemptId, reason: 'attempt_missing' };
      else if (attempt.status !== 'running') decision = { kind: 'clear_stale_control', activeAttemptId, reason: 'attempt_terminal' };
      else {
        const reason = control.workerOwner === null ? 'missing_worker' : control.workerOwner !== attempt.worker_owner ? 'owner_mismatch' : control.workerEpoch !== attempt.worker_epoch ? 'epoch_mismatch' : 'lease_expired';
        decision = { kind: 'abandon_running_attempt', attemptId: activeAttemptId, reason };
      }
      const finishedAt = now.toISOString();
      const abandonedActivities: string[] = decision.kind === 'abandon_running_attempt' ? this.store.openActivities(decision.attemptId, ['scheduled', 'running', 'waiting']).map((item) => item.id) : [];
      if (decision.kind === 'abandon_running_attempt') {
        // Phase-4: attempt row + staged children + active pointer settle
        // through the ONE canonical path (recovery reason persisted
        // alongside the status); activities/trace keep their own settlement.
        this.store.settleAttempt(runId, decision.attemptId, 'abandoned', { reason: decision.reason, finishedAt });
        this.store.abandonAttemptActivities(runId, decision.attemptId);
        this.store.abandonAttemptTraceNodes(runId, decision.attemptId);
      }
      this.repo.update(runId, { activeAttemptId: null, desiredState: 'paused', pauseAfterStep: false, stopRequested: false, remainingStepBudget: null });
      this.repo.setWorker(runId, null, control.workerEpoch, null, null);
      const statusChanged = run.status !== 'paused';
      if (run.status === 'failed') this.store.clearRunFailure(runId);
      if (statusChanged) this.store.markRunPaused(runId);
      result = { decision, statusChanged, priorStatus: run.status, abandonedActivities };
    });
    if (result!.statusChanged) this.spine.runStatusChanged(runId, result!.priorStatus, 'paused');
    for (const activityId of result!.abandonedActivities) this.spine.emit({ runId, eventType: 'activity.abandoned', authority: 'observational', visibility: 'system', channel: 'ambient', activityId, status: 'abandoned', summary: 'Activity abandoned during worker recovery.', payload: { activityId, reason: result!.decision.kind === 'abandon_running_attempt' ? result!.decision.reason : 'worker_dead' } });
    if (result!.decision.kind === 'abandon_running_attempt') this.spine.emit({ runId, eventType: 'step_attempt.abandoned', authority: 'observational', visibility: 'system', channel: 'technical', stepAttemptId: result!.decision.attemptId, status: 'abandoned', summary: 'Step attempt abandoned during recovery.', payload: { attemptId: result!.decision.attemptId, reason: result!.decision.reason } });
    this.spine.emit({ runId, eventType: 'technical.recovery_completed', authority: 'observational', visibility: 'system', channel: 'technical', payload: { decision: result!.decision.kind } });
    return result!;
  }
}
