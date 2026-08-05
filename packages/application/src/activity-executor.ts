/**
 * Activity executor (revision directive §5.1, §13).
 *
 * Phase 3 scope: wraps engine execution in first-class activity entities —
 * attempt lifecycle, activity lifecycle, trace nodes, and deterministic
 * preallocation. Provider/tool orchestration migrates into this module in
 * phase 7; for now the engine calls it around its existing loops.
 */
import { HarnessDatabase, SqliteActivityRepository } from '../../persistence/src/index.js';
import { DeterministicIdGenerator } from '../../persistence/src/index.js';
import type { RunView } from '../../contracts/src/index.js';
import type { ActivityOutcomeType, TraceNodeStatus, TraceNodeType } from '../../domain/src/activity.js';
import type { PlannedActivity, ResolutionPlan } from '../../domain/src/resolution-plan.js';
import type { RuntimeEventService } from './runtime-event-service.js';

export interface AttemptContext {
  attemptId: string;
  runId: string;
  intendedStepSeq: number;
  phaseBefore: string;
  resolutionType: string;
  workerOwner: string;
  workerEpoch: number;
  firstStreamSeq: number;
}

export class ActivityExecutor {
  private readonly ids = new DeterministicIdGenerator();
  private readonly activities: SqliteActivityRepository;
  /** Per (activity, parent) ordinal counters for trace nodes. */
  private readonly nextOrdinal = new Map<string, number>();

  constructor(private readonly store: HarnessDatabase, private readonly spine: RuntimeEventService) {
    this.activities = new SqliteActivityRepository(store.db);
  }

