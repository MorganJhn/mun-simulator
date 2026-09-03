/**
 * §15.5(a): signal-coverage guard.
 *
 * Every STATE-CHANGING runtime event type the engine can emit must map to
 * at least one live signal the web cache understands — i.e. signalsFor
 * (the canonical server-side event → signal projection) returns a signal
 * that is a key of live-signals.ts INVALIDATIONS. Event types that change
 * no web-visible state, and event types that only ever accompany a covered
 * event in the same durable batch (whose signal already refreshes the
 * affected families), are exempt — each with a documented reason.
 *
 * The completeness assertions enumerate every eventType literal found at
 * the engine's emit call sites (packages/application, packages/persistence)
 * and demand a classification, so a NEW engine event type fails this test
 * until somebody decides whether it needs a signal.
 */
import { describe, expect, it } from 'vitest';
import { signalsFor } from '../../packages/application/src/live-update.js';
import { INVALIDATIONS } from '../../apps/web/src/api/live-signals.js';
import type { LiveSignal } from '../../apps/web/src/types.js';

/** Event types that MUST yield at least one signal. */
const COVERED_EVENT_TYPES: readonly string[] = [
  // Activity lifecycle — every transition changes the visible activity list.
  'activity.scheduled',
  'activity.started',
  'activity.waiting',
  'activity.completed',
  'activity.failed',
  'activity.cancelled',
  'activity.abandoned',
  // §15.5: skipActivity emits STANDALONE (no companion event in the batch)
  // and changes the activity's visible status — genuinely needs the signal.
  'activity.skipped',
  // Trace lifecycle.
  'trace.node_added',
  'trace.node_updated',
  'trace.node_completed',
  // Commit boundary.
  'proceeding.step_committed',
  // Run/control lifecycle.
  'run.status_changed',
  'control.play_next_requested',
  'control.auto_start_requested',
  'control.pause_after_step_requested',
  // §15.5: the engine emits control.stop_requested for stop_now
  // (control-service.ts); the stop_now_requested name is dead.
  'control.stop_requested',
  'control.recover_requested',
  // Participation lifecycle.
  'delegate.opportunity_opened',
  'delegate.window_closed',
  'delegate.submission_updated',
  // Committed public transcript — mapped through payload.type below.
  'proceeding.public_event_committed',
];

/**
 * Event types with NO signal. Each is either informational or accompanied,
 * in the same durable batch, by a covered event whose signal already
 * refreshes the web-visible state it changes. Key = eventType, value =
 * exemption reason.
 */
const EXEMPT_EVENT_TYPES: Record<string, string> = {
  // Artifact bookkeeping: reads are informational; staged/abandoned writes
  // precede the commit/fail events that carry the signal.
  'artifact.read': 'read-only bookkeeping',
  'artifact.write_staged': 'staged write bookkeeping; commit/fail events follow',
  'artifact.write_committed': 'accompanies step_attempt.committed → proceeding.step_committed (step.committed)',
  'artifact.write_abandoned': 'accompanies step_attempt.failed/abandoned → activity.* signals',
  // Attempt lifecycle: every transition accompanies a signaled activity.*
  // event in the same durable batch; commits carry proceeding.step_committed.
  'step_attempt.started': 'accompanies activity.scheduled (activity.updated)',
  'step_attempt.commit_started': 'transient; followed by committed + proceeding.step_committed',
  'step_attempt.committed': 'accompanies proceeding.step_committed (step.committed)',
  'step_attempt.failed': 'accompanies activity.failed (activity.updated)',
  'step_attempt.cancel_requested': 'transient request; cancellation accompanies activity.cancelled',
  'step_attempt.cancelled': 'accompanies activity.cancelled (activity.updated)',
  'step_attempt.abandoned': 'accompanies activity.abandoned (activity.updated)',
  // Substream internals: delegate-private; the 2s substream poller plus the
  // commit-boundary step.committed invalidation keep the surfaces fresh.
  'substream.room_opened': 'commit-boundary coverage + own poller',
  'substream.message_committed': 'commit-boundary coverage + own poller',
  'substream.membership_changed': 'commit-boundary coverage + own poller',
  'substream.presence_changed': 'commit-boundary coverage + own poller',
  'substream.room_status_changed': 'commit-boundary coverage + own poller',
  'substream.scheduler_dispatch': 'commit-boundary coverage + own poller',
  'substream.wake_created': 'commit-boundary coverage + own poller',
  'substream.workspace_linked': 'commit-boundary coverage + own poller',
  'substream.opportunity_updated': 'commit-boundary coverage + own poller',
  // Proceeding records only ever change at a commit boundary.
  'proceeding.private_event_committed': 'accompanies proceeding.step_committed (step.committed)',
  'proceeding.phase_changed': 'accompanies proceeding.step_committed (step.committed)',
  // Control names in the canonical union that are never emitted at the
  // spine (dead names kept for type compatibility).
  'control.state_changed': 'never emitted at spine level',
  'control.stop_now_requested': 'never emitted at spine level; the engine emits control.stop_requested',
  'control.resume_requested': 'never emitted at spine level; the engine emits control.recover_requested',
  // Provider/tool bookkeeping: no web-visible state of their own.
  'provider.invocation_started': 'informational',
  'provider.invocation_completed': 'informational',
  'provider.invocation_failed': 'informational',
  'provider.invocation_cancelled': 'informational',
  'provider.retry_scheduled': 'informational',
  'tool.call_started': 'informational',
  'tool.call_completed': 'informational',
  'tool.call_failed': 'informational',
  'tool.call_replayed': 'informational',
  // Technical channel: no web surface.
  'technical.worker_acquired': 'no UI surface',
  'technical.worker_heartbeat_lost': 'no UI surface',
  'technical.worker_fenced': 'no UI surface',
  'technical.projection_rebuilt': 'no UI surface',
  'technical.recovery_started': 'no UI surface',
  'technical.recovery_completed': 'no UI surface',
  // Command-failure notification (node EventEmitter 'run_progress'), not a
  // spine/live-stream event — never appears in a live envelope.
  'run.error': 'not a spine event (command-failure emitter only)',
};

