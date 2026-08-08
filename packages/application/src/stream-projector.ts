/**
 * Committee stream projector (revision directive §11).
 *
 * Consumes runtime events in order and materializes them into stable
 * `stream_moments`. Every moment update bumps revision by exactly one;
 * applying an event is idempotent per stream sequence, so replaying an
 * event already folded into a moment is a no-op.
 */
import { HarnessDatabase, SqliteStreamMomentRepository, DeterministicIdGenerator } from '../../persistence/src/index.js';
import type { RuntimeEvent } from '../../domain/src/runtime-event.js';
import type { StreamMoment, StreamMomentHierarchyLevel, StreamMomentKind, StreamMomentStatus } from '../../domain/src/stream-moment.js';
import type { RuntimeEventService } from './runtime-event-service.js';

const PROJECTOR_NAME = 'committee-stream-v1';
// §10.6: bumping this forces a rebuild of existing projections (stored
// version mismatch is detected in syncTo and rebuilt before serving).
// §audit STREAM-02: v3 — listener clusters derive counts from per-activity
// statuses, never additive counters.
// §remediation S2/S3: v4 — the projection carries omniscient activity
// moments (live operator work before commit) and proceeding display
// payloads; existing v3 projections rebuild automatically.
const PROJECTION_VERSION = 4;

export interface MomentDelta {
  /** Moment created by this event. */
  created?: string;
  /** Moment updated by this event. */
  updated?: string;
}

interface ClusterMetadata {
  triggerRef: string;
  activityType: string;
  stepAttemptId: string;
  listenerActivityIds: string[];
  listenerActorIds: string[];
  /** §audit STREAM-02: current status per listener activity — counts derive
   * from these states, so a cluster can never stay 'running' after every
   * listener terminated (additive runningCount could). */
  listenerStatuses: Record<string, string>;
}

export class CommitteeStreamProjector {
  private readonly moments: SqliteStreamMomentRepository;
  private readonly ids = new DeterministicIdGenerator();

  constructor(private readonly store: HarnessDatabase, private readonly spine: RuntimeEventService) {
    this.moments = new SqliteStreamMomentRepository(store.db);
  }

  latestProjectedSeq(runId: string): number {
    return this.moments.getProjectionState(runId, PROJECTOR_NAME)?.lastStreamSeq ?? 0;
  }

  /** The projection generation currently active for a run (0 before any rebuild). */
  private generation(runId: string): number {
    return this.moments.getProjectionState(runId, PROJECTOR_NAME)?.projectionGeneration ?? 0;
  }

  /** §10.5: every moment write carries the active generation — live writes
   * after a rebuild inherit the generation the rebuild allocated. */
  private write(moment: StreamMoment): void {
    this.moments.upsert(moment, this.generation(moment.runId));
  }

  /** Read one materialized moment (for SSE payloads). */
  moment(momentId: string): StreamMoment | undefined { return this.moments.get(momentId); }

  /** Apply every stored event up to `upto` (inclusive) that is not projected yet. */
  syncTo(runId: string, upto: number): number {
    // §10.6: a stored projection version that differs from the runtime version
    // must not continue from its old offset — rebuild before serving.
    const state = this.moments.getProjectionState(runId, PROJECTOR_NAME);
    if (state && state.projectionVersion !== PROJECTION_VERSION) {
      this.rebuild(runId);
    }
    const from = this.latestProjectedSeq(runId) + 1;
    if (from > upto) return 0;
    const events = this.spine.store.list(runId, from - 1, upto - from + 1);
    let applied = 0;
    this.store.transaction(() => {
      for (const event of events) {
        this.apply(event);
        this.moments.setProjectionState(runId, PROJECTOR_NAME, PROJECTION_VERSION, event.streamSeq);
        applied += 1;
      }
    });
    return applied;
  }

