/**
 * Run coordinator (revision directive §16.1-§16.2, §16.4).
 *
 * One loop per run (single-flight). The loop owns the run_control lease,
 * heartbeats every `heartbeatMs`, and advances the simulation while
 * desired_state is running. `stop_now` aborts the in-flight attempt; the
 * abort is observed at the commit point, so no shared state is committed.
 */
import { randomUUID } from 'node:crypto';
import type { HarnessDatabase } from '../../persistence/src/index.js';
import type { WorkerLeaseRepository } from '../../ports/src/index.js';
import type { RunControlView } from '../../domain/src/run-control.js';
import type { ControlService } from './control-service.js';
import { LEASE_LOST_REASON, STOP_NOW_REASON } from './execution.js';

export type AdvanceOptions = {
  workerOwner?: string;
  workerEpoch?: number;
  signal?: AbortSignal;
  /** Phase B (§11): atomically re-verify the control row before attempt
   * activation (coordinator path only). */
  controlGate?: boolean;
};

export type AdvanceStep = (runId: string, opts?: AdvanceOptions) => Promise<unknown>;

export interface CoordinatorOptions {
  leaseTtlMs?: number;
  heartbeatMs?: number;
}

const DEFAULT_LEASE_TTL_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 5_000;

export class RunCoordinator {
  private readonly loops = new Map<string, Promise<void>>();
  private readonly signals = new Map<string, AbortController>();
  private readonly idleWaiters = new Map<string, Array<() => void>>();
  private readonly lastResults = new Map<string, unknown>();

  constructor(
    private readonly store: HarnessDatabase,
    private readonly control: ControlService,
    private readonly leases: WorkerLeaseRepository,
    private readonly advance: AdvanceStep,
    private readonly opts: CoordinatorOptions = {},
  ) {}

  /** §16.1: at most one loop per run; start one when desired_state is running. */
  ensureRunning(runId: string): void {
    if (this.loops.has(runId)) return;
    const control = this.control.view(runId);
    if (!control || control.desiredState !== 'running') return;
    const loop = this.runLoop(runId).finally(() => {
      this.loops.delete(runId);
      for (const waiter of this.idleWaiters.get(runId) ?? []) waiter();
      this.idleWaiters.delete(runId);
    });
    void loop.catch(() => undefined);
    this.loops.set(runId, loop);
  }

  /** Resolve once the run's loop (if any) is idle — i.e. the run is paused/completed. */
  async waitForIdle(runId: string): Promise<void> {
    const loop = this.loops.get(runId);
    if (!loop) return;
    await new Promise<void>((resolve) => {
      const waiters = this.idleWaiters.get(runId) ?? [];
      waiters.push(resolve);
      this.idleWaiters.set(runId, waiters);
    });
    await loop;
  }

  lastResult(runId: string): unknown {
    return this.lastResults.get(runId);
  }

  /** §16.4 stop_now: signal the active attempt; the loop performs cleanup. */
  requestStop(runId: string): void {
    this.signals.get(runId)?.abort();
  }

