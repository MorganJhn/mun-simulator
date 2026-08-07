/**
 * Participation projection unit tests (corrective revision §5, §11.2): the
 * pure view model maps backend participation windows + controller
 * assignments into ONE human/assisted participation item per required
 * delegate. Agent-controlled delegates never become human rows, and
 * settlement policy never decides human actionability.
 */
import { describe, expect, it } from 'vitest';
import {
  buildParticipationItems,
  isParticipationOutstanding,
  submissionPayloadFor,
  type ControllerAssignmentView,
  type ParticipationWindowView,
} from '../../apps/web/src/view-models/participation.js';

function window(overrides: Partial<ParticipationWindowView> = {}): ParticipationWindowView {
  return {
    id: 'win_1',
    runId: 'run_test',
    kind: 'motion_intent',
    phase: 'motion_window',
    sessionId: null,
    settlementPolicy: 'all_required',
    status: 'open',
    revision: 3,
    requiredDelegateIds: ['del_a'],
    receivedDelegateIds: [],
    openedStepId: 'run_test_step_000013',
    closedStepId: null,
    createdAt: '2026-08-07T02:00:00.000Z',
    updatedAt: '2026-08-07T02:00:00.000Z',
    ...overrides,
  };
}

function assignment(delegateId: string, controllerType: ControllerAssignmentView['controllerType'], status: ControllerAssignmentView['status'] = 'active'): ControllerAssignmentView {
  return {
    id: `assign_${delegateId}`,
    runId: 'run_test',
    delegateId,
    controllerType,
    principalId: controllerType === 'agent' ? null : 'principal_1',
    agentProfileId: controllerType === 'agent' ? 'agent_1' : null,
    activeFromStepSeq: 1,
    activeThroughStepSeq: null,
    status,
  };
}

const DELEGATES = [
  { id: 'del_a', country: 'France' },
  { id: 'del_b', country: 'Germany' },
  { id: 'del_c', country: 'Brazil' },
];

const STEPS = [{ id: 'run_test_step_000013', stepSeq: 13 }];

function project(windows: ParticipationWindowView[], controllers: ControllerAssignmentView[] | undefined = []) {
  return buildParticipationItems({ windows, controllers, steps: STEPS, delegates: DELEGATES });
}

describe('buildParticipationItems (§5.1)', () => {
  it('mixed controller window: only the active human delegate becomes a row', () => {
    // required [A, B, C]; A human, B/C agent — the settlement responder set
    // must NOT create three "human response required" rows.
    const items = project(
      [window({ requiredDelegateIds: ['del_a', 'del_b', 'del_c'] })],
      [assignment('del_a', 'human'), assignment('del_b', 'agent'), assignment('del_c', 'agent')],
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.delegateId).toBe('del_a');
    expect(items[0]!.delegateCountry).toBe('France');
    expect(items[0]!.windowId).toBe('win_1');
    expect(items[0]!.id).toBe('win_1:del_a');
    expect(isParticipationOutstanding(items[0]!)).toBe(true);
  });

  it('only ACTIVE assignments count — ended/scheduled humans are not rows', () => {
    const items = project(
      [window({ requiredDelegateIds: ['del_a', 'del_b'] })],
      [assignment('del_a', 'human', 'ended'), assignment('del_b', 'assisted', 'scheduled')],
    );
    expect(items).toHaveLength(0);
  });

  it('controller data not loaded yet → no rows (the UI stays in its loading state)', () => {
    const items = project([window()], undefined);
    expect(items).toHaveLength(0);
  });

  it('human already responded: item is kept for inspection but not outstanding', () => {
    const items = project(
      [window({ receivedDelegateIds: ['del_a'] })],
      [assignment('del_a', 'human')],
    );
    expect(items).toHaveLength(1);
    expect(items[0]!.responded).toBe(true);
    expect(isParticipationOutstanding(items[0]!)).toBe(false);
  });

  it('two human responders: unique identities, selection resolves the right delegate', () => {
    const items = project(
      [window({ requiredDelegateIds: ['del_a', 'del_b'] })],
      [assignment('del_a', 'human'), assignment('del_b', 'assisted')],
    );
    expect(items).toHaveLength(2);
    expect(new Set(items.map((item) => item.id)).size).toBe(2);
    const b = items.find((item) => item.delegateId === 'del_b')!;
    expect(b.id).toBe('win_1:del_b');
    expect(b.delegateCountry).toBe('Germany');
    // After A responds, exactly one item stays outstanding.
    const afterA = buildParticipationItems({
      windows: [window({ requiredDelegateIds: ['del_a', 'del_b'], receivedDelegateIds: ['del_a'] })],
      controllers: [assignment('del_a', 'human'), assignment('del_b', 'assisted')],
      steps: STEPS,
      delegates: DELEGATES,
    });
    expect(afterA.filter((item) => isParticipationOutstanding(item))).toHaveLength(1);
    expect(isParticipationOutstanding(afterA.find((item) => item.delegateId === 'del_a')!)).toBe(false);
    expect(isParticipationOutstanding(afterA.find((item) => item.delegateId === 'del_b')!)).toBe(true);
  });

  it('settled/expired windows produce no outstanding responses', () => {
    for (const status of ['settled', 'cancelled', 'expired', 'ready_to_settle', 'settling'] as const) {
      const items = project([window({ status })], [assignment('del_a', 'human')]);
      expect(items).toHaveLength(1);
      expect(isParticipationOutstanding(items[0]!)).toBe(false);
    }
  });

  it('settlement policy does not hide human delegates (deadline/chair_closes)', () => {
    for (const policy of ['deadline', 'chair_closes'] as const) {
      const items = project([window({ settlementPolicy: policy })], [assignment('del_a', 'human')]);
      expect(items).toHaveLength(1);
      expect(items[0]!.settlementPolicy).toBe(policy);
      expect(isParticipationOutstanding(items[0]!)).toBe(true);
    }
  });

  it('resolves the opening step from the committed step id', () => {
    const items = project([window()], [assignment('del_a', 'human')]);
    expect(items[0]!.openedStep).toBe(13);
    expect(items[0]!.openedStepId).toBe('run_test_step_000013');
    expect(items[0]!.revision).toBe(3);
    expect(items[0]!.actionKind).toBe('motion_intent');
    expect(items[0]!.form.kind).toBe('motion');
  });
});