  /** Apply one event (used by the live SSE handler) and report what it changed.
   * §corrective post-9afd2cc §15: a later event is NEVER materialized before
   * missing lower durable history. Repair the gap first (syncTo), or fail
   * without materializing the later event. */
  applyForSse(event: RuntimeEvent): MomentDelta {
    // §10.7: while a rebuild holds the lease, drop live application — the
    // rebuild folds every event up to its snapshot, and any event past it is
    // picked up by the next syncTo/applyForSse from the advanced offset.
    if (this.moments.isRebuilding(event.runId, PROJECTOR_NAME)) return {};

    const projected = this.latestProjectedSeq(event.runId);

    // Already-projected replay: apply() is idempotent and returns the delta.
    if (event.streamSeq <= projected) {
      return this.apply(event);
    }

    // Do not materialize N ahead of missing durable history.
    if (event.streamSeq > projected + 1) {
      this.syncTo(event.runId, event.streamSeq - 1);
    }

    const afterRepair = this.latestProjectedSeq(event.runId);

    if (event.streamSeq !== afterRepair + 1) {
      throw new Error(
        `Projection gap remains for ${event.runId}: projected ${afterRepair}, received ${event.streamSeq}.`,
      );
    }

    let delta: MomentDelta = {};

    this.store.transaction(() => {
      delta = this.apply(event);
      this.moments.setProjectionState(
        event.runId,
        PROJECTOR_NAME,
        PROJECTION_VERSION,
        event.streamSeq,
      );
    });

    return delta;
  }

  /**
   * §10.8.1: report what an already-projected event changed (idempotent
   * replay is a no-op, but the delta is still reported so incremental pages
   * never skip an event that touched a moment).
   */
  deltaFor(event: RuntimeEvent): MomentDelta {
    return this.apply(event);
  }

  /** §11.3/§10.7: wipe the projection for one run and replay the whole stream. */
  rebuild(runId: string): { appliedEvents: number; lastStreamSeq: number; projectionVersion: number; alreadyInProgress: boolean } {
    // §10.7: the claim (lease + next generation), wipe, replay, offset
    // advance, and release are ONE transaction — no observable interval with
    // rebuild_in_progress set while old moments still exist.
    let alreadyInProgress = false;
    let applied = 0;
    let latest = 0;
    this.store.transaction(() => {
      alreadyInProgress = !this.moments.claimRebuild(runId, PROJECTOR_NAME);
      if (alreadyInProgress) return; // a competing rebuild owns the lease.
      this.moments.deleteForRun(runId);
      // §corrective S1: explicit reset path — the CAS state advancement must
      // not block a rebuild from re-anchoring the offset at 0.
      this.moments.resetProjectionState(runId, PROJECTOR_NAME, PROJECTION_VERSION, 0);
      latest = this.spine.latestSeq(runId);
      const events = this.spine.store.list(runId, 0, latest);
      for (const event of events) {
        this.apply(event);
        this.moments.setProjectionState(runId, PROJECTOR_NAME, PROJECTION_VERSION, event.streamSeq);
        applied += 1;
      }
      this.moments.releaseRebuild(runId, PROJECTOR_NAME);
    });
    if (alreadyInProgress) {
      return { appliedEvents: 0, lastStreamSeq: this.spine.latestSeq(runId), projectionVersion: PROJECTION_VERSION, alreadyInProgress: true };
    }
    this.spine.emit({
      runId,
      eventType: 'technical.projection_rebuilt',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      status: 'completed',
      summary: `Stream projection rebuilt for ${runId}.`,
      payload: { moments: applied, latestStreamSeq: latest, projectionVersion: PROJECTION_VERSION },
    });
    return { appliedEvents: applied, lastStreamSeq: latest, projectionVersion: PROJECTION_VERSION, alreadyInProgress: false };
  }

  private apply(event: RuntimeEvent): MomentDelta {
    return this.applyInner(event);
  }

