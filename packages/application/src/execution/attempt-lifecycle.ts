/**
 * §12.1: attempt lifecycle — the attempt context, the attempt row and
 * staged-record machinery, and terminal attempt transitions (cancel,
 * abandon, fail, commit-started, system-activity completion).
 * Extracted verbatim from ActivityExecutor (phase 7 split); behavior is
 * unchanged.
 */
import { HarnessDatabase, SqliteActivityRepository, DeterministicIdGenerator } from '../../../persistence/src/index.js';
import { sha256Canonical } from '../../../domain/src/canonical-json.js';
import { STOP_NOW_REASON, type AttemptExecutionContext } from '../execution.js';
import type { RuntimeEventService } from '../runtime-event-service.js';
import type { RunView } from '../../../contracts/src/index.js';
import type { ResolutionPlan } from '../../../domain/src/resolution-plan.js';
import type { ActivityLifecycleService } from './activity-lifecycle.js';
import type { ProposedTraceEvent } from '../../../domain/src/resolution-outcome.js';
import { StagedExecutionState } from './staged-state.js';

export interface AttemptContext extends AttemptExecutionContext {
  attemptId: string;
  runId: string;
  intendedStepSeq: number;
  phaseBefore: string;
  resolutionType: string;
  workerOwner: string;
  workerEpoch: number;
  firstStreamSeq: number;
  abortReason?: unknown;
  /** §8: the explicit staged execution state — mutation services ask this
   * one object for the effective current state and apply through it. */
  staged: StagedExecutionState;
  stagedEvents: ProposedTraceEvent[];
  dispose(): void;
}

/** §12.1: attempt row/staged-record machinery and terminal transitions. */
export class AttemptLifecycleService {
  private readonly ids = new DeterministicIdGenerator();

  constructor(
    private readonly store: HarnessDatabase,
    private readonly spine: RuntimeEventService,
    private readonly repo: SqliteActivityRepository,
    private readonly activityLifecycle: ActivityLifecycleService,
  ) {}

