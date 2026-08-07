/**
 * Session history view model (ui-revamp §12.2-§12.3): pure derivation of
 * committee sessions from the committed event stream, plus the close-reason
 * humanizer.
 */
import { describe, expect, it } from 'vitest';
import {
  buildSessionHistory,
  sessionCloseReasonLabel,
} from '../../apps/web/src/view-models/sessionHistory.js';
import type { TraceEvent } from '../../apps/web/src/types.js';

function stepIdFor(step: number): string {
  return `run_test_step_${String(step).padStart(6, '0')}`;
}

function event(overrides: Partial<TraceEvent> = {}): TraceEvent {
  const eventSeq = overrides.eventSeq ?? 1;
  return {
    id: `run_test_evt_${String(eventSeq).padStart(6, '0')}`,
    stepId: stepIdFor(1),
    type: 'system.note',
    content: '',
    visibility: 'public',
    actorId: null,
    payload: {},
    eventSeq,
    publicSeq: null,
    createdAt: '2026-08-07T02:00:00.000Z',
    ...overrides,
  };
}

function opened(step: number, eventSeq: number, payload: Record<string, unknown> = {}): TraceEvent {
  return event({ eventSeq, stepId: stepIdFor(step), type: 'chair.caucus_opened', payload, createdAt: '2026-08-07T02:00:00.000Z' });
}