  /** §12.1: attempt row, step_attempt.started, scheduled activities, events. */
  openAttempt(run: RunView, plan: ResolutionPlan, opts?: { workerOwner?: string }): AttemptContext {
    const workerEpoch = plan.workerEpoch;
    const workerOwner = opts?.workerOwner ?? 'engine'; // §16.2: fenced coordinator workers pass their lease owner
    const retryOf = workerEpoch > 1 ? this.latestAttemptId(run.id, plan.intendedStepSeq, workerEpoch) : null;
    const attemptId = this.ids.stepAttemptId(run.id, plan.intendedStepSeq, workerEpoch);
    const started = this.spine.emit({
      runId: run.id,
      eventType: 'step_attempt.started',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      stepAttemptId: attemptId,
      status: 'running',
      summary: `Step attempt ${plan.intendedStepSeq} started.`,
      payload: { attemptId, intendedStepSeq: plan.intendedStepSeq, phaseBefore: plan.phaseBefore, resolutionType: plan.resolutionType, workerEpoch, ...(retryOf ? { retryOfAttemptId: retryOf } : {}) },
    });
    this.store.db.prepare('INSERT INTO step_attempts(id,run_id,retry_of_attempt_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,first_stream_seq,last_stream_seq,started_at,finished_at,failure_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(attemptId, run.id, retryOf, plan.intendedStepSeq, plan.phaseBefore, plan.resolutionType, 'running', workerOwner, workerEpoch, started.streamSeq, null, started.occurredAt, null, null);
    if (workerOwner !== 'engine') {
      // §16.4: pause_after_step inspects the active attempt; the coordinator
      // clears it on cancel/commit via clearActiveAttempt.
      this.store.db.prepare('UPDATE run_control SET active_attempt_id=? WHERE run_id=? AND worker_owner=?').run(attemptId, run.id, workerOwner);
    }
    for (const activity of plan.activities) {
      this.store.db.prepare('INSERT INTO activities(id,run_id,step_attempt_id,committed_step_id,parent_activity_id,retry_of_activity_id,opportunity_id,actor_id,activity_type,trigger_type,trigger_ref,status,outcome_type,outcome_ref,summary,started_stream_seq,ended_stream_seq,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(activity.id, run.id, attemptId, null, null, null, activity.opportunityId ?? null, activity.actorId, activity.activityType, activity.triggerType, activity.triggerRef ?? null, 'scheduled', null, null, null, started.streamSeq, null, started.occurredAt, null);
      this.spine.emit({
        runId: run.id,
        eventType: 'activity.scheduled',
        authority: 'observational',
        visibility: 'omniscient',
        channel: 'ambient',
        stepAttemptId: attemptId,
        activityId: activity.id,
        ...(activity.actorId ? { actorId: activity.actorId } : {}),
        status: 'scheduled',
        summary: `${activity.activityType} scheduled.`,
        payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType, ...(activity.triggerRef ? { triggerRef: activity.triggerRef } : {}) },
      });
    }
    return { attemptId, runId: run.id, intendedStepSeq: plan.intendedStepSeq, phaseBefore: plan.phaseBefore, resolutionType: plan.resolutionType, workerOwner, workerEpoch, firstStreamSeq: started.streamSeq };
  }

  private latestAttemptId(runId: string, intendedStepSeq: number, workerEpoch: number): string | null {
    const row = this.store.db.prepare('SELECT id FROM step_attempts WHERE run_id=? AND intended_step_seq=? AND worker_epoch<? ORDER BY worker_epoch DESC LIMIT 1').get(runId, intendedStepSeq, workerEpoch) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /** §13: mark the activity running, create root + trigger trace nodes. */
  startActivity(ctx: AttemptContext, activity: PlannedActivity): void {
    this.guard(ctx);
    const started = this.spine.emit({
      runId: ctx.runId,
      eventType: 'activity.started',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'ambient',
      stepAttemptId: ctx.attemptId,
      activityId: activity.id,
      ...(activity.actorId ? { actorId: activity.actorId } : {}),
      status: 'running',
      summary: `${activity.activityType} started.`,
      payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType },
    });
    this.activities.updateStatus({ activityId: activity.id, status: 'running', completedAt: null, startedStreamSeq: started.streamSeq });
    const rootId = this.node(ctx, activity.id, null, 0, 'activity_root', 'running', activity.activityType, {});
    this.node(ctx, activity.id, rootId, 1, 'trigger', 'completed', activity.triggerType, { triggerRef: activity.triggerRef ?? null, opportunityId: activity.opportunityId ?? null });
    this.nextOrdinal.set(activity.id, 2);
  }

  /** A provider-invocation node under the activity root (§3.5). */
  invocationNode(ctx: AttemptContext, activityId: string, label: string, metadata: Record<string, unknown>): string {
    this.guard(ctx);
    const rootId = this.rootNodeId(activityId) ?? null;
    return this.node(ctx, activityId, rootId, this.takeOrdinal(ctx, activityId, rootId), 'provider_invocation', 'running', label, metadata);
  }

  /** A child node under an invocation node (tool call, context delivery...). */
  childNode(ctx: AttemptContext, activityId: string, parentNodeId: string, nodeType: TraceNodeType, label: string, metadata: Record<string, unknown>): string {
    this.guard(ctx);
    return this.node(ctx, activityId, parentNodeId, this.takeOrdinal(ctx, activityId, parentNodeId), nodeType, 'running', label, metadata);
  }

  completeNode(ctx: AttemptContext, nodeId: string, status: TraceNodeStatus, outputRef?: unknown): void {
    const node = this.store.db.prepare('SELECT activity_id,parent_node_id,node_type,revision,label FROM activity_trace_nodes WHERE id=?').get(nodeId) as { activity_id: string; parent_node_id: string | null; node_type: string; revision: number; label: string } | undefined;
    if (!node) return;
    const completed = this.spine.emit({
      runId: ctx.runId,
      eventType: 'trace.node_completed',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'trace',
      stepAttemptId: ctx.attemptId,
      activityId: node.activity_id,
      traceNodeId: nodeId,
      status,
      payload: { activityId: node.activity_id, nodeId, parentNodeId: node.parent_node_id, nodeType: node.node_type, revision: node.revision, status, label: node.label },
    });
    this.store.db.prepare('UPDATE activity_trace_nodes SET status=?,revision=revision+1,completed_at=?,output_ref_json=? WHERE id=?').run(status, completed.occurredAt, outputRef === undefined ? null : JSON.stringify(outputRef), nodeId);
  }

  /** §13.1 end: completed activity + outcome node + event. */
  completeActivity(ctx: AttemptContext, activity: PlannedActivity, outcome: { type: ActivityOutcomeType; ref?: string | null; summary: string }): void {
    this.guard(ctx);
    const completed = this.spine.emit({
      runId: ctx.runId,
      eventType: 'activity.completed',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'ambient',
      stepAttemptId: ctx.attemptId,
      activityId: activity.id,
      ...(activity.actorId ? { actorId: activity.actorId } : {}),
      status: 'completed',
      summary: outcome.summary,
      payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType, outcomeType: outcome.type, outcomeRef: outcome.ref ?? null },
    });
    this.activities.updateStatus({ activityId: activity.id, status: 'completed', completedAt: completed.occurredAt, endedStreamSeq: completed.streamSeq, outcomeType: outcome.type, outcomeRef: outcome.ref ?? null, summary: outcome.summary });
    const rootId = this.rootNodeId(activity.id);
    if (rootId) this.completeNode(ctx, rootId, 'completed');
    this.node(ctx, activity.id, rootId ?? null, this.takeOrdinal(ctx, activity.id, rootId ?? null), 'outcome', 'completed', outcome.type, { outcomeRef: outcome.ref ?? null });
  }