  /** §12.1: attempt row, step_attempt.started, scheduled activities, events.
   * Phase B (§11): `controlGate` (coordinator path) makes activation depend
   * on an ATOMIC control-row check inside the same transaction — a pause or
   * stop intent accepted between the loop's read and attempt activation
   * prevents the attempt from opening. Never a stale in-memory read. */
  openAttempt(run: RunView, plan: ResolutionPlan, opts?: { workerOwner?: string; signal?: AbortSignal; controlGate?: boolean }): AttemptContext {
    const workerEpoch = plan.workerEpoch;
    const workerOwner = opts?.workerOwner ?? `test-${this.ids.stepAttemptId(run.id, plan.intendedStepSeq, workerEpoch, plan.retryOrdinal)}`;
    const retryOf = this.latestAttemptId(run.id, plan.intendedStepSeq, workerEpoch);
    const attemptId = this.ids.stepAttemptId(run.id, plan.intendedStepSeq, workerEpoch, plan.retryOrdinal);
    const controller = new AbortController();
    const parent = opts?.signal;
    let removeParentAbort = () => {};
    if (parent) {
      const forward = () => { this.spine.emit({ runId: run.id, eventType: 'step_attempt.cancel_requested', authority: 'observational', visibility: 'system', channel: 'technical', stepAttemptId: attemptId, status: 'cancelling', summary: `Stop requested for step attempt ${plan.intendedStepSeq}.`, payload: { attemptId, intendedStepSeq: plan.intendedStepSeq, phaseBefore: plan.phaseBefore, resolutionType: plan.resolutionType, workerEpoch } }); controller.abort(STOP_NOW_REASON); };
      if (parent.aborted) forward(); else { parent.addEventListener('abort', forward, { once: true }); removeParentAbort = () => parent.removeEventListener('abort', forward); }
    }
    const context: AttemptContext = { attemptId, runId: run.id, intendedStepSeq: plan.intendedStepSeq, phaseBefore: plan.phaseBefore, resolutionType: plan.resolutionType, workerOwner, workerEpoch, firstStreamSeq: 0, signal: controller.signal, abort: (reason?: unknown) => { context.abortReason = reason; controller.abort(reason); }, deadlineAt: Date.now() + run.config.provider.opportunityTimeoutSeconds * 1000, staged: new StagedExecutionState(), stagedEvents: [], dispose: () => removeParentAbort() };
    this.store.transaction(() => {
      // Phase B (§11): the atomic activation gate — re-verify the durable
      // control row in the SAME transaction that opens the attempt. A
      // stop_now or pause_after_step accepted after this point is still
      // caught by the commit fence / loop re-read; one accepted before it
      // blocks activation outright.
      // §9.2: when a leased worker identity was passed, activation ALSO
      // verifies the authority — the worker must still own the live lease
      // (owner+epoch+expiry) and no other attempt may be active. A stale
      // worker is rejected here, before any provider work starts. Raw
      // engine/test seams (no workerOwner) stay governed by the commit
      // fence alone, as before.
      if (!this.store.controlPermitsAttemptOpening(run.id, opts?.controlGate ?? false, opts?.workerOwner !== undefined ? { owner: workerOwner, epoch: workerEpoch } : undefined)) {
        throw Object.assign(new Error(`Attempt activation blocked for run ${run.id}: the control row no longer permits execution.`), { code: 'attempt_opening_blocked' });
      }
      // §corrective S1: append the started event FIRST (its streamSeq seeds
      // the attempt row), but publish it only after insertAttempt — the live
      // projection's technical-notice moment FK-references step_attempts and
      // a listener folding the event mid-transaction must find the row.
      const started = this.spine.append({ runId: run.id, eventType: 'step_attempt.started', authority: 'observational', visibility: 'system', channel: 'technical', stepAttemptId: attemptId, status: 'running', summary: `Step attempt ${plan.intendedStepSeq} started.`, payload: { attemptId, intendedStepSeq: plan.intendedStepSeq, phaseBefore: plan.phaseBefore, resolutionType: plan.resolutionType, workerEpoch, ...(retryOf ? { retryOfAttemptId: retryOf } : {}) } });
      context.firstStreamSeq = started.streamSeq;
      this.store.insertAttempt(attemptId, run.id, retryOf, plan.intendedStepSeq, plan.phaseBefore, plan.resolutionType, 'running', workerOwner, workerEpoch, started.streamSeq, null, started.occurredAt, null, null, sha256Canonical(this.store.state(run.id)), plan.retryOrdinal);
      this.store.setActiveAttempt(run.id, attemptId, workerOwner);
      this.spine.publishStaged(started);
      for (const activity of plan.activities) { this.store.insertActivity(activity.id, run.id, attemptId, null, null, null, activity.opportunityId ?? null, activity.actorId, activity.activityType, activity.triggerType, activity.triggerRef ?? null, 'scheduled', null, null, null, started.streamSeq, null, started.occurredAt, null); this.spine.emit({ runId: run.id, eventType: 'activity.scheduled', authority: 'observational', visibility: 'omniscient', channel: 'ambient', stepAttemptId: attemptId, activityId: activity.id, ...(activity.actorId ? { actorId: activity.actorId } : {}), status: 'scheduled', summary: `${activity.activityType} scheduled.`, payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType, ...(activity.triggerRef ? { triggerRef: activity.triggerRef } : {}) } }); }
    });
    this.activityLifecycle.setActivities(plan.activities);
    return context;
  }

  private latestAttemptId(runId: string, intendedStepSeq: number, workerEpoch: number): string | null {
    return this.store.priorAttemptId(runId, intendedStepSeq, workerEpoch) ?? null;
  }

  /** §16.4 stop_now: settle activities as cancelled, mark the attempt cancelled, commit nothing. Traces are preserved (nodes were written per activity). */
  cancelAttempt(ctx: AttemptContext): void {
    const attempt = this.store.attemptStatus(ctx.attemptId);
    if (attempt?.status !== 'running') return;
    const now = new Date().toISOString();
    this.store.cancelAttempt(ctx.attemptId, now);
    // §6.1: abandon staged records BEFORE settling activities, so no
    // abandoned row can be relinked by a racing branch.
    this.store.abandonAttemptRecords(ctx.runId, ctx.attemptId);
    this.store.abandonAttemptInvocations(ctx.runId, ctx.attemptId);
    // §interrupt (§SIGINT): discard immediate observatory segments for this
    // attempt so incomplete streamed work never surfaces as if committed.
    // This is the rollback of the preparation observatory — the last
    // committed step remains authoritative, and the UI feed will not contain
    // ghost partial segments from the aborted attempt.
    try {
      this.store.preparation.discardSegmentsForAttempt(ctx.runId, ctx.attemptId);
      this.store.preparation.abandonRunningRound(ctx.runId);
      // Reset delegate live activity — an aborted provider loop left the
      // delegate in `thinking`/`executing`; `idle` is the safe quiescent
      // state for a rolled-back attempt so the next retry starts clean.
      const run = this.store.getRun(ctx.runId);
      if (run?.phase === 'preparation') {
        for (const delegate of this.store.delegates(ctx.runId)) {
          try { this.store.preparation.setDelegateActivity(ctx.runId, delegate.id, 'idle'); } catch {}
        }
      }
    } catch {}
    const open = this.store.openActivities(ctx.attemptId, ['scheduled', 'running', 'waiting']);
    for (const activity of open) {
      // §9.4/§9.6.3: open trace nodes are cancelled with the activity.
      this.activityLifecycle.settleOpenNodes(ctx, activity.id, 'cancelled');
      this.store.cancelActivity(activity.id, now);
      this.spine.emit({
        runId: ctx.runId,
        eventType: 'activity.cancelled',
        authority: 'observational',
        visibility: 'omniscient',
        channel: 'ambient',
        stepAttemptId: ctx.attemptId,
        activityId: activity.id,
        ...(activity.actor_id ? { actorId: activity.actor_id } : {}),
        status: 'cancelled',
        summary: `${activity.activity_type} cancelled by stop_now.`,
        payload: { activityId: activity.id, activityType: activity.activity_type, actorId: activity.actor_id, triggerType: activity.trigger_type },
      });
    }
    this.store.clearActiveAttempt(ctx.runId, ctx.attemptId);
    this.emitAbandonedArtifacts(ctx);
    // §6.1: the terminal lifecycle event is emitted LAST, after every
    // staged record is abandoned and every activity is settled.
    this.spine.emit({
      runId: ctx.runId,
      eventType: 'step_attempt.cancelled',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      stepAttemptId: ctx.attemptId,
      status: 'cancelled',
      summary: `Step attempt ${ctx.intendedStepSeq} cancelled by stop_now.`,
      payload: { attemptId: ctx.attemptId, intendedStepSeq: ctx.intendedStepSeq, phaseBefore: ctx.phaseBefore, resolutionType: ctx.resolutionType, workerEpoch: ctx.workerEpoch },
    });
  }

  /** §7.6/§4: a fenced attempt is abandoned — commit was rejected, the run
   * stays alive, and the current owner continues. Records stay linked. */
  abandonAttempt(ctx: AttemptContext, reason: string): void {
    const now = new Date().toISOString();
    // §9.4/§9.6.4: open trace nodes are abandoned with the attempt.
    for (const activity of this.store.openActivities(ctx.attemptId, ['scheduled','running','waiting'])) this.activityLifecycle.settleOpenNodes(ctx, activity.id, 'abandoned');
    this.store.abandonAttempt(ctx.attemptId, now);
    this.store.abandonAttemptRecords(ctx.runId, ctx.attemptId);
    this.store.abandonAttemptInvocations(ctx.runId, ctx.attemptId);
    this.store.clearActiveAttempt(ctx.runId, ctx.attemptId);
    this.emitAbandonedArtifacts(ctx);
    this.spine.emit({
      runId: ctx.runId,
      eventType: 'step_attempt.abandoned',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      stepAttemptId: ctx.attemptId,
      status: 'abandoned',
      summary: `Step attempt ${ctx.intendedStepSeq} abandoned: ${reason}.`,
      payload: { attemptId: ctx.attemptId, intendedStepSeq: ctx.intendedStepSeq, phaseBefore: ctx.phaseBefore, resolutionType: ctx.resolutionType, workerEpoch: ctx.workerEpoch, reason },
    });
  }

  /** §12.6: attempt failed; every open activity failed. Records stay linked for recovery. */
  failAttempt(ctx: AttemptContext, error: Error): void {
    const now = new Date().toISOString();
    this.store.failAttempt(ctx.attemptId, now, JSON.stringify({ message: error.message }));
    // §6.1: abandon staged records BEFORE settling activities, so no
    // abandoned row can be relinked by a racing branch.
    this.store.abandonAttemptRecords(ctx.runId, ctx.attemptId);
    this.store.abandonAttemptInvocations(ctx.runId, ctx.attemptId);
    // §6.1: never-started scheduled activities settle as CANCELLED; only
    // branches that were already running when the attempt failed are failed.
    const scheduled = this.store.openActivities(ctx.attemptId, ['scheduled']);
    for (const row of scheduled) {
      this.store.cancelActivity(row.id, now);
      this.spine.emit({
        runId: ctx.runId,
        eventType: 'activity.cancelled',
        authority: 'observational',
        visibility: 'omniscient',
        channel: 'ambient',
        stepAttemptId: ctx.attemptId,
        activityId: row.id,
        ...(row.actor_id ? { actorId: row.actor_id } : {}),
        status: 'cancelled',
        summary: `${row.activity_type} cancelled; the attempt failed before it started.`,
        payload: { activityId: row.id, activityType: row.activity_type, actorId: row.actor_id, triggerType: row.trigger_type },
      });
    }
    const open = this.store.openActivities(ctx.attemptId, ['running', 'waiting']);
    for (const row of open) {
      this.activityLifecycle.settleOpenNodes(ctx, row.id, 'failed');
      this.store.failActivity(row.id, now, error.message);
      this.spine.emit({
        runId: ctx.runId,
        eventType: 'activity.failed',
        authority: 'observational',
        visibility: 'omniscient',
        channel: 'ambient',
        stepAttemptId: ctx.attemptId,
        activityId: row.id,
        ...(row.actor_id ? { actorId: row.actor_id } : {}),
        status: 'failed',
        summary: error.message,
        payload: { activityId: row.id, activityType: row.activity_type, actorId: row.actor_id, triggerType: row.trigger_type, error: { message: error.message } },
      });
    }
    this.store.clearActiveAttempt(ctx.runId, ctx.attemptId);
    this.emitAbandonedArtifacts(ctx);
    // §6.1: the terminal lifecycle event is emitted LAST, after every
    // staged record is abandoned and every activity is settled.
    this.spine.emit({
      runId: ctx.runId,
      eventType: 'step_attempt.failed',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      stepAttemptId: ctx.attemptId,
      status: 'failed',
      summary: error.message,
      payload: { attemptId: ctx.attemptId, intendedStepSeq: ctx.intendedStepSeq, phaseBefore: ctx.phaseBefore, resolutionType: ctx.resolutionType, workerEpoch: ctx.workerEpoch, error: { message: error.message } },
    });
  }

  /** System activities that were planned but never started (pure transitions). */
  completeSystemActivities(ctx: AttemptContext, plan: ResolutionPlan): void {
    for (const activity of plan.activities) {
      const rowStatus = this.store.activityStatus(activity.id);
      if (rowStatus !== 'scheduled') continue;
      // §Phase-7: chair-command activities are pure system rulings — planned
      // by the Chair service, never started by a delegate loop.
      if (activity.triggerType !== 'system' && activity.triggerType !== 'context_compaction' && activity.triggerType !== 'chair_command') {
        // Planned delegate work this commit never executed (a hold commit
        // short-circuited the plan): skip it so preflight never fences on
        // the attempt's own unstarted rows.
        this.activityLifecycle.skipActivity(ctx, activity, 'short_circuited');
        continue;
      }
      this.activityLifecycle.startActivity(ctx, activity);
      this.activityLifecycle.completeActivity(ctx, activity, { type: 'observation', summary: `${activity.activityType} completed.` });
    }
  }

  /** §8.4: the commit phase begins (observational, before the transaction). */
  emitCommitStarted(runId: string, ctx: AttemptContext): void {
    this.spine.emit({
      runId,
      eventType: 'step_attempt.commit_started',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      stepAttemptId: ctx.attemptId,
      status: 'committing',
      summary: `Step attempt ${ctx.intendedStepSeq} is committing.`,
      payload: { attemptId: ctx.attemptId, intendedStepSeq: ctx.intendedStepSeq, phaseBefore: ctx.phaseBefore, resolutionType: ctx.resolutionType, workerEpoch: ctx.workerEpoch },
    });
  }

  /** §8.3: staged memory writes of a terminalized attempt are abandoned. */
  private emitAbandonedArtifacts(ctx: AttemptContext): void {
    for (const write of ctx.staged.memoryWrites) {
      this.spine.emit({
        runId: ctx.runId,
        eventType: 'artifact.write_abandoned',
        authority: 'observational',
        visibility: 'system',
        channel: 'technical',
        stepAttemptId: ctx.attemptId,
        status: 'abandoned',
        summary: `${write.kind} write abandoned for ${write.delegateId}.`,
        payload: { kind: write.kind, delegateId: write.delegateId, attemptId: ctx.attemptId, codePoints: write.codePoints },
      });
    }
  }

  /** §12.1: no further activity/trace writes after a terminal attempt state. */
  guard(ctx: AttemptContext): void {
    const status = this.repo.attemptState(ctx.attemptId);
    if (status !== 'running') throw new Error(`Attempt ${ctx.attemptId} is ${status ?? 'unknown'}; no further activity writes are allowed.`);
  }
}