  private applyInner(event: RuntimeEvent): MomentDelta {
    // §remediation S2/S3: the projection is the OPERATOR proceedings stream.
    // Public/system events carry the public narrative; activity lifecycle
    // events (omniscient) materialize as operator-only ambient moments so
    // the operator sees live work before any step commits. The view filter
    // (listPage publicOnly) and the SSE emit filter keep omniscient moments
    // away from public viewers. Delegate-private content never materializes.
    if (event.visibility === 'delegate_private') return {};
    switch (event.eventType) {
      // §audit STREAM-01 (superseded by §remediation S3): activity lifecycle
      // (scheduled/started/completed/failed/cancelled) is emitted with
      // omniscient visibility and projects as operator ambient activity;
      // public viewers never receive these moments.
      case 'activity.scheduled': return this.activityMoment(event, 'scheduled');
      case 'activity.started': return this.activityMoment(event, 'running');
      case 'activity.waiting': return this.activityMoment(event, 'waiting');
      case 'activity.completed': return this.activityMoment(event, 'completed');
      case 'activity.failed': return this.activityMoment(event, 'failed');
      case 'activity.cancelled':
      case 'activity.skipped':
      case 'activity.abandoned': return this.activityMoment(event, 'cancelled');
      case 'proceeding.public_event_committed': return this.publicProceeding(event);
      case 'proceeding.step_committed': return this.stepBoundary(event);
      case 'run.status_changed': return this.controlNotice(event);
      case 'control.play_next_requested':
      case 'control.auto_start_requested':
      case 'control.pause_after_step_requested':
      case 'control.stop_now_requested':
      case 'control.resume_requested': return this.controlNotice(event);
      case 'step_attempt.started': return this.attemptNotice(event, 'running');
      case 'step_attempt.committed': return this.attemptNotice(event, 'completed');
      case 'step_attempt.failed': return this.attemptNotice(event, 'failed');
      case 'step_attempt.cancelled':
      case 'step_attempt.abandoned': return this.attemptNotice(event, 'cancelled');
      default:
        return {};
    }
  }

  private id(runId: string, kind: string, source: string): string {
    return this.ids.streamMomentId(runId, kind, source);
  }

  private stepSeqOfAttempt(runId: string, attemptId: string | undefined): number | null {
    if (!attemptId) return null;
    return this.store.attemptStepSeq(attemptId, runId) ?? null;
  }

  private stepSeqOfStep(runId: string, stepId: string | undefined): number | null {
    if (!stepId) return null;
    return this.store.stepSeqById(runId, stepId) ?? null;
  }

  /** §11.1 activity lifecycle. Listeners project into one cluster moment. */
  private activityMoment(event: RuntimeEvent, status: StreamMomentStatus): MomentDelta {
    if (!event.activityId) return {};
    const payload = event.payload as { activityType?: string; actorId?: string | null; triggerRef?: string; triggerType?: string; ordinal?: number };
    const activityType = payload.activityType ?? 'activity';
    if (activityType === 'listen_to_speech') return this.listenerCluster(event, status);
    const momentId = this.id(event.runId, 'activity', event.activityId);
    const existing = this.moments.get(momentId);
    if (existing && existing.lastStreamSeq >= event.streamSeq) {
      // §10.8.1: idempotent replay writes nothing but still reports the delta
      // it originally produced, so incremental pages never skip an event.
      return existing.firstStreamSeq === event.streamSeq && existing.lastStreamSeq === event.streamSeq ? { created: momentId } : { updated: momentId };
    }
    const stepSeq = this.stepSeqOfAttempt(event.runId, event.stepAttemptId);
    if (existing) {
      const updated = this.withRevision(existing, {
        status,
        lastStreamSeq: event.streamSeq,
        ...(status === 'completed' || status === 'failed' || status === 'cancelled' ? { completedAt: event.occurredAt } : {}),
        ...(event.summary ? { summary: event.summary } : {}),
      });
      updated.metadata = { ...updated.metadata, stepSeq };
      this.write(updated);
      return { updated: momentId };
    }
    const moment: StreamMoment = {
      id: momentId,
      runId: event.runId,
      firstStreamSeq: event.streamSeq,
      lastStreamSeq: event.streamSeq,
      revision: 1,
      projectionVersion: PROJECTION_VERSION,
      kind: 'activity',
      hierarchyLevel: this.hierarchyFor(activityType, payload.actorId ?? null),
      visibility: event.visibility,
      activityId: event.activityId,
      ...(event.stepAttemptId ? { stepAttemptId: event.stepAttemptId } : {}),
      ...(event.actorId ? { actorId: event.actorId } : {}),
      status,
      title: activityType,
      ...(event.summary ? { summary: event.summary } : {}),
      metadata: {
        activityType,
        triggerType: payload.triggerType ?? null,
        ...(payload.triggerRef ? { triggerRef: payload.triggerRef } : {}),
        ...(payload.ordinal !== undefined ? { ordinal: payload.ordinal } : {}),
        stepSeq,
      },
      startedAt: event.occurredAt,
      ...(status === 'completed' || status === 'failed' || status === 'cancelled' ? { completedAt: event.occurredAt } : {}),
    };
    this.write(moment);
    return { created: momentId };
  }

