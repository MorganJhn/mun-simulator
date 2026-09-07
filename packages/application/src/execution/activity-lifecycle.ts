/**
 * §12.2: activity lifecycle — activity-key/activity resolution, start,
 * complete, fail, skip, and open-node settlement. Owns the per-plan
 * activity map and the activity-type→reason registry.
 * Extracted verbatim from ActivityExecutor (phase 7 split); behavior is
 * unchanged. Trace-node work delegates to TraceLifecycleService.
 */
import { HarnessDatabase, SqliteActivityRepository } from '../../../persistence/src/index.js';
import type { InvocationReason } from '../../../contracts/src/index.js';
import type { ActivityOutcomeType } from '../../../domain/src/activity.js';
import type { PlannedActivity } from '../../../domain/src/resolution-plan.js';
import type { RuntimeEventService } from '../runtime-event-service.js';
import type { AttemptContext } from './attempt-lifecycle.js';
import type { TraceLifecycleService } from './trace-lifecycle.js';

/** §12.2: activity lifecycle (keys, start/complete/fail/skip, open nodes). */
export class ActivityLifecycleService {
  readonly activityReason: Record<string, InvocationReason> = {
    research_assignment: 'preparation_research',
    preparation_finalization: 'preparation_finalize',
    pass_diplomatic_note: 'note_passing',
    coordinate_backroom_diplomacy: 'backroom_diplomacy',
    prepare_motion: 'motion_intent',
    cast_vote: 'procedural_vote',
    request_floor: 'floor_intent',
    deliver_speech: 'recognized_speech',
    listen_to_speech: 'listen_to_utterance',
    raise_point: 'formal_point',
    answer_point: 'answer_directed_point',
    deliberation_room_turn: 'substream_room_turn',
    administer_deliberation_room: 'substream_room_turn',
    request_cotw_floor: 'cotw_floor_intent',
    deliver_cotw_speech: 'cotw_speech',
    listen_to_cotw_speech: 'cotw_listen',
    present_draft_resolution: 'draft_resolution_presentation',
    ask_draft_resolution_question: 'draft_resolution_question',
    answer_draft_resolution_question: 'draft_resolution_answer',
    submit_roll_call: 'roll_call',
    request_gsl: 'gsl_request',
    deliver_gsl_speech: 'gsl_speech',
  };
  private activityByKey = new Map<string, PlannedActivity>();

  constructor(
    private readonly store: HarnessDatabase,
    private readonly spine: RuntimeEventService,
    private readonly repo: SqliteActivityRepository,
    private readonly trace: TraceLifecycleService,
    /** Attempt-state guard; invoked only at call time, after every service
     * in the facade is constructed. */
    private readonly guard: (ctx: AttemptContext) => void,
  ) {}

  activityKey(activity: PlannedActivity): string {
    const reason = this.activityReason[activity.activityType];
    return reason && activity.actorId ? `${activity.actorId}:${reason}` : 'system';
  }

  activityFor(delegateId: string, reason: InvocationReason): PlannedActivity {
    const activity = this.activityByKey.get(`${delegateId}:${reason}`);
    if (!activity) throw new Error(`No planned activity for ${delegateId}:${reason}`);
    return activity;
  }

  /** §12.1: (re)seed the plan's activity map when an attempt opens. */
  setActivities(activities: PlannedActivity[]): void {
    this.activityByKey = new Map(activities.map((activity) => [this.activityKey(activity), activity]));
  }

  /** The plan's activities (window responder-set derivation). */
  plannedActivities(): PlannedActivity[] {
    return [...this.activityByKey.values()];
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
    this.repo.updateStatus({ activityId: activity.id, status: 'running', completedAt: null, startedStreamSeq: started.streamSeq });
    const rootId = this.trace.node(ctx, activity.id, null, 0, 'activity_root', 'running', activity.activityType, {});
    this.trace.node(ctx, activity.id, rootId, 1, 'trigger', 'completed', activity.triggerType, { triggerRef: activity.triggerRef ?? null, opportunityId: activity.opportunityId ?? null });
    this.trace.primeOrdinals(activity.id);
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
    this.repo.updateStatus({ activityId: activity.id, status: 'completed', completedAt: completed.occurredAt, endedStreamSeq: completed.streamSeq, outcomeType: outcome.type, outcomeRef: outcome.ref ?? null, summary: outcome.summary });
    const rootId = this.trace.rootNodeId(activity.id);
    if (rootId) this.trace.completeNode(ctx, rootId, 'completed');
    this.trace.node(ctx, activity.id, rootId ?? null, this.trace.takeOrdinal(ctx, activity.id, rootId ?? null), 'outcome', 'completed', outcome.type, { outcomeRef: outcome.ref ?? null });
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
    this.repo.updateStatus({ activityId: activity.id, status: 'failed', completedAt: failed.occurredAt, endedStreamSeq: failed.streamSeq, outcomeType: 'failure', outcomeRef: null, summary: error.message });
    // §9.4: open tool/invocation/context nodes are failed, not left running.
    this.settleOpenNodes(ctx, activity.id, 'failed');
    const rootId = this.trace.rootNodeId(activity.id);
    if (rootId) this.trace.completeNode(ctx, rootId, 'failed');
    this.trace.node(ctx, activity.id, rootId ?? null, this.trace.takeOrdinal(ctx, activity.id, rootId ?? null), 'failure', 'failed', 'failure', { message: error.message });
  }

  /** §7.3: mark a planned activity skipped with a structured reason. */
  skipActivity(ctx: AttemptContext, activity: PlannedActivity, reason: 'procedure_not_applicable' | 'window_disabled' | 'time_expired' | 'actor_unavailable' | 'short_circuited' | 'context_exhausted'): void {
    const now = new Date().toISOString();
    // short_circuited is routine bookkeeping (hold commit ended the plan
    // early; the planner rebuilds these rows next step), so say that instead
    // of leaking the internal reason label into the activity feed.
    const summary = reason === 'short_circuited'
      ? `${activity.activityType} deferred — replanned next step.`
      : `${activity.activityType} skipped: ${reason}.`;
    this.repo.updateStatus({ activityId: activity.id, status: 'skipped', completedAt: now, endedStreamSeq: null, summary });
    this.spine.emit({
      runId: ctx.runId,
      eventType: 'activity.skipped',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'ambient',
      stepAttemptId: ctx.attemptId,
      activityId: activity.id,
      ...(activity.actorId ? { actorId: activity.actorId } : {}),
      status: 'skipped',
      summary,
      payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType, reason },
    });
  }

  /** §9.4: every open trace node of an activity reaches a terminal state. */
  settleOpenNodes(ctx: AttemptContext, activityId: string, status: 'failed' | 'cancelled' | 'abandoned'): void {
    for (const node of this.store.openTraceNodes(activityId)) {
      this.trace.completeNode(ctx, node.id, status, { settled: status });
    }
  }
}