describe('buildSessionHistory (§12.2)', () => {
  it('derives kind, close reason, and duration from an opened + closed pair', () => {
    const history = buildSessionHistory([
      opened(3, 10, { kind: 'moderated_caucus', topic: 'Transparency and verification' }),
      event({ eventSeq: 20, stepId: stepIdFor(5), type: 'chair.caucus_closed', createdAt: '2026-08-07T02:01:30.000Z' }),
    ]);
    expect(history).toHaveLength(1);
    const entry = history[0]!;
    expect(entry.kind).toBe('moderated_caucus');
    expect(entry.kindLabel).toBe('Moderated caucus');
    expect(entry.topic).toBe('Transparency and verification');
    expect(entry.openedStepSeq).toBe(3);
    expect(entry.closedStepSeq).toBe(5);
    expect(entry.closeReason).toBe('chair_closed');
    expect(entry.durationSeconds).toBe(90);
    expect(entry.status).toBe('closed');
  });

  it('keeps a session open when only the open event is committed', () => {
    const history = buildSessionHistory([opened(3, 10, { kind: 'unmoderated_caucus', purpose: 'Draft informal texts' })]);
    expect(history).toHaveLength(1);
    const entry = history[0]!;
    expect(entry.status).toBe('open');
    expect(entry.closedStepSeq).toBeNull();
    expect(entry.closeReason).toBeNull();
    expect(entry.durationSeconds).toBeNull();
    expect(entry.kindLabel).toBe('Unmoderated caucus');
    expect(entry.topic).toBe('Draft informal texts');
  });

  it('returns an empty list for a corpus with no session events', () => {
    expect(buildSessionHistory([event({ eventSeq: 1, type: 'speech.delivered' }), event({ eventSeq: 2, type: 'motion.submitted' })])).toEqual([]);
  });

  it('maps time-expired closes to the time_expired reason', () => {
    const history = buildSessionHistory([
      opened(3, 10),
      event({ eventSeq: 11, stepId: stepIdFor(4), type: 'caucus.time_expired' }),
    ]);
    expect(history[0]!.closeReason).toBe('time_expired');
    expect(history[0]!.status).toBe('closed');
    expect(history[0]!.closedStepSeq).toBe(4);
  });

  it('maps no-speakers closes to the no_speakers reason', () => {
    const history = buildSessionHistory([
      opened(3, 10),
      event({ eventSeq: 11, stepId: stepIdFor(4), type: 'caucus.no_speakers' }),
    ]);
    expect(history[0]!.closeReason).toBe('no_speakers');
  });

  it('closes every remaining open session on run.completed', () => {
    const history = buildSessionHistory([
      opened(3, 10),
      opened(8, 20),
      event({ eventSeq: 30, stepId: stepIdFor(12), type: 'run.completed' }),
    ]);
    expect(history).toHaveLength(2);
    for (const entry of history) {
      expect(entry.status).toBe('closed');
      expect(entry.closeReason).toBe('run_completed');
      expect(entry.closedStepSeq).toBe(12);
    }
  });

  it('derives draft-resolution presentation sessions from their own open/close events', () => {
    const history = buildSessionHistory([
      event({
        eventSeq: 10,
        stepId: stepIdFor(5),
        type: 'session.draft_resolution_presentation_opened',
        payload: { documentId: 'doc_res_1' },
      }),
      event({ eventSeq: 11, stepId: stepIdFor(9), type: 'session.draft_resolution_presentation_closed' }),
    ]);
    expect(history).toHaveLength(1);
    const entry = history[0]!;
    expect(entry.kind).toBe('draft_resolution_presentation');
    expect(entry.kindLabel).toBe('Draft-resolution presentation');
    expect(entry.topic).toBe('doc_res_1');
    expect(entry.closeReason).toBe('chair_closed');
  });

  it('records the last submitted motion as the session origin', () => {
    const history = buildSessionHistory([
      event({ eventSeq: 5, stepId: stepIdFor(2), type: 'motion.submitted', payload: { motionId: 'mot_1' } }),
      opened(3, 10),
    ]);
    expect(history[0]!.originMotionId).toBe('mot_1');
  });

  it('resets the motion lineage after a close, so Chair-opened sessions have no origin motion', () => {
    const history = buildSessionHistory([
      event({ eventSeq: 5, stepId: stepIdFor(2), type: 'motion.submitted', payload: { motionId: 'mot_1' } }),
      opened(3, 10),
      event({ eventSeq: 11, stepId: stepIdFor(4), type: 'chair.caucus_closed' }),
      event({ eventSeq: 12, stepId: stepIdFor(5), type: 'chair.fallback_caucus' }),
    ]);
    expect(history).toHaveLength(2);
    expect(history[0]!.originMotionId).toBe('mot_1');
    expect(history[1]!.originMotionId).toBeNull();
  });

  it('orders entries by opened step ascending regardless of event order', () => {
    const history = buildSessionHistory([
      opened(10, 30),
      opened(3, 10),
      opened(7, 20),
    ]);
    expect(history.map((entry) => entry.openedStepSeq)).toEqual([3, 7, 10]);
  });

  it('ignores close events with no open session', () => {
    const history = buildSessionHistory([event({ eventSeq: 5, type: 'caucus.time_expired' })]);
    expect(history).toEqual([]);
  });

  it('defaults a kind-less caucus open to moderated caucus and honors payload kinds', () => {
    const history = buildSessionHistory([
      opened(3, 10),
      opened(5, 20, { kind: 'unmoderated_caucus' }),
    ]);
    expect(history[0]!.kind).toBe('moderated_caucus');
    expect(history[1]!.kind).toBe('unmoderated_caucus');
  });

  it('leaves duration null when committed timestamps are out of order', () => {
    const history = buildSessionHistory([
      opened(3, 10),
      event({ eventSeq: 11, stepId: stepIdFor(4), type: 'chair.caucus_closed', createdAt: '2026-08-07T01:59:00.000Z' }),
    ]);
    expect(history[0]!.durationSeconds).toBeNull();
    expect(history[0]!.status).toBe('closed');
  });

  it('matches a kind-carrying close to the open session of that kind', () => {
    const history = buildSessionHistory([
      opened(3, 10, { kind: 'moderated_caucus' }),
      opened(6, 20, { kind: 'consultation_of_whole', topic: 'Arms control' }),
      event({ eventSeq: 21, stepId: stepIdFor(8), type: 'chair.caucus_closed', payload: { kind: 'consultation_of_whole' } }),
    ]);
    expect(history).toHaveLength(2);
    expect(history[0]!.status).toBe('open');
    expect(history[1]!.status).toBe('closed');
    expect(history[1]!.closedStepSeq).toBe(8);
  });
});

describe('sessionCloseReasonLabel (§12.3)', () => {
  it('humanizes every close reason and the in-progress state', () => {
    expect(sessionCloseReasonLabel('chair_closed')).toBe('Session closed by Chair');
    expect(sessionCloseReasonLabel('time_expired')).toBe('Session ended because time expired');
    expect(sessionCloseReasonLabel('no_speakers')).toBe('Session closed with no eligible speaker');
    expect(sessionCloseReasonLabel('run_completed')).toBe('Session completed');
    expect(sessionCloseReasonLabel(null)).toBe('Session in progress');
  });
});
