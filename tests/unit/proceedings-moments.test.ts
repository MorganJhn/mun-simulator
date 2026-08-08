/**
 * §remediation S2: the proceedings view model derives from stream moments.
 * These tests lock the moment-driven contracts: step association via
 * projection metadata, live vs terminal activity status, outcome last-wins,
 * control notices as subordinate private rows, listener clusters, and the
 * bounded `momentEvents` reconstruction. The v1 record layer never feeds
 * the default screen.
 */
import { describe, expect, it } from 'vitest';
import { buildProceedings, momentEvents, momentStepSeq, proceedingsDefaultOpenStep, proceedingsMomentStep } from '../../apps/web/src/view-models/proceedings.js';
import type { Delegate, StreamMoment } from '../../apps/web/src/types.js';

const DELEGATES: Delegate[] = [
  { id: 'del_france', country: 'France', rosterPosition: 1, speakingCount: 2 },
  { id: 'del_india', country: 'India', rosterPosition: 2, speakingCount: 0 },
];

let seq = 0;

function moment(kind: StreamMoment['kind'], step: number, overrides: Partial<StreamMoment> = {}): StreamMoment {
  seq += 1;
  const type = overrides.title ?? 'moment';
  const baseMeta = {
    stepSeq: step,
    committedStepId: `run_x_step_${String(step).padStart(6, '0')}`,
    type,
    eventId: `evt_${seq}`,
    occurredAt: '2026-01-01T00:00:00.000Z',
    actorId: null,
    content: '',
    payload: {},
  };
  const mergedMeta = { ...baseMeta, ...(overrides.metadata as Record<string, unknown> | undefined) };
  const { metadata: _ignored, ...rest } = overrides;
  return {
    id: `m_${seq}`,
    runId: 'run_x',
    firstStreamSeq: seq,
    lastStreamSeq: seq,
    revision: 1,
    projectionVersion: 4,
    kind,
    hierarchyLevel: 'primary',
    visibility: 'public',
    status: 'completed',
    title: type,
    metadata: mergedMeta,
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:00.000Z',
    ...rest,
  };
}

function proceeding(step: number, type: string, payload: Record<string, unknown> = {}, actorId: string | null = null): StreamMoment {
  return moment('proceeding', step, {
    title: type,
    metadata: { type, payload, actorId },
  });
}

function stepBoundary(step: number, phaseAfter: string, stepType = '', summary = ''): StreamMoment {
  return moment('step_boundary', step, {
    title: 'Step committed',
    summary,
    metadata: { stepSeq: step, committedStepId: `run_x_step_${String(step).padStart(6, '0')}`, phaseAfter, type: stepType },
  });
}

function activity(step: number, title: string, status: StreamMoment['status'], actorId: string, activityId = `act_${seq}`): StreamMoment {
  return moment('activity', step, { title, status, actorId, activityId, startedAt: '2026-01-01T00:00:00.000Z', ...(status === 'completed' ? { completedAt: '2026-01-01T00:00:01.000Z' } : {}) });
}

describe('step association (§remediation S2)', () => {
  it('groups moments by projection stepSeq, ordered by stream sequence', () => {
    const moments = [
      stepBoundary(1, 'motion_window', 'motion.window_closed'),
      proceeding(1, 'chair.ballot_opened'),
      stepBoundary(2, 'speaker_flow'),
      proceeding(2, 'speech.delivered', {}, 'del_france'),
      proceeding(1, 'motion.submitted', { motionId: 'm1' }), // late moment of step 1
    ];
    const stepsVm = buildProceedings({ moments, delegates: DELEGATES });
    expect(stepsVm.map((step) => step.step)).toEqual([1, 2]);
    const step1 = stepsVm[0]!;
    expect(step1.stepLabel).toBe('COLLECTING MOTIONS');
    expect(stepsVm[1]!.stepLabel).toBe('speaker flow'); // phase fallback without a step type
    expect(step1.summary).toBe('');
    expect(step1.publicItems.map((item) => item.id)).toEqual([expect.stringMatching(/^moment-/), expect.stringMatching(/^moment-/)]);
  });

  it('lands notices without their own step in the containing step', () => {
    const moments = [
      stepBoundary(1, 'opening'),
      moment('control_notice', 1, { title: 'control.play_next_requested' }),
      proceeding(1, 'chair.ballot_opened'),
    ];
    const stepsVm = buildProceedings({ moments, delegates: DELEGATES });
    expect(stepsVm).toHaveLength(1);
    expect(stepsVm[0]!.privateItems).toContainEqual({
      kind: 'notice',
      id: expect.stringMatching(/^notice-/),
      label: 'Play next requested',
      time: '2026-01-01T00:00:00.000Z',
    });
  });

  it('exposes the moment step helpers used by cursors', () => {
    const m = proceeding(7, 'speech.delivered');
    expect(momentStepSeq(m)).toBe(7);
    expect(proceedingsMomentStep(m)).toBe(7);
    expect(momentStepSeq(moment('activity', 3, { title: 'x' }))).toBe(3);
  });
});