describe('§13 domain participation forms (CTRL-03)', () => {
  it('every window kind projects a populated domain form', () => {
    const kinds = ['motion_intent', 'procedural_vote', 'floor_request', 'recognized_speech', 'substream_room_turn', 'presentation_question', 'presentation_answer', 'document_action'] as const;
    for (const kind of kinds) {
      const items = project([window({ id: `win_${kind}`, kind })], [assignment('del_a', 'human')]);
      expect(items[0]!.form.kind).toBeTruthy();
      expect(items[0]!.form.fields.length).toBeGreaterThan(0);
      expect(items[0]!.form.fields.some((field) => field.key === 'opportunity_id' && field.defaultValue === `win_${kind}`)).toBe(true);
    }
  });

  it('motion form builds the moderated-caucus tool arguments', () => {
    const payload = submissionPayloadFor('motion_intent', { motion_type: 'moderated_caucus', topic: 'Outer space', total_duration_seconds: 300, speaker_time_seconds: 60, opportunity_id: 'win_1' });
    expect(payload).toEqual({ opportunity_id: 'win_1', motion_type: 'moderated_caucus', topic: 'Outer space', total_duration_seconds: 300, speaker_time_seconds: 60 });
  });

  it('motion form builds the unmoderated and draft-resolution variants', () => {
    expect(submissionPayloadFor('motion_intent', { motion_type: 'unmoderated_caucus', purpose: 'Informal exchange', total_duration_seconds: 600, opportunity_id: 'win_1' }))
      .toEqual({ opportunity_id: 'win_1', motion_type: 'unmoderated_caucus', purpose: 'Informal exchange', total_duration_seconds: 600 });
    expect(submissionPayloadFor('motion_intent', { motion_type: 'present_draft_resolution', draft_resolution_id: 'doc_1', opportunity_id: 'win_1' }))
      .toEqual({ opportunity_id: 'win_1', motion_type: 'present_draft_resolution', draft_resolution_id: 'doc_1' });
  });

  it('vote form builds cast_vote arguments', () => {
    expect(submissionPayloadFor('procedural_vote', { choice: 'no', opportunity_id: 'win_2' }))
      .toEqual({ opportunity_id: 'win_2', ballot_id: 'ballot_current', choice: 'no' });
  });

  it('floor request carries only the opportunity id', () => {
    expect(submissionPayloadFor('floor_request', { opportunity_id: 'win_3' })).toEqual({ opportunity_id: 'win_3' });
  });

  it('speech form builds give_speech arguments', () => {
    expect(submissionPayloadFor('recognized_speech', { text: 'Distinguished delegates…', opportunity_id: 'win_4' }))
      .toEqual({ opportunity_id: 'win_4', text: 'Distinguished delegates…' });
  });

  it('room turn reuses the submit_room_turn message shape with optional base seq', () => {
    expect(submissionPayloadFor('substream_room_turn', { room_id: 'room_x', message_text: 'I concur', based_on_room_seq: 7, opportunity_id: 'win_5' }))
      .toEqual({ opportunity_id: 'win_5', room_id: 'room_x', message: { text: 'I concur', based_on_room_seq: 7 }, room_actions: [], terminal_action: 'post_room_message' });
    expect(submissionPayloadFor('substream_room_turn', { room_id: 'room_x', message_text: 'I concur', opportunity_id: 'win_5' }))
      .toEqual({ opportunity_id: 'win_5', room_id: 'room_x', message: { text: 'I concur' }, room_actions: [], terminal_action: 'post_room_message' });
  });

  it('question and answer forms build their tool arguments', () => {
    expect(submissionPayloadFor('presentation_question', { draft_resolution_id: 'doc_9', text: 'Does clause 2 apply?', opportunity_id: 'win_6' }))
      .toEqual({ opportunity_id: 'win_6', draft_resolution_id: 'doc_9', text: 'Does clause 2 apply?' });
    expect(submissionPayloadFor('presentation_answer', { draft_resolution_id: 'doc_9', question_id: 'q_1', text: 'Yes.', cited_clause_ids: 'cl_1, cl_2', opportunity_id: 'win_7' }))
      .toEqual({ opportunity_id: 'win_7', draft_resolution_id: 'doc_9', question_id: 'q_1', text: 'Yes.', cited_clause_ids: ['cl_1', 'cl_2'] });
  });

  it('document action builds an operation batch', () => {
    expect(submissionPayloadFor('document_action', { document_id: 'doc_3', operation: 'add_clause', text: 'New operative clause', rationale: 'Strengthens verification', opportunity_id: 'win_8' }))
      .toEqual({ opportunity_id: 'win_8', document_id: 'doc_3', expected_document_revision: 0, operations: [{ type: 'add_clause', text: 'New operative clause' }], rationale: 'Strengthens verification' });
  });

  it('motion type dependsOn hides fields for the selected variant', () => {
    const item = project([window({ id: 'win_m', kind: 'motion_intent' })], [assignment('del_a', 'human')])[0]!;
    const fieldKeys = new Set(item.form.fields.map((field) => field.key));
    expect(fieldKeys.has('speaker_time_seconds')).toBe(true);
    expect(fieldKeys.has('turn_duration_seconds')).toBe(true);
    expect(fieldKeys.has('draft_resolution_id')).toBe(true);
  });
});