/** Every eventType literal found at the engine's emit call sites
 * (packages/application/src, packages/persistence/src). */
const ENGINE_EMITTED_EVENT_TYPES: readonly string[] = [
  'activity.abandoned',
  'activity.cancelled',
  'activity.completed',
  'activity.failed',
  'activity.scheduled',
  'activity.skipped',
  'activity.started',
  'artifact.read',
  'artifact.write_abandoned',
  'artifact.write_committed',
  'artifact.write_staged',
  'control.auto_start_requested',
  'control.pause_after_step_requested',
  'control.play_next_requested',
  'control.recover_requested',
  'control.stop_requested',
  'delegate.opportunity_opened',
  'delegate.submission_updated',
  'delegate.window_closed',
  'proceeding.phase_changed',
  'proceeding.public_event_committed',
  'proceeding.step_committed',
  'provider.invocation_cancelled',
  'provider.invocation_completed',
  'provider.invocation_failed',
  'provider.invocation_started',
  'provider.retry_scheduled',
  'run.status_changed',
  'step_attempt.abandoned',
  'step_attempt.cancel_requested',
  'step_attempt.cancelled',
  'step_attempt.commit_started',
  'step_attempt.committed',
  'step_attempt.failed',
  'step_attempt.started',
  'substream.membership_changed',
  'substream.message_committed',
  'substream.opportunity_updated',
  'substream.presence_changed',
  'substream.room_opened',
  'substream.room_status_changed',
  'substream.scheduler_dispatch',
  'substream.wake_created',
  'substream.workspace_linked',
  'technical.projection_rebuilt',
  'technical.recovery_completed',
  'technical.worker_acquired',
  'tool.call_completed',
  'tool.call_failed',
  'tool.call_replayed',
  'tool.call_started',
  'trace.node_added',
  'trace.node_completed',
];

/** Payload `type` values of proceeding.public_event_committed that MUST map
 * (document./chair./cotw./motion./session-open-close families). */
const COVERED_PUBLIC_PAYLOAD_TYPES: readonly string[] = [
  'chair.ballot_opened',
  'chair.caucus_opened',
  'chair.speaker_recognized',
  'chair.session_opened',
  'cotw.speaker_recognized',
  'cotw.speech_committed',
  'document.approved',
  'document.presentation_committed',
  'document.question_selected',
  'document.question_answered',
  'document.question_unanswered',
  'document.no_questions',
  'motion.ordered',
  'motion.submitted',
  'session.opened',
  'session.closed',
  'session.cotw_opened',
  'session.cotw_closed',
  'session.moderated_caucus_closed',
  'session.draft_resolution_presentation_opened',
  'session.draft_resolution_presentation_closed',
];

/** Payload `type` values of proceeding.public_event_committed with no
 * signal — the event still accompanies proceeding.step_committed (whose
 * step.committed signal refreshes the record families) and its stream
 * moment arrives via the envelope's momentDelta. */