describe('live vs terminal activity status (§10.6)', () => {
  it('running activity moments render as running bundles; completed as completed', () => {
    const moments = [
      activity(3, 'draft_speech', 'running', 'del_france', 'act_live'),
      activity(3, 'research_assignment', 'completed', 'del_india', 'act_done'),
    ];
    const stepsVm = buildProceedings({ moments, delegates: DELEGATES });
    const bundles = stepsVm[0]!.privateItems.filter((item) => item.kind === 'activity_row').map((item) => item.bundle);
    const live = bundles.find((bundle) => bundle.activityId === 'act_live')!;
    const done = bundles.find((bundle) => bundle.activityId === 'act_done')!;
    expect(live.status).toBe('running');
    expect(done.status).toBe('completed');
    expect(done.presentLabel).not.toBe('');
  });

  it('failed and cancelled activity moments never read as running', () => {
    const moments = [
      activity(4, 'draft_speech', 'failed', 'del_france', 'act_fail'),
      activity(4, 'draft_speech', 'cancelled', 'del_india', 'act_cancel'),
    ];
    const bundles = buildProceedings({ moments, delegates: DELEGATES })[0]!.privateItems.filter((item) => item.kind === 'activity_row').map((item) => item.bundle);
    expect(bundles.find((bundle) => bundle.activityId === 'act_fail')!.status).toBe('failed');
    expect(bundles.find((bundle) => bundle.activityId === 'act_cancel')!.status).toBe('cancelled');
  });
});

describe('outcome last-wins (§10.3)', () => {
  it('the latest result-type moment in a step wins the outcome', () => {
    const moments = [
      proceeding(5, 'chair.motion_rejected', {}, null),
      proceeding(5, 'chair.ballot_opened'),
      proceeding(5, 'motion.ordered', {}, null),
    ];
    const step = buildProceedings({ moments, delegates: DELEGATES })[0]!;
    expect(step.outcome?.title).toBe('Motions ordered');
    expect(step.outcome?.status).toBe('success');
  });

  it('a failed outcome derives from the committed content, not the type', () => {
    const moments = [proceeding(5, 'chair.ballot_result', {}, null)];
    moments[0]!.metadata.content = 'The motion is rejected: 12 no votes.';
    const step = buildProceedings({ moments, delegates: DELEGATES })[0]!;
    expect(step.outcome?.status).toBe('failed');
  });

  it('non-result types never fabricate an outcome', () => {
    const moments = [proceeding(5, 'speech.delivered', {}, 'del_france')];
    const step = buildProceedings({ moments, delegates: DELEGATES })[0]!;
    expect(step.outcome).toBeUndefined();
  });
});

describe('listener clusters and technical notices', () => {
  it('listener_cluster moments pair listener ids, actors and statuses into rows', () => {
    const cluster = moment('listener_cluster', 6, {
      title: 'Listener cluster',
      summary: '2 listener(s)',
      status: 'running',
      metadata: {
        listenerActivityIds: ['act_a', 'act_b'],
        listenerActorIds: ['del_india', 'del_france'],
        listenerStatuses: { act_a: 'running', act_b: 'completed' },
      },
    });
    const stepsVm = buildProceedings({ moments: [cluster], delegates: DELEGATES });
    const clusterItem = stepsVm[0]!.privateItems.find((item) => item.kind === 'concurrent_cluster');
    expect(clusterItem?.kind === 'concurrent_cluster' && clusterItem.rows).toEqual([
      { id: 'amb-act_a', activityId: 'act_a', delegateId: 'del_india', country: 'India', label: 'Listening', pastLabel: 'Listened', status: 'running', startedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'amb-act_b', activityId: 'act_b', delegateId: 'del_france', country: 'France', label: 'Listening', pastLabel: 'Listened', status: 'completed' },
    ]);
  });

  it('only failed/cancelled attempts surface as step technical notices', () => {
    const failed = moment('technical_notice', 7, { title: 'tool_call_failed', status: 'failed', summary: 'retry exhausted' });
    const quiet = moment('technical_notice', 7, { title: 'attempt_started', status: 'running', summary: 'working' });
    const stepsVm = buildProceedings({ moments: [quiet, failed], delegates: DELEGATES });
    const step = stepsVm[0]!;
    expect(step.technical).toEqual({
      id: expect.stringMatching(/^tech-/),
      label: 'tool_call_failed',
      text: 'retry exhausted',
      time: '2026-01-01T00:00:00.000Z',
      severity: 'warning',
    });
    expect(step.privateItems.some((item) => item.kind === 'activity_row' && item.bundle.activityId === 'attempt_started')).toBe(false);
  });
});