  /** §11.1 listener cluster: one moment per (run, attempt, trigger, type). */
  private listenerCluster(event: RuntimeEvent, status: StreamMomentStatus): MomentDelta {
    const payload = event.payload as { activityType?: string; triggerRef?: string; actorId?: string | null };
    const triggerRef = payload.triggerRef ?? '';
    const attemptId = event.stepAttemptId ?? '';
    const momentId = this.id(event.runId, 'listener_cluster', `${attemptId}:${triggerRef}`);
    const existing = this.moments.get(momentId);
    if (existing && existing.lastStreamSeq >= event.streamSeq) {
      // §10.8.1: idempotent replay writes nothing but still reports the delta
      // it originally produced, so incremental pages never skip an event.
      return existing.firstStreamSeq === event.streamSeq && existing.lastStreamSeq === event.streamSeq ? { created: momentId } : { updated: momentId };
    }
    const stepSeq = this.stepSeqOfAttempt(event.runId, event.stepAttemptId);
    const metadata = existing ? (existing.metadata as unknown as ClusterMetadata) : { triggerRef, activityType: payload.activityType ?? 'listen_to_speech', stepAttemptId: attemptId, listenerActivityIds: [] as string[], listenerActorIds: [] as string[], listenerStatuses: {} };
    // §audit STREAM-02: legacy clusters (pre-v3 metadata) migrate their
    // counters to per-activity statuses from the durable activities table —
    // never a stale additive counter carried forward.
    if (metadata.listenerStatuses === undefined || typeof metadata.listenerStatuses !== 'object') {
      metadata.listenerStatuses = {};
      if (metadata.listenerActivityIds.length > 0) {
        for (const row of this.store.activityStatuses(metadata.listenerActivityIds)) metadata.listenerStatuses[row.id] = row.status;
      }
      const legacy = metadata as unknown as Record<string, unknown>;
      delete legacy.completedCount;
      delete legacy.failedCount;
      delete legacy.runningCount;
    }
    (metadata as ClusterMetadata & { stepSeq?: number | null }).stepSeq = stepSeq;
    if (event.activityId && !metadata.listenerActivityIds.includes(event.activityId)) metadata.listenerActivityIds.push(event.activityId);
    if (event.actorId && !metadata.listenerActorIds.includes(event.actorId)) metadata.listenerActorIds.push(event.actorId);
    // §audit STREAM-02: per-activity state replaces additive counters.
    if (event.activityId) metadata.listenerStatuses[event.activityId] = status;
    let runningCount = 0;
    let failedCount = 0;
    for (const activityStatus of Object.values(metadata.listenerStatuses)) {
      if (activityStatus === 'scheduled' || activityStatus === 'running' || activityStatus === 'waiting') runningCount += 1;
      else if (activityStatus === 'failed' || activityStatus === 'cancelled' || activityStatus === 'abandoned') failedCount += 1;
    }
    const clusterStatus: StreamMomentStatus = runningCount > 0 ? 'running' : failedCount > 0 ? 'failed' : 'completed';
    if (existing) {
      const updated = this.withRevision(existing, {
        status: clusterStatus,
        lastStreamSeq: event.streamSeq,
        ...(clusterStatus === 'completed' || clusterStatus === 'failed' ? { completedAt: event.occurredAt } : {}),
        summary: `${metadata.listenerActivityIds.length} listener(s)`,
      });
      updated.metadata = metadata as unknown as Record<string, unknown>;
      this.write(updated);
      return { updated: momentId };
    }
    const moment: StreamMoment = {
      id: momentId,
      runId: event.runId,
      firstStreamSeq: event.streamSeq,
      lastStreamSeq: event.streamSeq,
      revision: 1,
      projectionVersion: PROJECTION_VERSION,
      kind: 'listener_cluster',
      hierarchyLevel: 'primary',
      visibility: event.visibility,
      ...(event.activityId ? { activityId: event.activityId } : {}),
      ...(event.stepAttemptId ? { stepAttemptId: event.stepAttemptId } : {}),
      ...(event.actorId ? { actorId: event.actorId } : {}),
      status: clusterStatus,
      title: 'Listener cluster',
      summary: `${metadata.listenerActivityIds.length} listener(s)`,
      metadata: metadata as unknown as Record<string, unknown>,
      startedAt: event.occurredAt,
      ...(clusterStatus === 'completed' || clusterStatus === 'failed' ? { completedAt: event.occurredAt } : {}),
    };
    this.write(moment);
    return { created: momentId };
  }

