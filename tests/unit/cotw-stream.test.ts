/**
 * §16 consultation-of-the-whole stream enrichments (ui-revamp §16.2-§16.5;
 * corrective revision §remediation S2): the proceedings view model derives
 * COTW semantics from STREAM MOMENTS — recognition payloads recorded in
 * proceeding-moment metadata, window membership from the moment type
 * sequence, listener batches from the committed system-event payload. The
 * v1 committed-record layer (events/invocations) is no longer consulted;
 * no session kind is ever guessed from empty payloads.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildProceedings } from '../../apps/web/src/view-models/proceedings.js';
import type { Delegate, StreamMoment } from '../../apps/web/src/types.js';

const DELEGATES: Delegate[] = [
  { id: 'del_france', country: 'France', rosterPosition: 1, speakingCount: 0 },
  { id: 'del_india', country: 'India', rosterPosition: 2, speakingCount: 0 },
  { id: 'del_brazil', country: 'Brazil', rosterPosition: 3, speakingCount: 0 },
];

let seq = 0;

beforeEach(() => {
  seq = 0;
});

/** One proceeding moment — the shape the projection writes for a committed
 * public event (§remediation S2: metadata carries type/content/payload). */
function moment(
  step: number,
  type: string,
  payload: Record<string, unknown> = {},
  actorId: string | null = null,
): StreamMoment {
  seq += 1;
  return {
    id: `m_${seq}`,
    runId: 'run_x',
    firstStreamSeq: seq,
    lastStreamSeq: seq,
    revision: 1,
    projectionVersion: 4,
    kind: 'proceeding',
    hierarchyLevel: 'primary',
    visibility: 'public',
    status: 'completed',
    title: type,
    metadata: {
      stepSeq: step,
      committedStepId: `run_x_step_${String(step).padStart(6, '0')}`,
      type,
      eventId: `evt_${seq}`,
      occurredAt: '2026-01-01T00:00:00.000Z',
      actorId,
      content: '',
      payload,
    },
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:00.000Z',
  };
}

function build(moments: StreamMoment[]) {
  return buildProceedings({ moments, delegates: DELEGATES });
}

function stepVm(moments: StreamMoment[], step: number) {
  return build(moments).find((item) => item.step === step);
}

function procedureOf(moments: StreamMoment[], step: number, type: string) {
  const vm = stepVm(moments, step);
  return vm?.publicItems.find((item) => item.kind === 'procedure_row' && item.event.type === type);
}

describe('floor-request cluster (§16.2)', () => {
  it('lists the requesters recorded by a recognition moment payload', () => {
    const recognition = moment(5, 'chair.speaker_recognized', { requesters: ['del_france', 'del_india', 'del_brazil'] });
    const vm = stepVm([recognition], 5);
    expect(vm?.privateItems).toContainEqual({ kind: 'floor_requests', id: 'floor-requests-5', requesters: ['del_france', 'del_india', 'del_brazil'] });
    // The recognition at step 5 never leaks a floor-request cluster into
    // another step's view.
    expect(build([recognition]).some((step) => step.step === 4 && step.privateItems.some((item) => item.kind === 'floor_requests'))).toBe(false);
  });

  it('accepts cotw.speaker_recognized payloads the same way', () => {
    const recognition = moment(5, 'cotw.speaker_recognized', { requesters: ['del_france', 'del_brazil'] });
    expect(stepVm([recognition], 5)?.privateItems).toContainEqual({ kind: 'floor_requests', id: 'floor-requests-5', requesters: ['del_france', 'del_brazil'] });
  });

  it('never invents requesters when nothing recorded one', () => {
    const unrelated = moment(5, 'chair.ballot_opened', {});
    const vm = stepVm([unrelated], 5);
    expect(vm?.privateItems.some((item) => item.kind === 'floor_requests')).toBe(false);
  });

  it('ignores non-string payload entries in requesters', () => {
    const recognition = moment(5, 'chair.speaker_recognized', { requesters: ['del_france', 42, null] });
    const vm = stepVm([recognition], 5);
    expect(vm?.privateItems).toContainEqual({ kind: 'floor_requests', id: 'floor-requests-5', requesters: ['del_france'] });
    const row = vm?.publicItems.find((item) => item.kind === 'procedure_row');
    expect(row?.kind === 'procedure_row' && row.recognition).toEqual({ requesterCount: 1 });
  });
});

