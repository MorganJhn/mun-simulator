/**
 * Recovery service (remediation addendum §2).
 *
 * Recovery inspects one consistent snapshot and decides, never blindly
 * clears: a live worker is rejected (`run_worker_alive`, HTTP 409), a dead
 * worker's attempt is abandoned transactionally, and a failed run is
 * transitioned to paused with its failure fields cleared. Events are emitted
 * only after the recovery transaction commits.
 */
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

  /** §2.2: inspect run, control, attempt, and lease in one read transaction. */
  decide(runId: string, now = new Date()): RecoveryDecision {
    return this.store.transaction(() => {
      const run = this.store.getRun(runId);
      if (!run) throw Object.assign(new Error(`Run ${runId} not found.`), { code: 'run_not_found' });
      const control = this.repo.get(runId);
      const activeAttemptId = control?.activeAttemptId ?? null;
      if (!activeAttemptId) return { kind: 'no_recovery_needed', reason: 'no_active_attempt' };
      const attempt = this.store.attemptStatus(activeAttemptId);
      if (!attempt || attempt.status !== 'running') {
        return { kind: 'no_recovery_needed', reason: attempt ? `attempt_${attempt.status}` : 'attempt_missing' };
      }
      const owner = control!.workerOwner;
      const epoch = control!.workerEpoch;
      const leaseExpiresAt = control!.leaseExpiresAt;
      const leaseAlive = owner !== null && leaseExpiresAt !== null && Date.parse(leaseExpiresAt) > now.getTime();
      if (leaseAlive && owner === attempt.worker_owner && epoch === attempt.worker_epoch) {
        return { kind: 'reject_live_worker', attemptId: activeAttemptId, owner, epoch, leaseExpiresAt };
      }
      if (owner === null) {
        return { kind: 'recover_dead_worker', attemptId: activeAttemptId, owner: '', epoch, reason: 'missing_worker' };
      }
      if (owner !== attempt.worker_owner) {
        return { kind: 'recover_dead_worker', attemptId: activeAttemptId, owner, epoch, reason: 'owner_mismatch' };
      }
      return { kind: 'recover_dead_worker', attemptId: activeAttemptId, owner, epoch, reason: 'lease_expired' };
    });
  }

  /**
   * §2.3-§2.5: apply the recovery decision. Throws `run_worker_alive` (409)
   * when a live worker holds the lease, `run_completed` (409) for completed
   * runs, and `recovery_conflict` when state changed between decide and apply.
   */
  recover(runId: string, now = new Date()): { decision: RecoveryDecision; statusChanged: boolean } {
    const decision = this.decide(runId, now);
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error(`Run ${runId} not found.`), { code: 'run_not_found' });
    if (run.status === 'completed') {
      throw Object.assign(new Error(`Run ${runId} is completed and cannot be recovered.`), { code: RUN_COMPLETED });
    }
    if (decision.kind === 'reject_live_worker') {
      throw Object.assign(
        new Error(`A live worker (${decision.owner}, epoch ${decision.epoch}) still holds the lease for run ${runId}.`),
        { code: RUN_WORKER_ALIVE },
      );
    }
    if (decision.kind === 'no_recovery_needed') {
      // §2.5: a failed run must not remain failed after a resume/recovery
      // command. Clear failure fields, transition to paused, and do NOT
      // start execution — the user must issue play_next or start_auto.
      if (run.status === 'failed') {
        this.store.transaction(() => {
          this.store.clearRunFailure(runId);
          this.store.markRunPaused(runId);
          this.repo.update(runId, { desiredState: 'paused', pauseAfterStep: false, stopRequested: false, remainingStepBudget: null });
        });
        this.spine.runStatusChanged(runId, 'failed', 'paused');
        return { decision, statusChanged: true };
      }
      return { decision, statusChanged: false };
    }
    // recover_dead_worker: one transaction (§2.4), events after commit.
    let statusChanged = false;
    const finishedAt = now.toISOString();
    this.store.transaction(() => {
      const control = this.repo.get(runId);
      if (!control || control.activeAttemptId !== decision.attemptId) {
        throw Object.assign(new Error('Recovery raced with a new active attempt.'), { code: RECOVERY_CONFLICT });
      }
      if (control.workerOwner !== decision.owner || control.workerEpoch !== decision.epoch) {
        throw Object.assign(new Error('Worker ownership changed during recovery.'), { code: RECOVERY_CONFLICT });
      }
      const attempt = this.store.attemptStatus(decision.attemptId);
      if (!attempt || attempt.status !== 'running') {
        throw Object.assign(new Error('The attempt is no longer running.'), { code: RECOVERY_CONFLICT });
      }
      this.store.abandonAttempt(decision.attemptId, finishedAt);
      this.store.abandonAttemptActivities(runId, decision.attemptId);
      this.store.abandonAttemptTraceNodes(runId, decision.attemptId);
      this.store.abandonAttemptInvocations(runId, decision.attemptId);
      this.store.abandonAttemptRecords(runId, decision.attemptId);
      this.repo.update(runId, { activeAttemptId: null });
      // §2.4 step 10: retain the fencing epoch as historical monotonic state.
      this.repo.setWorker(runId, null, decision.epoch, null, null);
      const runNow = this.store.getRun(runId);
      if (runNow && runNow.status === 'failed') {
        this.store.clearRunFailure(runId);
        this.store.markRunPaused(runId);
        statusChanged = true;
      }
      this.repo.update(runId, { desiredState: 'paused', pauseAfterStep: false, stopRequested: false, remainingStepBudget: null });
    });
    // §2.4 step 14: emit recovery lifecycle events after commit.
    this.spine.emit({
      runId,
      eventType: 'technical.recovery_started',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      summary: 'Recovery started for a dead worker.',
      payload: { attemptId: decision.attemptId, reason: decision.reason },
    });
    this.spine.emit({
      runId,
      eventType: 'step_attempt.abandoned',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      stepAttemptId: decision.attemptId,
      status: 'abandoned',
      summary: `Step attempt abandoned during recovery: ${decision.reason.replaceAll('_', ' ')}.`,
      payload: { attemptId: decision.attemptId, reason: decision.reason },
    });
    if (statusChanged) this.spine.runStatusChanged(runId, 'failed', 'paused');
    this.spine.emit({
      runId,
      eventType: 'technical.recovery_completed',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      summary: 'Recovery completed; worker fields cleared.',
      payload: { attemptId: decision.attemptId, reason: decision.reason, statusChanged },
    });
    return { decision, statusChanged };
  }
}