  /** §11.1 public proceeding: one moment per committed public event. */
  private publicProceeding(event: RuntimeEvent): MomentDelta {
    const payload = event.payload as { domainEventId?: string; type?: string };
    // §Phase-6: draft-resolution presentation and question exchanges are
    // their own moment kinds (one selected question + answer = one bundle).
    if (payload.type === 'document.presentation_committed' || payload.type === 'document.presentation_absent') return this.presentationMoment(event);
    if (payload.type === 'document.question_selected' || payload.type === 'document.question_answered' || payload.type === 'document.question_unanswered') return this.questionExchangeMoment(event);
    const domainEventId = payload.domainEventId ?? '';
    const momentId = this.id(event.runId, 'proceeding', domainEventId || event.id);
    const existing = this.moments.get(momentId);
    if (existing && existing.lastStreamSeq >= event.streamSeq) {
      // §10.8.1: idempotent replay writes nothing but still reports the delta
      // it originally produced, so incremental pages never skip an event.
      return existing.firstStreamSeq === event.streamSeq && existing.lastStreamSeq === event.streamSeq ? { created: momentId } : { updated: momentId };
    }
    const stepSeq = this.stepSeqOfStep(event.runId, event.committedStepId);
    // §remediation S2: the projection carries the committed public event's
    // display payload so the operator proceedings view renders from moments
    // (no full-history event fetch on the default screen). The payload is
    // nested under `payload` (plus the flat meta fields) — the view-model
    // reconstruction reads metadata.payload for the event's domain fields.
    const displayMetadata = { ...event.payload, payload: event.payload, domainEventId, stepSeq, eventId: event.id, occurredAt: event.occurredAt, actorId: event.actorId ?? null };
    if (existing) {
      const updated = this.withRevision(existing, { lastStreamSeq: event.streamSeq });
      updated.metadata = { ...updated.metadata, ...displayMetadata };
      this.write(updated);
      return { updated: momentId };
    }
    const prominent = payload.type === 'speech.delivered';
    const moment: StreamMoment = {
      id: momentId,
      runId: event.runId,
      firstStreamSeq: event.streamSeq,
      lastStreamSeq: event.streamSeq,
      revision: 1,
      projectionVersion: PROJECTION_VERSION,
      kind: 'proceeding',
      hierarchyLevel: prominent ? 'primary' : 'secondary',
      visibility: 'public',
      ...(event.committedStepId ? { committedStepId: event.committedStepId } : {}),
      ...(event.actorId ? { actorId: event.actorId } : {}),
      status: 'completed',
      title: event.summary ?? payload.type ?? 'Proceeding',
      metadata: displayMetadata as unknown as Record<string, unknown>,
      startedAt: event.occurredAt,
      completedAt: event.occurredAt,
    };
    this.write(moment);
    return { created: momentId };
  }