describe('COTW window membership (§16.4)', () => {
  it('marks a cotw speech committed inside an open window after a cotw recognition', () => {
    const moments = [
      moment(10, 'session.cotw_opened', { topic: 'T' }),
      moment(11, 'cotw.speaker_recognized', { requesters: ['del_france'] }, 'del_france'),
      moment(12, 'cotw.speech_committed', {}, 'del_france'),
    ];
    const vm = stepVm(moments, 12);
    const card = vm?.publicItems.find((item) => item.kind === 'speech_card');
    expect(card?.kind === 'speech_card' && card.cotw).toBe(true);
    expect(card?.kind === 'speech_card' && card.moment.kind).toBe('speech');
  });

  it('does not mark a regular speech outside any consultation window', () => {
    const moments = [
      moment(10, 'chair.speaker_recognized', { requesters: ['del_france'] }, 'del_france'),
      moment(11, 'speech.delivered', {}, 'del_france'),
    ];
    const vm = stepVm(moments, 11);
    const card = vm?.publicItems.find((item) => item.kind === 'speech_card');
    expect(card?.kind === 'speech_card' && card.cotw).toBeUndefined();
  });

  it('does not mark a speech inside a window that followed a chair.* recognition', () => {
    const moments = [
      moment(10, 'session.cotw_opened', {}),
      moment(11, 'chair.speaker_recognized', { requesters: ['del_france'] }, 'del_france'),
      moment(12, 'speech.delivered', {}, 'del_france'),
    ];
    const vm = stepVm(moments, 12);
    const card = vm?.publicItems.find((item) => item.kind === 'speech_card');
    expect(card?.kind === 'speech_card' && card.cotw).toBeUndefined();
  });

  it('does not mark a speech after the window closed', () => {
    const moments = [
      moment(10, 'session.cotw_opened', {}),
      moment(11, 'cotw.speaker_recognized', { requesters: ['del_france'] }, 'del_france'),
      moment(12, 'cotw.speech_committed', {}, 'del_france'),
      moment(13, 'session.cotw_closing'),
      moment(14, 'speech.delivered', {}, 'del_france'),
    ];
    const vm = stepVm(moments, 14);
    const card = vm?.publicItems.find((item) => item.kind === 'speech_card');
    expect(card?.kind === 'speech_card' && card.cotw).toBeUndefined();
  });

  it('opens on session.cotw_opened and closes on session.cotw_closing (type-driven, never empty-payload guessing)', () => {
    // A speech inside an open window but with NO cotw recognition recorded
    // is not marked — the chip requires the recognition provenance.
    const openOnly = [moment(1, 'session.cotw_opened', { topic: 'T' }), moment(2, 'cotw.speech_committed', {}, 'del_france')];
    const openVm = stepVm(openOnly, 2);
    const openCard = openVm?.publicItems.find((item) => item.kind === 'speech_card');
    expect(openCard?.kind === 'speech_card' && openCard.cotw).toBeUndefined();
    // A ballot moment with no payload never opens a window.
    const ballot = stepVm([moment(1, 'chair.ballot_opened', {})], 1);
    expect(ballot?.publicItems.some((item) => item.kind === 'speech_card')).toBe(false);
  });
});

describe('recognition provenance (§16.3)', () => {
  it('enriches the recognition procedure row with country and requester count', () => {
    const moments = [moment(10, 'chair.speaker_recognized', { requesters: ['del_france', 'del_india', 'del_brazil'] }, 'del_france')];
    const vm = stepVm(moments, 10);
    const row = vm?.publicItems.find((item) => item.kind === 'procedure_row' && item.event.type === 'chair.speaker_recognized');
    expect(row?.kind === 'procedure_row' && row.recognition).toEqual({ requesterCount: 3 });
    expect(vm?.privateItems).toContainEqual({ kind: 'floor_requests', id: 'floor-requests-10', requesters: ['del_france', 'del_india', 'del_brazil'] });
  });

  it('leaves non-recognition procedure rows untouched', () => {
    const moments = [moment(10, 'chair.ballot_opened', {})];
    const row = procedureOf(moments, 10, 'chair.ballot_opened');
    expect(row?.kind === 'procedure_row' && row.recognition).toBeUndefined();
  });
});

describe('listener-batch cluster (§16.4)', () => {
  it('renders the committed system event as a private listener cluster, not a technical notice', () => {
    const moments = [
      moment(10, 'cotw.speech_committed', {}, 'del_france'),
      moment(11, 'cotw.listener_batch_completed', { listeners: ['del_india', 'del_brazil'], failed: ['del_india'] }),
    ];
    const vm = stepVm(moments, 11);
    expect(vm?.privateItems).toContainEqual({
      kind: 'listener_batch',
      id: 'listener-batch-11',
      listeners: ['del_india', 'del_brazil'],
      failed: ['del_india'],
    });
    expect(vm?.technical).toBeUndefined();
    expect(vm?.publicItems.some((item) => item.kind === 'procedure_row')).toBe(false);
  });

  it('does not fabricate a listener cluster without the committed system event', () => {
    const moments = [moment(10, 'cotw.speech_committed', {}, 'del_france')];
    const vm = stepVm(moments, 10);
    expect(vm?.privateItems.some((item) => item.kind === 'listener_batch')).toBe(false);
  });
});

describe('empty-floor retry vs closure (§16.5)', () => {
  it('keeps the retry row (cotw.empty_floor) and the close row (session.cotw_closing) both visible as neutral procedure rows', () => {
    const moments = [
      moment(10, 'session.cotw_opened', { topic: 'T' }),
      moment(11, 'cotw.empty_floor', {}),
      moment(12, 'session.cotw_closing', {}),
    ];
    const retry = procedureOf(moments, 11, 'cotw.empty_floor');
    const close = procedureOf(moments, 12, 'session.cotw_closing');
    expect(retry?.kind).toBe('procedure_row');
    expect(close?.kind).toBe('procedure_row');
    // No floor-request cluster: the engine recorded no requesters.
    expect(stepVm(moments, 11)?.privateItems.some((item) => item.kind === 'floor_requests')).toBe(false);
    // Neither row is an application error: no failed outcome, no technical.
    expect(stepVm(moments, 11)?.outcome).toBeUndefined();
    expect(stepVm(moments, 11)?.technical).toBeUndefined();
    expect(stepVm(moments, 12)?.outcome).toBeUndefined();
    expect(stepVm(moments, 12)?.technical).toBeUndefined();
  });

  it('renders chair.cotw_closed and chair.fallback_caucus as neutral procedure rows', () => {
    const moments = [
      moment(10, 'session.cotw_opened', {}),
      moment(11, 'chair.cotw_closed', {}),
      moment(12, 'chair.fallback_caucus', {}),
    ];
    expect(procedureOf(moments, 11, 'chair.cotw_closed')?.kind).toBe('procedure_row');
    expect(procedureOf(moments, 12, 'chair.fallback_caucus')?.kind).toBe('procedure_row');
  });
});