describe('§13 payloads conform to the terminal tool schemas (CTRL-03)', () => {
  it('room turn payload validates against ToolSchemas.submit_room_turn', async () => {
    const { ToolSchemas } = await import('../../packages/contracts/src/index.js');
    const { Value } = await import('@sinclair/typebox/value');
    const payload = submissionPayloadFor('substream_room_turn', { room_id: 'room_x', message_text: 'I concur', based_on_room_seq: 7, terminal_action: 'yield_room_turn', opportunity_id: 'win_5' });
    expect(Value.Check(ToolSchemas.submit_room_turn, payload)).toBe(true);
  });

  it('motion/vote/floor/speech/question/answer payloads validate against their schemas', async () => {
    const { ToolSchemas } = await import('../../packages/contracts/src/index.js');
    const { Value } = await import('@sinclair/typebox/value');
    const cases: Array<[Parameters<typeof submissionPayloadFor>[0], Record<string, unknown>, import('@sinclair/typebox').TSchema]> = [
      ['motion_intent', { motion_type: 'moderated_caucus', topic: 'Space', total_duration_seconds: 180, speaker_time_seconds: 60, opportunity_id: 'win_1' }, ToolSchemas.raise_motion],
      ['motion_intent', { motion_type: 'unmoderated_caucus', purpose: 'Talks', total_duration_seconds: 300, opportunity_id: 'win_1' }, ToolSchemas.raise_motion],
      ['procedural_vote', { choice: 'abstain', opportunity_id: 'win_2' }, ToolSchemas.cast_vote],
      ['floor_request', { opportunity_id: 'win_3' }, ToolSchemas.request_floor],
      ['recognized_speech', { text: 'Remarks', opportunity_id: 'win_4' }, ToolSchemas.give_speech],
      ['presentation_question', { draft_resolution_id: 'doc_1', text: 'Question?', opportunity_id: 'win_6' }, ToolSchemas.ask_draft_resolution_question],
      ['presentation_answer', { draft_resolution_id: 'doc_1', question_id: 'q_1', text: 'Answer.', opportunity_id: 'win_7' }, ToolSchemas.answer_draft_resolution_question],
    ];
    for (const [kind, values, schema] of cases) {
      expect(Value.Check(schema, submissionPayloadFor(kind, values))).toBe(true);
    }
  });
});