describe('proceedingsDefaultOpenStep', () => {
  it('opens the live step for a running run, the last step for a terminal run', () => {
    const stepsVm = buildProceedings({
      moments: [stepBoundary(1, 'opening'), stepBoundary(2, 'speaker_flow')],
      delegates: DELEGATES,
    });
    expect(proceedingsDefaultOpenStep(stepsVm, 2, false)).toBe(2);
    expect(proceedingsDefaultOpenStep(stepsVm, 2, true)).toBe(2);
    expect(proceedingsDefaultOpenStep(stepsVm, 5, false)).toBe(5);
  });
});

describe('question exchanges (§17.3)', () => {
  it('renders the selection and its resolution as two committed rows', () => {
    const exchange = moment('question_exchange', 4, {
      title: 'Question on the draft resolution',
      status: 'completed',
      metadata: {
        stepSeq: 4,
        committedStepId: 'run_x_step_000004',
        type: 'document.question_selected',
        eventId: 'evt_sel',
        occurredAt: '2026-01-01T00:00:02.000Z',
        actorId: 'del_india',
        content: 'India asks about Clause 4.',
        payload: { questionId: 'q_1', text: 'India asks about Clause 4.' },
        questionId: 'q_1',
        resolutionType: 'document.question_answered',
        resolutionContent: 'France answers jointly.',
        resolutionEventId: 'evt_ans',
        resolutionActorId: 'del_france',
        resolutionOccurredAt: '2026-01-01T00:00:05.000Z',
        resolutionPayload: { questionId: 'q_1', text: 'France answers jointly.' },
      },
    });
    const stepsVm = buildProceedings({ moments: [exchange], delegates: DELEGATES });
    const items = stepsVm[0]!.publicItems.filter((item) => item.kind === 'question_exchange');
    expect(items).toHaveLength(2);
    const [selection, resolution] = items as [typeof items[number], typeof items[number]];
    expect(selection.id).toMatch(/^moment-m_\d+$/);
    expect(resolution.id).toBe(`${selection.id}-res`);
    const selectionEvent = selection.moment.publicCards[0]!.event;
    expect(selectionEvent.type).toBe('document.question_selected');
    expect(selectionEvent.actorId).toBe('del_india');
    expect(selectionEvent.content).toContain('India asks');
    const resolutionEvent = resolution.moment.publicCards[0]!.event;
    expect(resolutionEvent.type).toBe('document.question_answered');
    expect(resolutionEvent.actorId).toBe('del_france');
    expect(resolutionEvent.payload.questionId).toBe('q_1');
    expect(resolutionEvent.eventSeq).toBe(exchange.lastStreamSeq);
  });

  it('momentEvents includes both the selection and the resolution events', () => {
    const exchange = moment('question_exchange', 4, {
      status: 'completed',
      metadata: {
        stepSeq: 4,
        committedStepId: 'run_x_step_000004',
        type: 'document.question_selected',
        eventId: 'evt_sel',
        occurredAt: '2026-01-01T00:00:02.000Z',
        actorId: 'del_india',
        content: 'India asks.',
        payload: { questionId: 'q_1' },
        questionId: 'q_1',
        resolutionType: 'document.question_answered',
        resolutionContent: 'France answers.',
        resolutionEventId: 'evt_ans',
        resolutionActorId: 'del_france',
        resolutionOccurredAt: '2026-01-01T00:00:05.000Z',
        resolutionPayload: { questionId: 'q_1' },
      },
    });
    const events = momentEvents([exchange]);
    expect(events.map((event) => event.type)).toEqual(['document.question_selected', 'document.question_answered']);
    expect(events[1]!.id).toBe('evt_ans');
  });
});

describe('momentEvents (§remediation S2)', () => {
  it('reconstructs only the public-narrative moments, bounded to the loaded set', () => {
    const moments = [
      proceeding(1, 'speech.delivered', { speechText: 'hello' }, 'del_france'),
      proceeding(1, 'cotw.listener_batch_completed', { listeners: ['del_india'], failed: [] }),
      activity(1, 'draft_speech', 'running', 'del_india'),
      stepBoundary(1, 'speaker_flow'),
    ];
    const events = momentEvents(moments);
    expect(events).toHaveLength(2);
    expect(events[0]!.type).toBe('speech.delivered');
    expect(events[0]!.payload.speechText).toBe('hello');
    expect(events[0]!.actorId).toBe('del_france');
    expect(events[0]!.eventSeq).toBe(moments[0]!.firstStreamSeq);
    expect(events[1]!.type).toBe('cotw.listener_batch_completed');
  });

  it('preserves stream order (sorting is the moment walk, not the reconstruction)', () => {
    const later = proceeding(2, 'speech.delivered', {}, 'del_india');
    const earlier = proceeding(1, 'speech.delivered', {}, 'del_france');
    // Input deliberately out of order — the caller sorts; the reconstruction
    // must not depend on input order assumptions beyond the moments' seqs.
    expect(momentEvents([later, earlier]).map((event) => event.eventSeq)).toEqual([later.firstStreamSeq, earlier.firstStreamSeq]);
  });
});