  /** §11.1 step commit: one compact step boundary moment. */
  private stepBoundary(event: RuntimeEvent): MomentDelta {
    const payload = event.payload as { committedStepId?: string; stepSeq?: number; type?: string; phaseBefore?: string; phaseAfter?: string; firstStreamSeq?: number; lastStreamSeq?: number; stateAfterHash?: string };
    const stepId = payload.committedStepId ?? '';
    if (!stepId) return {};
    const momentId = this.id(event.runId, 'step', stepId);
    const existing = this.moments.get(momentId);
    if (existing && existing.lastStreamSeq >= event.streamSeq) {
      // §10.8.1: idempotent replay writes nothing but still reports the delta
      // it originally produced, so incremental pages never skip an event.
      return existing.firstStreamSeq === event.streamSeq && existing.lastStreamSeq === event.streamSeq ? { created: momentId } : { updated: momentId };
    }
    const attemptId = this.store.attemptIdForCommittedStep(event.runId, stepId);
    const activityCount = this.store.countActivitiesForStep(event.runId, stepId);
    // §remediation S2: the boundary sorts at the step's FIRST event, not at
    // the step_committed event's own late seq. The commitStep payload used
    // to hardcode 0/0; the authoritative range lives on resolution_steps.
    const range = this.store.stepStreamRange(event.runId, stepId);
    const stepFirstSeq = range?.first ?? (typeof payload.firstStreamSeq === 'number' && payload.firstStreamSeq > 0 ? payload.firstStreamSeq : event.streamSeq);
    const metadata = {
      stepId,
      stepSeq: payload.stepSeq ?? 0,
      type: payload.type ?? '',
      attemptId,
      phaseBefore: payload.phaseBefore ?? '',
      phaseAfter: payload.phaseAfter ?? '',
      firstStreamSeq: stepFirstSeq,
      lastStreamSeq: range?.last ?? event.streamSeq,
      activityCount,
      eventId: event.id,
      occurredAt: event.occurredAt,
    };
    if (existing) {
      const updated = this.withRevision(existing, { lastStreamSeq: event.streamSeq });
      updated.metadata = metadata as unknown as Record<string, unknown>;
      this.write(updated);
      return { updated: momentId };
    }
    const moment: StreamMoment = {
      id: momentId,
      runId: event.runId,
      firstStreamSeq: stepFirstSeq,
      lastStreamSeq: event.streamSeq,
      revision: 1,
      projectionVersion: PROJECTION_VERSION,
      kind: 'step_boundary',
      hierarchyLevel: 'secondary',
      visibility: 'system',
      ...(event.committedStepId ? { committedStepId: stepId } : {}),
      ...(attemptId ? { stepAttemptId: attemptId } : {}),
      status: 'completed',
      title: `Step ${metadata.stepSeq}`,
      summary: `${metadata.phaseBefore} → ${metadata.phaseAfter}`,
      metadata: metadata as unknown as Record<string, unknown>,
      startedAt: event.occurredAt,
      completedAt: event.occurredAt,
    };
    this.write(moment);
    return { created: momentId };
  }

  /** §9.8 control events and status changes: ambient notices. */
  private controlNotice(event: RuntimeEvent): MomentDelta {
    const momentId = this.id(event.runId, 'control', event.id);
    const existing = this.moments.get(momentId);
    if (existing && existing.lastStreamSeq >= event.streamSeq) {
      // §10.8.1: idempotent replay writes nothing but still reports the delta
      // it originally produced, so incremental pages never skip an event.
      return existing.firstStreamSeq === event.streamSeq && existing.lastStreamSeq === event.streamSeq ? { created: momentId } : { updated: momentId };
    }
    const payload = event.payload as { action?: string; requestId?: string; from?: string; to?: string };
    const title = event.eventType === 'run.status_changed' ? `Run ${payload.to ?? ''}` : `Control: ${payload.action ?? event.eventType.replace(/^control\./, '')}`;
    const moment: StreamMoment = {
      id: momentId,
      runId: event.runId,
      firstStreamSeq: event.streamSeq,
      lastStreamSeq: event.streamSeq,
      revision: 1,
      projectionVersion: PROJECTION_VERSION,
      kind: 'control_notice',
      hierarchyLevel: 'ambient',
      visibility: 'system',
      status: 'completed',
      title,
      ...(event.summary ? { summary: event.summary } : {}),
      metadata: payload as Record<string, unknown>,
      startedAt: event.occurredAt,
      completedAt: event.occurredAt,
    };
    this.write(moment);
    return { created: momentId };
  }

