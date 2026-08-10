/**
 * §corrective F1: ONE durable runtime sequence → ONE live-update envelope.
 *
 * Every client-visible consequence of durable event N (moment delta,
 * substream delta, semantic signals) travels in a single frame with
 * `id: N`, so a reconnect from cursor N means "the client has fully
 * processed durable event N" (§fixes.md 1.2). The same projection feeds
 * GET /stream-updates and the SSE /live edge, so HTTP incremental updates
 * and the live stream can never derive different semantics.
 */
import type { RuntimeEvent } from '../../domain/src/runtime-event.js';
import type { StreamMoment } from '../../domain/src/stream-moment.js';
import type { ProjectionAudience } from './visibility.js';
import type { MomentDelta } from './stream-projector.js';

export const LIVE_SIGNALS = [
  'activity.updated',
  'trace.updated',
  'step.committed',
  'run.control_updated',
  'run.status_changed',
  'participation.updated',
  'document.updated',
  'chair.capabilities_changed',
  'motion.updated',
  'session.updated',
] as const;

export type LiveSignal = (typeof LIVE_SIGNALS)[number];

export interface LiveUpdateEnvelope {
  runId: string;
  streamSeq: number;
  occurredAt: string;
  runtimeEvent: RuntimeEvent;
  momentDelta?: { kind: 'added' | 'updated'; moment: StreamMoment };
  substreamMomentDelta?: { kind: 'added' | 'updated'; moment: StreamMoment };
  signals: LiveSignal[];
}

/** The semantic cache-invalidation signals for one runtime event. */
export function signalsFor(eventType: string, payload: Record<string, unknown>): LiveSignal[] {
  if (eventType === 'proceeding.public_event_committed') {
    const type = String(payload.type ?? '');
    if (type.startsWith('document.')) return ['document.updated'];
    if (type.startsWith('chair.') || type === 'session.opened' || type === 'session.closed' || (type.startsWith('session.') && (type.includes('opened') || type.includes('closed'))) || type.startsWith('cotw.')) return ['chair.capabilities_changed'];
    if (type.startsWith('motion.')) return ['motion.updated'];
    return [];
  }
  switch (eventType) {
    // §15.5: activity.skipped is emitted standalone — no companion event in
    // the batch — and changes the activity's visible status, so it must
    // signal like every other activity transition.
    case 'activity.scheduled':
    case 'activity.started':
    case 'activity.waiting':
    case 'activity.completed':
    case 'activity.failed':
    case 'activity.cancelled':
    case 'activity.abandoned':
    case 'activity.skipped':
      return ['activity.updated'];
    case 'trace.node_added':
    case 'trace.node_updated':
    case 'trace.node_completed':
      return ['trace.updated'];
    case 'proceeding.step_committed':
      return ['step.committed'];
    case 'run.status_changed':
      return ['run.status_changed'];
    // §15.5: the engine emits `control.stop_requested` for stop_now
    // (control-service.ts) — the stop_now_requested case above is a dead
    // name. Without this edge the control view would only refresh on the
    // anti-entropy poll (now 10s).
    case 'control.play_next_requested':
    case 'control.auto_start_requested':
    case 'control.pause_after_step_requested':
    case 'control.stop_now_requested':
    case 'control.stop_requested':
    case 'control.resume_requested':
    case 'control.continue_deferred_requested':
      return ['run.control_updated'];
    case 'session.draft_resolution_presentation_opened':
    case 'session.draft_resolution_presentation_closed':
      return ['session.updated'];
    case 'document.presentation_committed':
    case 'document.presentation_absent':
    case 'document.question_selected':
    case 'document.question_answered':
    case 'document.question_unanswered':
    case 'document.no_questions':
      return ['document.updated'];
    case 'delegate.opportunity_opened':
    case 'delegate.window_closed':
    case 'delegate.submission_updated':
      return ['participation.updated'];
    default:
      return [];
  }
}

const isRoomTurnMoment = (moment: StreamMoment): boolean =>
  moment.kind === 'activity' && (String(moment.metadata['activityType'] ?? '') === 'deliberation_room_turn' || String(moment.metadata['activityType'] ?? '') === 'administer_deliberation_room');

/** Project one runtime event + its moment delta into the canonical live
 * envelope. Returns null when the event is not visible to the audience (a
 * committee-record subscriber never receives delegate-private/omniscient
 * content). The cursor advances past EVERY sequence, including filtered
 * ones, so a private tail never stalls pagination. */
export function buildLiveUpdate(
  event: RuntimeEvent,
  delta: MomentDelta,
  momentOf: (id: string) => StreamMoment | undefined,
  audience: ProjectionAudience,
): LiveUpdateEnvelope | null {
  if (audience === 'committee_public_record' && event.visibility !== 'public' && event.visibility !== 'system') return null;
  const committeeRecordOnly = audience === 'committee_public_record';
  const visible = (moment: StreamMoment): boolean => !committeeRecordOnly || moment.visibility === 'public' || moment.visibility === 'system';
  const created = delta.created !== undefined ? momentOf(delta.created) : undefined;
  const updated = delta.updated !== undefined ? momentOf(delta.updated) : undefined;
  let momentDelta: LiveUpdateEnvelope['momentDelta'];
  let substreamMomentDelta: LiveUpdateEnvelope['substreamMomentDelta'];
  if (created !== undefined && visible(created)) momentDelta = { kind: 'added', moment: created };
  else if (updated !== undefined && visible(updated)) momentDelta = { kind: 'updated', moment: updated };
  if (created !== undefined && visible(created) && isRoomTurnMoment(created)) substreamMomentDelta = { kind: 'added', moment: created };
  else if (updated !== undefined && visible(updated) && isRoomTurnMoment(updated)) substreamMomentDelta = { kind: 'updated', moment: updated };
  const envelope: LiveUpdateEnvelope = {
    runId: event.runId,
    streamSeq: event.streamSeq,
    occurredAt: event.occurredAt,
    runtimeEvent: event,
    signals: signalsFor(event.eventType, event.payload),
  };
  if (momentDelta !== undefined) envelope.momentDelta = momentDelta;
  if (substreamMomentDelta !== undefined) envelope.substreamMomentDelta = substreamMomentDelta;
  return envelope;
}