  /** Failed activity: failure node + event. */
  failActivity(ctx: AttemptContext, activity: PlannedActivity, error: Error): void {
    const failed = this.spine.emit({
      runId: ctx.runId,
      eventType: 'activity.failed',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'ambient',
      stepAttemptId: ctx.attemptId,
      activityId: activity.id,
      ...(activity.actorId ? { actorId: activity.actorId } : {}),
      status: 'failed',
      summary: error.message,
      payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType, error: { message: error.message } },
    });
    this.activities.updateStatus({ activityId: activity.id, status: 'failed', completedAt: failed.occurredAt, endedStreamSeq: failed.streamSeq, outcomeType: 'failure', outcomeRef: null, summary: error.message });
    const rootId = this.rootNodeId(activity.id);
    if (rootId) this.completeNode(ctx, rootId, 'failed');
    this.node(ctx, activity.id, rootId ?? null, this.takeOrdinal(ctx, activity.id, rootId ?? null), 'failure', 'failed', 'failure', { message: error.message });
  }

  /** §16.4 stop_now: settle activities as cancelled, mark the attempt cancelled, commit nothing. Traces are preserved (nodes were written per activity). */
  cancelAttempt(ctx: AttemptContext): void {
    const row = this.store.db.prepare('SELECT status FROM step_attempts WHERE id=?').get(ctx.attemptId) as { status: string } | undefined;
    if (!row || row.status !== 'running') return;
    const now = new Date().toISOString();
    this.store.db.prepare("UPDATE step_attempts SET status='cancelled',finished_at=? WHERE id=?").run(now, ctx.attemptId);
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
    const open = this.store.db.prepare("SELECT id,activity_type,actor_id,trigger_type FROM activities WHERE step_attempt_id=? AND status IN ('scheduled','running')").all(ctx.attemptId) as Array<{ id: string; activity_type: string; actor_id: string | null; trigger_type: string }>;
    for (const activity of open) {
      this.store.db.prepare("UPDATE activities SET status='cancelled',completed_at=? WHERE id=?").run(now, activity.id);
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
    this.store.db.prepare('UPDATE run_control SET active_attempt_id=NULL WHERE run_id=? AND active_attempt_id=?').run(ctx.runId, ctx.attemptId);
  }

  /** §12.6: attempt failed; every open activity failed. Records stay linked for recovery. */
  failAttempt(ctx: AttemptContext, error: Error): void {
    const failed = this.spine.emit({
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
    this.store.db.prepare('UPDATE step_attempts SET status=?,finished_at=?,failure_json=? WHERE id=?').run('failed', failed.occurredAt, JSON.stringify({ message: error.message }), ctx.attemptId);
    const open = this.store.db.prepare("SELECT id,activity_type,actor_id,trigger_type FROM activities WHERE step_attempt_id=? AND status IN ('scheduled','running','waiting') ORDER BY started_stream_seq").all(ctx.attemptId) as Array<{ id: string; activity_type: string; actor_id: string | null; trigger_type: string }>;
    for (const row of open) {
      this.store.db.prepare("UPDATE activities SET status='failed',completed_at=?,outcome_type='failure',summary=? WHERE id=?").run(failed.occurredAt, error.message, row.id);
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
  }

  /** System activities that were planned but never started (pure transitions). */
  completeSystemActivities(ctx: AttemptContext, plan: ResolutionPlan): void {
    for (const activity of plan.activities) {
      if (activity.triggerType !== 'system' && activity.triggerType !== 'context_compaction') continue;
      const row = this.store.db.prepare('SELECT status FROM activities WHERE id=?').get(activity.id) as { status: string } | undefined;
      if (row?.status !== 'scheduled') continue;
      this.startActivity(ctx, activity);
      this.completeActivity(ctx, activity, { type: 'observation', summary: `${activity.activityType} completed.` });
    }
  }

  private guard(ctx: AttemptContext): void {
    const status = this.activities.attemptState(ctx.attemptId);
    if (status !== 'running') throw new Error(`Attempt ${ctx.attemptId} is ${status ?? 'unknown'}; no further activity writes are allowed.`);
  }

  private rootNodeId(activityId: string): string | null {
    const row = this.store.db.prepare('SELECT id FROM activity_trace_nodes WHERE activity_id=? AND parent_node_id IS NULL LIMIT 1').get(activityId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  private takeOrdinal(ctx: AttemptContext, activityId: string, _parentNodeId: string | null): number {
    // Ordinals are unique per ACTIVITY, not per parent: trace node ids are
    // `trn_<activityId>_<ordinal>` and would collide across parents (the
    // trigger under the root and the first tool under an invocation both
    // take ordinal 1), silently dropping child nodes via INSERT OR IGNORE.
    const key = activityId;
    const next = this.nextOrdinal.get(key) ?? 1;
    this.nextOrdinal.set(key, next + 1);
    return next;
  }

  private node(ctx: AttemptContext, activityId: string, parentNodeId: string | null, ordinal: number, nodeType: TraceNodeType, status: TraceNodeStatus, label: string, metadata: Record<string, unknown>): string {
    const nodeId = this.ids.traceNodeId(activityId, ordinal);
    const added = this.spine.emit({
      runId: ctx.runId,
      eventType: 'trace.node_added',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'trace',
      stepAttemptId: ctx.attemptId,
      activityId,
      traceNodeId: nodeId,
      status,
      summary: label,
      payload: { activityId, nodeId, parentNodeId, nodeType, revision: 1, status, label },
    });
    this.store.db.prepare('INSERT OR IGNORE INTO activity_trace_nodes(id,run_id,activity_id,parent_node_id,ordinal,revision,node_type,status,label,summary,input_ref_json,output_ref_json,metadata_json,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(nodeId, ctx.runId, activityId, parentNodeId, ordinal, 1, nodeType, status, label, label, null, null, JSON.stringify(metadata), added.occurredAt, null);
    return nodeId;
  }
}