  /** §9.1 step attempt lifecycle: technical notices. */
  private attemptNotice(event: RuntimeEvent, status: StreamMomentStatus): MomentDelta {
    const attemptId = event.stepAttemptId ?? '';
    if (!attemptId) return {};
    const momentId = this.id(event.runId, 'attempt', attemptId);
    const existing = this.moments.get(momentId);
    if (existing && existing.lastStreamSeq >= event.streamSeq) {
      // §10.8.1: idempotent replay writes nothing but still reports the delta
      // it originally produced, so incremental pages never skip an event.
      return existing.firstStreamSeq === event.streamSeq && existing.lastStreamSeq === event.streamSeq ? { created: momentId } : { updated: momentId };
    }
    if (existing) {
      const updated = this.withRevision(existing, {
        status,
        lastStreamSeq: event.streamSeq,
        ...(status === 'completed' || status === 'failed' || status === 'cancelled' ? { completedAt: event.occurredAt } : {}),
        ...(event.summary ? { summary: event.summary } : {}),
      });
      this.write(updated);
      return { updated: momentId };
    }
    const payload = event.payload as { intendedStepSeq?: number; resolutionType?: string; workerEpoch?: number };
    const moment: StreamMoment = {
      id: momentId,
      runId: event.runId,
      firstStreamSeq: event.streamSeq,
      lastStreamSeq: event.streamSeq,
      revision: 1,
      projectionVersion: PROJECTION_VERSION,
      kind: 'technical_notice',
      hierarchyLevel: 'technical',
      visibility: 'system',
      stepAttemptId: attemptId,
      status,
      title: `Attempt ${payload.intendedStepSeq ?? ''}`,
      ...(event.summary ? { summary: event.summary } : {}),
      metadata: { attemptId, intendedStepSeq: payload.intendedStepSeq ?? null, resolutionType: payload.resolutionType ?? null, workerEpoch: payload.workerEpoch ?? null },
      startedAt: event.occurredAt,
      ...(status === 'completed' || status === 'failed' || status === 'cancelled' ? { completedAt: event.occurredAt } : {}),
    };
    this.write(moment);
    return { created: momentId };
  }

  private hierarchyFor(activityType: string, actorId: string | null): StreamMomentHierarchyLevel {
    if (activityType === 'deliver_speech') return 'primary';
    if (actorId) return 'secondary';
    return 'ambient';
  }

  /** §11.2: every update increments revision by exactly one. */
  private withRevision(moment: StreamMoment, patch: Partial<Pick<StreamMoment, 'status' | 'lastStreamSeq' | 'completedAt' | 'summary'>>): StreamMoment {
    return { ...moment, ...patch, revision: moment.revision + 1 };
  }