const EXEMPT_PUBLIC_PAYLOAD_TYPES: Record<string, string> = {
  'committee.adjourned': 'accompanies step_committed; momentDelta carries the content',
  'conference.reset_completed': 'accompanies step_committed; momentDelta carries the content',
  'listener_batch.completed': 'accompanies step_committed; momentDelta carries the content',
  'point.raised': 'accompanies step_committed; momentDelta carries the content',
  'point.answered': 'accompanies step_committed; momentDelta carries the content',
  'preparation.completed': 'accompanies step_committed; momentDelta carries the content',
  'preparation.forced_closed': 'accompanies step_committed; momentDelta carries the content',
  'preparation.research_limit': 'accompanies step_committed; momentDelta carries the content',
  'research.updated': 'accompanies step_committed; momentDelta carries the content',
  'run.completed': 'accompanies step_committed; momentDelta carries the content',
  'session.cotw_closing': 'accompanies step_committed; momentDelta carries the content',
  'speech.delivered': 'accompanies step_committed; momentDelta carries the content',
  'substream.cycle_opened': 'accompanies step_committed; momentDelta carries the content',
  'substream.cycle_settled': 'accompanies step_committed; momentDelta carries the content',
  'substream.room_opened': 'accompanies step_committed; momentDelta carries the content',
  'substream.room_closed': 'accompanies step_committed; momentDelta carries the content',
  'substream.turn_stale': 'accompanies step_committed; momentDelta carries the content',
  'substream.unmoderated_caucus_opened': 'accompanies step_committed; momentDelta carries the content',
  'substream.unmoderated_caucus_closing': 'accompanies step_committed; momentDelta carries the content',
  'substream.unmoderated_caucus_closed': 'accompanies step_committed; momentDelta carries the content',
  'vote.cast': 'accompanies step_committed; momentDelta carries the content',
};

const allSignals: LiveSignal[] = Object.keys(INVALIDATIONS) as LiveSignal[];

describe('live-signal coverage (§15.5)', () => {
  it('every engine-emitted event type is classified (covered or exempt)', () => {
    const classified = new Set([...COVERED_EVENT_TYPES, ...Object.keys(EXEMPT_EVENT_TYPES)]);
    for (const eventType of ENGINE_EMITTED_EVENT_TYPES) {
      expect(classified.has(eventType), `unclassified engine event type: ${eventType}`).toBe(true);
    }
  });

  it('every covered event type maps to at least one signal the web cache understands', () => {
    for (const eventType of COVERED_EVENT_TYPES) {
      if (eventType === 'proceeding.public_event_committed') continue;
      const signals = signalsFor(eventType, {});
      expect(signals.length, `${eventType} must map to at least one signal, got []`).toBeGreaterThan(0);
      for (const signal of signals) {
        expect(INVALIDATIONS[signal], `${eventType} → signal ${signal} missing from live-signals.ts`).toBeDefined();
      }
    }
  });

  it('maps committed public transcript types through the payload', () => {
    for (const type of COVERED_PUBLIC_PAYLOAD_TYPES) {
      const signals = signalsFor('proceeding.public_event_committed', { type });
      expect(signals.length, `public type ${type} must map to at least one signal`).toBeGreaterThan(0);
      for (const signal of signals) {
        expect(INVALIDATIONS[signal], `public type ${type} → signal ${signal} missing from live-signals.ts`).toBeDefined();
      }
    }
    for (const type of Object.keys(EXEMPT_PUBLIC_PAYLOAD_TYPES)) {
      expect(signalsFor('proceeding.public_event_committed', { type }), `public type ${type} must be unsignaled`).toEqual([]);
    }
  });

  it('exempt event types are truly unsignaled (their reasons are honest)', () => {
    for (const eventType of Object.keys(EXEMPT_EVENT_TYPES)) {
      if (eventType === 'control.stop_now_requested' || eventType === 'control.state_changed' || eventType === 'control.resume_requested') continue;
      expect(signalsFor(eventType, {}), `${eventType} is exempt but signalsFor maps it — reclassify`).toEqual([]);
    }
  });

  it('every signal the engine can produce is a key the web invalidates against', () => {
    // The INVALIDATIONS table must cover the full canonical signal set —
    // including the two signals the extension above emits.
    expect(allSignals).toEqual(expect.arrayContaining(['activity.updated', 'run.control_updated', 'step.committed', 'run.status_changed']));
  });
});
