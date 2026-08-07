/**
 * §16 consultation-of-the-whole stream enrichments (ui-revamp §16.2-§16.5):
 * floor-request clusters (recognition payload + live floor-intent
 * invocations), recognition procedure-row provenance, COTW speech context
 * markers (event-grounded window membership), listener-batch clusters, and
 * empty-floor retry vs closure rows. Every derivation reads committed
 * TraceEvent[]/Invocation[] records; no session kind is ever guessed from
 * empty payloads.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildCotwWindowRanges,
  buildProceedings,
  cotwWindowFor,
  floorRequestersForStep,
  recognitionRequesters,
} from '../../apps/web/src/view-models/proceedings.js';
import type { Delegate, Invocation, ResolutionStep, TraceEvent } from '../../apps/web/src/types.js';

const DELEGATES: Delegate[] = [
  { id: 'del_france', country: 'France', rosterPosition: 1, speakingCount: 0 },
  { id: 'del_india', country: 'India', rosterPosition: 2, speakingCount: 0 },
  { id: 'del_brazil', country: 'Brazil', rosterPosition: 3, speakingCount: 0 },
];

let seq = 0;

beforeEach(() => {
  seq = 0;
});

function evt(
  step: number,
  type: string,
  payload: Record<string, unknown> = {},
  visibility: TraceEvent['visibility'] = 'public',
  actorId: string | null = null,
): TraceEvent {
  seq += 1;
  return {
    id: `evt_${seq}`,
    stepId: `run_x_step_${String(step).padStart(6, '0')}`,
    type,
    content: '',
    visibility,
    actorId,
    payload,
    eventSeq: seq,
    publicSeq: visibility === 'public' ? seq : null,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function invocation(step: number, delegateId: string, reason: string): Invocation {
  return {
    id: `run_x_inv_${String(step).padStart(6, '0')}_${delegateId}_${reason}_0`,
    delegate_id: delegateId,
    reason,
    status: 'completed',
    stage: 'conference',
    step_seq: step,
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

function build(events: TraceEvent[], invocations: Invocation[] = [], steps: ResolutionStep[] = []) {
  return buildProceedings({ moments: [], events, invocations, toolCalls: [], steps, delegates: DELEGATES });
}

function stepVm(events: TraceEvent[], step: number) {
  const stepsVm = build(events);
  return stepsVm.find((item) => item.step === step);
}

function procedureOf(events: TraceEvent[], step: number, type: string) {
  const vm = stepVm(events, step);
  return vm?.publicItems.find((item) => item.kind === 'procedure_row' && item.event.type === type);
}

describe('floorRequestersForStep (§16.2)', () => {
  it('lists the requesters recorded by a recognition event payload', () => {
    const recognition = evt(5, 'chair.speaker_recognized', { requesters: ['del_france', 'del_india', 'del_brazil'] });
    expect(floorRequestersForStep([recognition], [], 5)).toEqual(['del_france', 'del_india', 'del_brazil']);
    expect(floorRequestersForStep([recognition], [], 4)).toEqual([]);
  });

  it('accepts cotw.speaker_recognized payloads the same way', () => {
    const recognition = evt(5, 'cotw.speaker_recognized', { requesters: ['del_france', 'del_brazil'] });
    expect(floorRequestersForStep([recognition], [], 5)).toEqual(['del_france', 'del_brazil']);
  });

  it('shows live floor-request invocations only for the current step, before the recognition commits', () => {
    const invocations = [
      invocation(5, 'del_france', 'floor_intent'),
      invocation(5, 'del_india', 'cotw_floor_intent'),
      invocation(4, 'del_brazil', 'floor_intent'),
    ];
    // Historical/other steps: no committed recognition → nothing invented.
    expect(floorRequestersForStep([], invocations, 4)).toEqual([]);
    expect(floorRequestersForStep([], invocations, 5)).toEqual([]);
    // The live current step surfaces the recorded requesters.
    expect(floorRequestersForStep([], invocations, 5, 5)).toEqual(['del_france', 'del_india']);
  });

  it('unions recognition payload and live invocations without duplicates', () => {
    const recognition = evt(5, 'cotw.speaker_recognized', { requesters: ['del_france', 'del_india'] });
    const invocations = [invocation(5, 'del_france', 'cotw_floor_intent'), invocation(5, 'del_brazil', 'floor_intent')];
    expect(floorRequestersForStep([recognition], invocations, 5, 5)).toEqual(['del_france', 'del_india', 'del_brazil']);
  });

  it('never invents requesters when nothing recorded one', () => {
    const unrelated = evt(5, 'chair.ballot_opened', {});
    expect(floorRequestersForStep([unrelated], [], 5)).toEqual([]);
    expect(floorRequestersForStep([], [invocation(5, 'del_france', 'recognized_speech')], 5, 5)).toEqual([]);
  });

  it('ignores non-string payload entries in requesters', () => {
    const recognition = evt(5, 'chair.speaker_recognized', { requesters: ['del_france', 42, null] });
    expect(recognitionRequesters(recognition)).toEqual(['del_france']);
  });
});

describe('COTW window membership (§16.4)', () => {
  it('opens on session.cotw_opened and closes on session.cotw_closing', () => {
    const opened = evt(1, 'session.cotw_opened', { topic: 'T' });
    const speech = evt(2, 'cotw.speech_committed', {});
    const closing = evt(3, 'session.cotw_closing');
    const ranges = buildCotwWindowRanges([speech, closing, opened]);
    expect(ranges).toEqual([{ openSeq: 1, closeSeq: 3 }]);
    expect(cotwWindowFor(1, ranges)).toBe(0);
    expect(cotwWindowFor(2, ranges)).toBe(0);
    expect(cotwWindowFor(3, ranges)).toBe(0);
    expect(cotwWindowFor(4, ranges)).toBe(-1);
  });

  it('closes on chair.cotw_closed as well', () => {
    const opened = evt(1, 'session.cotw_opened');
    const closed = evt(2, 'chair.cotw_closed');
    const ranges = buildCotwWindowRanges([opened, closed]);
    expect(cotwWindowFor(2, ranges)).toBe(0);
    expect(cotwWindowFor(3, ranges)).toBe(-1);
  });

  it('keeps a window open when no closing event follows (live run)', () => {
    const opened = evt(1, 'session.cotw_opened');
    const ranges = buildCotwWindowRanges([opened]);
    expect(cotwWindowFor(1, ranges)).toBe(0);
    expect(cotwWindowFor(99, ranges)).toBe(0);
  });

  it('supports multiple sequential consultations', () => {
    const open1 = evt(1, 'session.cotw_opened');
    const close1 = evt(2, 'session.cotw_closing');
    const open2 = evt(3, 'session.cotw_opened');
    const ranges = buildCotwWindowRanges([open1, close1, open2]);
    expect(ranges).toEqual([
      { openSeq: 1, closeSeq: 2 },
      { openSeq: 3, closeSeq: null },
    ]);
    expect(cotwWindowFor(2, ranges)).toBe(0);
    expect(cotwWindowFor(3, ranges)).toBe(1);
    expect(cotwWindowFor(4, ranges)).toBe(1);
  });

  it('never infers a window from empty payloads — only the event type opens one', () => {
    const noop = evt(1, 'chair.ballot_opened', {});
    expect(buildCotwWindowRanges([noop])).toEqual([]);
    expect(cotwWindowFor(1, [])).toBe(-1);
  });
});

describe('recognition provenance (§16.3)', () => {
  it('enriches the recognition procedure row with country and requester count', () => {
    const events = [
      evt(10, 'chair.speaker_recognized', { requesters: ['del_france', 'del_india', 'del_brazil'] }, 'public', 'del_france'),
    ];
    const vm = stepVm(events, 10);
    const row = vm?.publicItems.find((item) => item.kind === 'procedure_row' && item.event.type === 'chair.speaker_recognized');
    expect(row?.kind === 'procedure_row' && row.recognition).toEqual({ requesterCount: 3 });
    expect(vm?.privateItems).toContainEqual({ kind: 'floor_requests', id: 'floor-requests-10', requesters: ['del_france', 'del_india', 'del_brazil'] });
  });

  it('leaves non-recognition procedure rows untouched', () => {
    const events = [evt(10, 'chair.ballot_opened', {}, 'public', null)];
    const row = procedureOf(events, 10, 'chair.ballot_opened');
    expect(row?.kind === 'procedure_row' && row.recognition).toBeUndefined();
  });
});

describe('COTW speech marker (§16.4)', () => {
  it('marks a cotw speech committed inside an open window after a cotw recognition', () => {
    const events = [
      evt(10, 'session.cotw_opened', { topic: 'T' }),
      evt(11, 'cotw.speaker_recognized', { requesters: ['del_france'] }, 'public', 'del_france'),
      evt(12, 'cotw.speech_committed', {}, 'public', 'del_france'),
    ];
    const vm = stepVm(events, 12);
    const card = vm?.publicItems.find((item) => item.kind === 'speech_card');
    expect(card?.kind === 'speech_card' && card.cotw).toBe(true);
    expect(card?.kind === 'speech_card' && card.moment.kind).toBe('speech');
  });

  it('does not mark a regular speech outside any consultation window', () => {
    const events = [
      evt(10, 'chair.speaker_recognized', { requesters: ['del_france'] }, 'public', 'del_france'),
      evt(11, 'speech.delivered', {}, 'public', 'del_france'),
    ];
    const vm = stepVm(events, 11);
    const card = vm?.publicItems.find((item) => item.kind === 'speech_card');
    expect(card?.kind === 'speech_card' && card.cotw).toBeUndefined();
  });

  it('does not mark a speech inside a window that followed a chair.* recognition', () => {
    const events = [
      evt(10, 'session.cotw_opened', {}),
      evt(11, 'chair.speaker_recognized', { requesters: ['del_france'] }, 'public', 'del_france'),
      evt(12, 'speech.delivered', {}, 'public', 'del_france'),
    ];
    const vm = stepVm(events, 12);
    const card = vm?.publicItems.find((item) => item.kind === 'speech_card');
    expect(card?.kind === 'speech_card' && card.cotw).toBeUndefined();
  });

  it('does not mark a speech after the window closed', () => {
    const events = [
      evt(10, 'session.cotw_opened', {}),
      evt(11, 'cotw.speaker_recognized', { requesters: ['del_france'] }, 'public', 'del_france'),
      evt(12, 'cotw.speech_committed', {}, 'public', 'del_france'),
      evt(13, 'session.cotw_closing'),
      evt(14, 'speech.delivered', {}, 'public', 'del_france'),
    ];
    const vm = stepVm(events, 14);
    const card = vm?.publicItems.find((item) => item.kind === 'speech_card');
    expect(card?.kind === 'speech_card' && card.cotw).toBeUndefined();
  });
});

describe('listener-batch cluster (§16.4)', () => {
  it('renders the committed system event as a private listener cluster, not a technical notice', () => {
    const events = [
      evt(10, 'cotw.speech_committed', {}, 'public', 'del_france'),
      evt(11, 'cotw.listener_batch_completed', { listeners: ['del_india', 'del_brazil'], failed: ['del_india'] }, 'system'),
    ];
    const vm = stepVm(events, 11);
    expect(vm?.privateItems).toContainEqual({
      kind: 'listener_batch',
      id: 'listener-batch-11',
      listeners: ['del_india', 'del_brazil'],
      failed: ['del_india'],
    });
    expect(vm?.technical).toBeUndefined();
    expect(vm?.privateItems.some((item) => item.kind === 'activity_row' && item.bundle.activityId.startsWith('run_x_inv'))).toBe(false);
  });

  it('does not fabricate a listener cluster without the committed system event', () => {
    const events = [evt(10, 'cotw.speech_committed', {}, 'public', 'del_france')];
    const vm = stepVm(events, 10);
    expect(vm?.privateItems.some((item) => item.kind === 'listener_batch')).toBe(false);
  });
});

describe('empty-floor retry vs closure (§16.5)', () => {
  it('keeps the retry row (cotw.empty_floor) and the close row (session.cotw_closing) both visible as neutral procedure rows', () => {
    const events = [
      evt(10, 'session.cotw_opened', { topic: 'T' }),
      evt(11, 'cotw.empty_floor', {}, 'public', null),
      evt(12, 'session.cotw_closing', {}, 'public', null),
    ];
    const retry = procedureOf(events, 11, 'cotw.empty_floor');
    const close = procedureOf(events, 12, 'session.cotw_closing');
    expect(retry?.kind).toBe('procedure_row');
    expect(close?.kind).toBe('procedure_row');
    // No floor-request cluster: the engine recorded no requesters.
    const retryVm = stepVm(events, 11);
    expect(retryVm?.privateItems.some((item) => item.kind === 'floor_requests')).toBe(false);
    // Neither row is an application error: no failed outcome, no technical.
    expect(retryVm?.outcome).toBeUndefined();
    expect(retryVm?.technical).toBeUndefined();
    const closeVm = stepVm(events, 12);
    expect(closeVm?.outcome).toBeUndefined();
    expect(closeVm?.technical).toBeUndefined();
  });

  it('renders chair.cotw_closed and chair.fallback_caucus as neutral procedure rows', () => {
    const events = [
      evt(10, 'session.cotw_opened', {}),
      evt(11, 'chair.cotw_closed', {}, 'public', null),
      evt(12, 'chair.fallback_caucus', {}, 'public', null),
    ];
    expect(procedureOf(events, 11, 'chair.cotw_closed')?.kind).toBe('procedure_row');
    expect(procedureOf(events, 12, 'chair.fallback_caucus')?.kind).toBe('procedure_row');
  });
});