  /** §Phase-6: one committed presentation of the approved draft resolution
   * (public). Re-presentations of the same document update the same moment. */
  private presentationMoment(event: RuntimeEvent): MomentDelta {
    const payload = event.payload as { documentId?: string; revision?: number; highlightedClauseIds?: string[]; type?: string };
    const momentId = this.id(event.runId, 'document_presentation', payload.documentId ?? event.id);
    const existing = this.moments.get(momentId);
    if (existing && existing.lastStreamSeq >= event.streamSeq) {
      return existing.firstStreamSeq === event.streamSeq && existing.lastStreamSeq === event.streamSeq ? { created: momentId } : { updated: momentId };
    }
    const stepSeq = this.stepSeqOfStep(event.runId, event.committedStepId);
    const moment: StreamMoment = {
      id: momentId,
      runId: event.runId,
      firstStreamSeq: event.streamSeq,
      lastStreamSeq: event.streamSeq,
      revision: 1,
      projectionVersion: PROJECTION_VERSION,
      kind: 'document_presentation',
      hierarchyLevel: 'primary',
      visibility: 'public',
      ...(event.committedStepId ? { committedStepId: event.committedStepId } : {}),
      ...(event.actorId ? { actorId: event.actorId } : {}),
      status: 'completed',
      title: event.summary ?? 'Presentation of the draft resolution',
      metadata: { ...event.payload, payload: event.payload, documentId: payload.documentId ?? null, revision: payload.revision ?? null, highlightedClauseIds: payload.highlightedClauseIds ?? [], stepSeq, eventId: event.id, occurredAt: event.occurredAt, actorId: event.actorId ?? null },
      startedAt: event.occurredAt,
      completedAt: event.occurredAt,
    };
    this.write(moment);
    return { created: momentId };
  }

  /** §Phase-6: one selected question and its linked answer are ONE moment
   * bundle. The moment is created on selection (waiting), completed on the
   * answer, and failed when the answering sponsor delivers nothing. The
   * selection identity (type/content/asker/event) stays the moment's BASE
   * metadata; the answer facts live in dedicated resolution* keys so the
   * view model can reconstruct BOTH committed events (§17.3). */
  private questionExchangeMoment(event: RuntimeEvent): MomentDelta {
    const payload = event.payload as { questionId?: string; documentId?: string; clauseId?: string | null; seed?: string; citedClauseIds?: string[]; type?: string };
    const questionId = payload.questionId ?? event.id;
    const momentId = this.id(event.runId, 'question_exchange', questionId);
    const existing = this.moments.get(momentId);
    if (existing && existing.lastStreamSeq >= event.streamSeq) {
      return existing.firstStreamSeq === event.streamSeq && existing.lastStreamSeq === event.streamSeq ? { created: momentId } : { updated: momentId };
    }
    const stepSeq = this.stepSeqOfStep(event.runId, event.committedStepId);
    const answered = payload.type === 'document.question_answered';
    const unanswered = payload.type === 'document.question_unanswered';
    if (existing) {
      const updated = this.withRevision(existing, {
        status: answered ? 'completed' : unanswered ? 'failed' : 'waiting',
        lastStreamSeq: event.streamSeq,
        ...(answered || unanswered ? { completedAt: event.occurredAt } : {}),
      });
      updated.metadata = {
        ...updated.metadata,
        resolutionType: payload.type ?? '',
        resolutionContent: event.summary ?? '',
        resolutionEventId: event.id,
        resolutionActorId: event.actorId ?? null,
        resolutionOccurredAt: event.occurredAt,
        resolutionPayload: event.payload,
      };
      this.write(updated);
      return { updated: momentId };
    }
    const moment: StreamMoment = {
      id: momentId,
      runId: event.runId,
      firstStreamSeq: event.streamSeq,
      lastStreamSeq: event.streamSeq,
      revision: 1,
      projectionVersion: PROJECTION_VERSION,
      kind: 'question_exchange',
      hierarchyLevel: 'secondary',
      visibility: 'public',
      ...(event.committedStepId ? { committedStepId: event.committedStepId } : {}),
      ...(event.actorId ? { actorId: event.actorId } : {}),
      status: 'waiting',
      title: event.summary ?? 'Question on the draft resolution',
      metadata: { ...event.payload, payload: event.payload, questionId, documentId: payload.documentId ?? null, clauseId: payload.clauseId ?? null, seed: payload.seed ?? null, citedClauseIds: payload.citedClauseIds ?? [], stepSeq, eventId: event.id, occurredAt: event.occurredAt, actorId: event.actorId ?? null },
      startedAt: event.occurredAt,
    };
    this.write(moment);
    return { created: momentId };
  }
}