  private async runLoop(runId: string): Promise<void> {
    // §16.2 worker acquisition: transactional, rejects unexpired owners,
    // increments worker_epoch, sets owner/expiry/heartbeat, emits
    // technical.worker_acquired. Owner must fit the contract's OpaqueId cap
    // (128 chars) — runId is omitted because leases are per-run rows already.
    const owner = ['coordinator', String(process.pid), randomUUID(), randomUUID()].join('-');
    const ttlMs = this.opts.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    const lease = this.leases.acquire({ runId, owner, ttlMs, now: new Date().toISOString() });
    if (!lease.ok) return;
    const epoch = lease.epoch;
    this.control.emit(runId, 'technical.worker_acquired', { owner, epoch, expiresAt: lease.expiresAt });
    const signal = new AbortController();
    this.signals.set(runId, signal);
    const heartbeat = setInterval(() => {
      // §10.2: a failed heartbeat is a CAS loss (lease taken over by another
      // worker). Do NOT ignore it: emit one technical.lease_lost event if
      // still possible, abort the local AbortController with the stable
      // LEASE_LOST reason, and stop scheduling new work. The attempt
      // lifecycle classifies the aborted attempt as fenced/lease-lost; the
      // commit-time durable fence still prevents any mutation.
      const beat = this.control.heartbeat(runId, owner, epoch, new Date(Date.now() + ttlMs).toISOString());
      if (!beat.ok) {
        clearInterval(heartbeat);
        clearInterval(stopPoll);
        try {
          this.control.emit(runId, 'technical.lease_lost', { owner, epoch, reason: beat.reason });
        } catch {
          // emitting may itself be impossible (db closed) — abort regardless
        }
        if (!signal.signal.aborted) signal.abort(LEASE_LOST_REASON);
        return;
      }
    }, this.opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
    // §interrupt: remote stop_now poll at 200ms — a stop_now accepted by
    // ANOTHER process (which cannot abort this process's AbortController via
    // requestStop) is observed here within 200ms, not at the 5s heartbeat
    // cadence. The commit-time durable fence remains the correctness
    // guarantee; this poll is the responsiveness optimization for remote
    // SIGINT. One single-row read per 200ms; no lease heartbeat.
    const stopPoll = setInterval(() => {
      try {
        const view = this.control.view(runId);
        if (view?.stopRequested && !signal.signal.aborted) {
          this.control.emit(runId, 'technical.stop_polled', { owner, epoch, expiresAt: view.leaseExpiresAt ?? null });
          signal.abort(STOP_NOW_REASON);
        }
      } catch {}
    }, 200);
    try {
      const initial = this.control.view(runId);
      // §corrective revision C: run status is LIFECYCLE, not mode — a
      // manual attempt is a real attempt; runs.status=running while it
      // executes and pauses at the checkpoint like any other mode.
      // runStatusRunning is a no-op when already running.
      if (initial) this.control.runStatusRunning(runId);
      // Fence circuit breaker: a deterministically fencing step would
      // otherwise retry forever with no backoff. Park paused instead.
      let fencedStreak = 0;
      while (true) {
        const control = this.control.view(runId);
        if (!control || control.desiredState !== 'running') break;
        if (control.stopRequested) {
          signal.abort();
          await this.pauseAndClearStop(runId, control);
          break;
        }
        if (control.remainingStepBudget !== null && control.remainingStepBudget <= 0) {
          await this.pause(runId, control);
          break;
        }
        if (control.pauseAfterStep) {
          await this.pause(runId, control);
          break;
        }
        // Fencing: verify the lease is still ours before opening an attempt.
        if (!this.leases.verify({ runId, owner, epoch, now: new Date().toISOString() })) break;
        const run = this.store.getRun(runId);
        if (!run || run.status === 'completed' || run.status === 'failed') {
          this.control.pauseControl(runId);
          break;
        }
        // Phase B (§11): controlGate makes attempt activation re-verify the
        // durable control row atomically — a pause/stop intent accepted
        // after this loop read cannot race an unwanted attempt open.
        const result = await this.advance(runId, { workerOwner: owner, workerEpoch: epoch, signal: signal.signal, controlGate: true });
        this.lastResults.set(runId, result);
        const after = this.control.view(runId);
        if (!after) break;
        const outcome = typeof result === 'object' && result !== null ? (result as { outcome?: string }).outcome : undefined;
        if (outcome === 'fenced') {
          fencedStreak += 1;
          if (fencedStreak >= 10) {
            this.control.emit(runId, 'technical.fence_breaker_tripped', { consecutiveFences: fencedStreak });
            await this.pause(runId, after);
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 1000));
          continue;
        }
        fencedStreak = 0;
        const committed = typeof result === 'object' && result !== null && (result as { outcome?: string }).outcome === 'committed';
        if (committed && after.remainingStepBudget !== null) {
          this.control.update(runId, { remainingStepBudget: Math.max(0, after.remainingStepBudget - 1) });
        }
        // §remediation 7.2: a deferred step — a human-controlled delegate is
        // waiting on a submission. Pause the run; the submission wakes it.
        if (typeof result === 'object' && result !== null && (result as { outcome?: string }).outcome === 'deferred') {
          await this.pause(runId, after);
          break;
        }
        // §hold: a step cannot run at a session boundary until the operator
        // issues a Journey action (continue/complete/voting-slate/rollback) —
        // the engine already restored paused; stop the loop.
        if (typeof result === 'object' && result !== null && (result as { outcome?: string }).outcome === 'paused') {
          await this.pause(runId, after);
          break;
        }
        // stop_now observed mid-step: the abort was checked at the commit
        // point (attempt cancelled, nothing committed). Clear the stop flag
        // and pause on the latest checkpoint.
        if (after.stopRequested) {
          await this.pauseAndClearStop(runId, after);
          break;
        }
        const runAfter = this.store.getRun(runId);
        if (runAfter?.status === 'paused') {
          this.control.pauseControl(runId);
          break;
        }
        if (runAfter?.status === 'completed' || runAfter?.status === 'failed') {
          this.control.pauseControl(runId);
          break;
        }
        if (after.pauseAfterStep) {
          await this.pause(runId, after);
          break;
        }
        if (after.remainingStepBudget !== null && after.remainingStepBudget <= 1) {
          await this.pause(runId, after);
          break;
        }
        if (after.executionMode === 'boundary' && this.control.isNaturalBoundary(runId)) {
          // §roll-call-gsl Task 3: roll_call.closed, roll_call.opened, gsl.opened, gsl.threshold_reached, gsl.awaiting_speakers are natural boundaries (see ControlService.NON_SESSION_BOUNDARY_STEPS)
          await this.pause(runId, after);
          break;
        }
      }
    } finally {
      clearInterval(heartbeat);
      clearInterval(stopPoll);
      this.signals.delete(runId);
      // (retries); release with the CURRENT epoch while we still own it.
      const current = this.control.view(runId);
      if (current && current.workerOwner === owner) this.leases.release(runId, owner, current.workerEpoch);
    }
  }

  /** §16.4 pause: desired_state=paused, pause_after_step=0, run.status=paused.
   * §corrective revision C: pauseRunStatus is unconditional (no-op when
   * already paused/terminal) — manual attempts pause on the checkpoint too. */
  private async pause(runId: string, _control: RunControlView): Promise<void> {
    this.control.pauseControl(runId);
    this.control.pauseRunStatus(runId);
  }

  /** §16.4 stop_now: clear stop flag + pause the run on the latest checkpoint. */
  private async pauseAndClearStop(runId: string, _control: RunControlView): Promise<void> {
    this.control.update(runId, { stopRequested: false, desiredState: 'paused' });
    this.control.pauseRunStatus(runId);
  }
}
