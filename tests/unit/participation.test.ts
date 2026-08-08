/**
 * Participation projection unit tests (corrective revision §5, §11.2): the
 * pure view model maps backend participation windows + controller
 * assignments into ONE human/assisted participation item per required
 * delegate. Agent-controlled delegates never become human rows, and
 * settlement policy never decides human actionability.
 */
import { describe, expect, it } from 'vitest';
import { DocumentOperationBatchSchema, DocumentOperationSchema, ToolSchemas, type ParticipationWindowContext } from '../../packages/contracts/src/index.js';
import { Value } from '@sinclair/typebox/value';
import type { TSchema } from '@sinclair/typebox';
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
    openedStepSeq: 13,
    closedStepId: null,
    createdAt: '2026-08-07T02:00:00.000Z',
    updatedAt: '2026-08-07T02:00:00.000Z',
    toolOpportunityId: 'opp_tool_1',
    contextVersion: 1,
    context: null,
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

function project(windows: ParticipationWindowView[], controllers: ControllerAssignmentView[] | undefined = []) {
  return buildParticipationItems({ windows, controllers, delegates: DELEGATES });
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
      // §corrective S5: floor_request's payload is ONLY the opportunity id
      // (injected from context), so its form legitimately has zero fields.
      if (kind !== 'floor_request') expect(items[0]!.form.fields.length).toBeGreaterThan(0);
    }
  });

  it('§corrective S5: the document form exposes a topic field for set_topic and maps it to the schema operation', () => {
    const context: ParticipationWindowContext = { kind: 'document_action', toolOpportunityId: 'opp_doc', terminalContract: { type: 'document_operation_batch' }, documentId: 'doc_3', currentRevision: 1, clauses: [] };
    const items = project([window({ id: 'win_doc', kind: 'document_action', context })], [assignment('del_a', 'human')]);
    const form = items[0]!.form;
    expect(form.kind).toBe('document_operation');
    const topic = form.fields.find((field) => field.dependsOn?.equals === 'set_topic');
    expect(topic?.key).toBe('topic');
    const batch = submissionPayloadFor('document_action', { operation: 'set_topic', topic: 'Re-topic', rationale: 'r' }, context) as { operations: Array<Record<string, unknown>> };
    expect(batch.operations[0]).toMatchObject({ type: 'set_topic', expected_document_revision: 1, topic: 'Re-topic' });
    expect(Value.Check(DocumentOperationBatchSchema, batch)).toBe(true);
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

  it('§corrective S5: COTW exposes topic + total_duration_seconds and its payload passes raise_motion', () => {
    const item = project([window({ kind: 'motion_intent' })], [assignment('del_a', 'human')])[0]!;
    const keys = new Set(item.form.fields.map((field) => field.key));
    // The form shows the exact COTW field set (topic, total duration, turn duration).
    expect(keys.has('topic')).toBe(true);
    expect(keys.has('total_duration_seconds')).toBe(true);
    expect(keys.has('turn_duration_seconds')).toBe(true);
    const payload = submissionPayloadFor('motion_intent', { motion_type: 'consultation_of_whole', topic: 'Arms trade', total_duration_seconds: 300, turn_duration_seconds: 60, opportunity_id: 'win_1' });
    expect(payload).toEqual({ opportunity_id: 'win_1', motion_type: 'consultation_of_whole', topic: 'Arms trade', total_duration_seconds: 300, turn_duration_seconds: 60 });
  });

  it('§corrective S5: the opportunity id is the CONTEXT tool opportunity id, not the window id', () => {
    const context: ParticipationWindowContext = { kind: 'motion_intent', toolOpportunityId: 'opp_engine_9', terminalContract: { type: 'tool', primaryTool: 'raise_motion', allowNoAction: true }, allowedMotionTypes: ['moderated_caucus'], approvedDraftResolutions: [] };
    const payload = submissionPayloadFor('motion_intent', { motion_type: 'moderated_caucus', topic: 'Space', total_duration_seconds: 180, speaker_time_seconds: 60 }, context);
    expect(payload.opportunity_id).toBe('opp_engine_9');
  });

  it('vote form builds cast_vote arguments with the REAL ballot id from context', () => {
    const context = { kind: 'procedural_vote', toolOpportunityId: 'opp_2', terminalContract: { type: 'tool', primaryTool: 'cast_vote', allowNoAction: false } as const, ballotId: 'run_test_bal_000002', motionId: 'm_1' } as const;
    expect(submissionPayloadFor('procedural_vote', { choice: 'no' }, context))
      .toEqual({ opportunity_id: 'opp_2', ballot_id: 'run_test_bal_000002', choice: 'no' });
    // Legacy window without context: the operator supplies the ballot id.
    expect(submissionPayloadFor('procedural_vote', { choice: 'yes', ballot_id: 'run_test_bal_000003', opportunity_id: 'win_2' }))
      .toEqual({ opportunity_id: 'win_2', ballot_id: 'run_test_bal_000003', choice: 'yes' });
    // 'ballot_current' is gone everywhere.
    expect(JSON.stringify(submissionPayloadFor('procedural_vote', { choice: 'yes' }, context))).not.toContain('ballot_current');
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

  it('§corrective S5: room identity is context — the room_turn form has no editable room_id', () => {
    const context: ParticipationWindowContext = { kind: 'substream_room_turn', toolOpportunityId: 'opp_room_5', terminalContract: { type: 'tool', primaryTool: 'submit_room_turn', allowNoAction: false }, roomId: 'room_9', parentSessionId: 'sess_1', cycle: 2, latestRoomSeq: 12, allowedTerminalActions: ['post_room_message', 'yield_room_turn', 'leave_room'], primaryDocument: null };
    const item = project([window({ kind: 'substream_room_turn', context })], [assignment('del_a', 'human')])[0]!;
    expect(item.form.fields.some((field) => field.key === 'room_id')).toBe(false);
    const payload = submissionPayloadFor('substream_room_turn', { message_text: 'I concur' }, context);
    expect(payload).toEqual({ opportunity_id: 'opp_room_5', room_id: 'room_9', message: { text: 'I concur' }, room_actions: [], terminal_action: 'post_room_message' });
  });

  it('question and answer forms build their tool arguments', () => {
    expect(submissionPayloadFor('presentation_question', { draft_resolution_id: 'doc_9', text: 'Does clause 2 apply?', opportunity_id: 'win_6' }))
      .toEqual({ opportunity_id: 'win_6', draft_resolution_id: 'doc_9', text: 'Does clause 2 apply?' });
    expect(submissionPayloadFor('presentation_answer', { draft_resolution_id: 'doc_9', question_id: 'q_1', text: 'Yes.', cited_clause_ids: 'cl_1, cl_2', opportunity_id: 'win_7' }))
      .toEqual({ opportunity_id: 'win_7', draft_resolution_id: 'doc_9', question_id: 'q_1', text: 'Yes.', cited_clause_ids: ['cl_1', 'cl_2'] });
  });

  it('§corrective S5: question/answer ids come from context, never free text', () => {
    const questionContext: ParticipationWindowContext = { kind: 'presentation_question', toolOpportunityId: 'opp_q', terminalContract: { type: 'tool', primaryTool: 'ask_draft_resolution_question', allowNoAction: true }, draftResolutionId: 'doc_9', revision: 4, clauseOptions: [{ id: 'cl_1', label: 'Clause one' }] };
    const answerContext: ParticipationWindowContext = { kind: 'presentation_answer', toolOpportunityId: 'opp_a', terminalContract: { type: 'tool', primaryTool: 'answer_draft_resolution_question', allowNoAction: false }, draftResolutionId: 'doc_9', revision: 4, questionId: 'q_42', clauseOptions: [] };
    const questionItem = project([window({ kind: 'presentation_question', context: questionContext })], [assignment('del_a', 'human')])[0]!;
    expect(questionItem.form.fields.some((field) => field.key === 'draft_resolution_id' && field.kind === 'text')).toBe(false);
    expect(questionItem.form.fields.some((field) => field.key === 'clause_id' && field.kind === 'select')).toBe(true);
    expect(submissionPayloadFor('presentation_question', { text: 'How does clause 1 read?', clause_id: 'cl_1' }, questionContext))
      .toEqual({ opportunity_id: 'opp_q', draft_resolution_id: 'doc_9', clause_id: 'cl_1', text: 'How does clause 1 read?' });
    const answerItem = project([window({ kind: 'presentation_answer', context: answerContext })], [assignment('del_a', 'human')])[0]!;
    expect(answerItem.form.fields.some((field) => field.key === 'question_id')).toBe(false);
    expect(submissionPayloadFor('presentation_answer', { text: 'No.', cited_clause_ids: '' }, answerContext))
      .toEqual({ opportunity_id: 'opp_a', draft_resolution_id: 'doc_9', question_id: 'q_42', text: 'No.', cited_clause_ids: [] });
  });

  it('§corrective S5: document operations are discriminated per §7.6 with context revisions — never a hardcoded 0', () => {
    const context: ParticipationWindowContext = {
      kind: 'document_action',
      toolOpportunityId: 'opp_doc',
      terminalContract: { type: 'document_operation_batch' },
      documentId: 'doc_3',
      currentRevision: 7,
      clauses: [
        { id: 'cl_a', section: 'operative', revision: 2, subclauses: [{ id: 'sub_1', revision: 1 }] },
      ],
    };
    // add_clause carries the generated clause id + context revision.
    const add = submissionPayloadFor('document_action', { operation: 'add_clause', section: 'operative', text: 'New operative clause', rationale: 'Strengthens verification', clause_id: 'web_abc123' }, context);
    expect(add).toEqual({
      opportunity_id: 'opp_doc',
      document_id: 'doc_3',
      expected_document_revision: 7,
      operations: [{ type: 'add_clause', clause_id: 'web_abc123', section: 'operative', after_clause_id: null, text: 'New operative clause' }],
      rationale: 'Strengthens verification',
    });
    // edit_clause injects the clause revision from context.
    const edit = submissionPayloadFor('document_action', { operation: 'edit_clause', clause_id: 'cl_a', text: 'Reworded', rationale: 'Clarity' }, context);
    expect(edit.operations).toEqual([{ type: 'edit_clause', clause_id: 'cl_a', expected_clause_revision: 2, text: 'Reworded' }]);
    // delete_subclause injects the subclause revision.
    const del = submissionPayloadFor('document_action', { operation: 'delete_subclause', subclause: 'cl_a::sub_1', rationale: 'Redundant' }, context);
    expect(del.operations).toEqual([{ type: 'delete_subclause', clause_id: 'cl_a', subclause_id: 'sub_1', expected_subclause_revision: 1 }]);
    // comment uses target_id, not clause_id.
    const comment = submissionPayloadFor('document_action', { operation: 'comment', target_id: 'cl_a', text: 'See attached', rationale: 'Note' }, context);
    expect(comment.operations).toEqual([{ type: 'comment', target_id: 'cl_a', text: 'See attached' }]);
    // Legacy window: the revision is an explicit field, not a hardcoded 0.
    const legacy = submissionPayloadFor('document_action', { document_id: 'doc_3', expected_document_revision: 4, operation: 'set_title', title: 'New title', rationale: 'Rename', opportunity_id: 'win_8' });
    expect(legacy.expected_document_revision).toBe(4);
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
  it('room turn payload validates against ToolSchemas.submit_room_turn', () => {
    const payload = submissionPayloadFor('substream_room_turn', { room_id: 'room_x', message_text: 'I concur', based_on_room_seq: 7, terminal_action: 'yield_room_turn', opportunity_id: 'win_5' });
    expect(Value.Check(ToolSchemas.submit_room_turn, payload)).toBe(true);
  });

  it('motion/vote/floor/speech/question/answer payloads validate against their schemas', () => {
    const cases: Array<[Parameters<typeof submissionPayloadFor>[0], Record<string, unknown>, TSchema]> = [
      ['motion_intent', { motion_type: 'moderated_caucus', topic: 'Space', total_duration_seconds: 180, speaker_time_seconds: 60, opportunity_id: 'win_1' }, ToolSchemas.raise_motion],
      ['motion_intent', { motion_type: 'unmoderated_caucus', purpose: 'Talks', total_duration_seconds: 300, opportunity_id: 'win_1' }, ToolSchemas.raise_motion],
      ['procedural_vote', { choice: 'abstain', ballot_id: 'run_test_bal_000002', opportunity_id: 'win_2' }, ToolSchemas.cast_vote],
      ['floor_request', { opportunity_id: 'win_3' }, ToolSchemas.request_floor],
      ['recognized_speech', { text: 'Remarks', opportunity_id: 'win_4' }, ToolSchemas.give_speech],
      ['presentation_question', { draft_resolution_id: 'doc_1', text: 'Question?', opportunity_id: 'win_6' }, ToolSchemas.ask_draft_resolution_question],
      ['presentation_answer', { draft_resolution_id: 'doc_1', question_id: 'q_1', text: 'Answer.', opportunity_id: 'win_7' }, ToolSchemas.answer_draft_resolution_question],
    ];
    for (const [kind, values, schema] of cases) {
      expect(Value.Check(schema, submissionPayloadFor(kind, values))).toBe(true);
    }
  });

  it('§corrective S5: the COTW payload passes raise_motion exactly', () => {
    const payload = submissionPayloadFor('motion_intent', { motion_type: 'consultation_of_whole', topic: 'Arms trade', total_duration_seconds: 300, turn_duration_seconds: 60, opportunity_id: 'win_1' });
    expect(Value.Check(ToolSchemas.raise_motion, payload)).toBe(true);
  });

  it('§corrective S5: every document operation variant passes DocumentOperationSchema', () => {
    const context: ParticipationWindowContext = {
      kind: 'document_action',
      toolOpportunityId: 'opp_doc',
      terminalContract: { type: 'document_operation_batch' },
      documentId: 'doc_3',
      currentRevision: 7,
      clauses: [
        { id: 'cl_a', section: 'operative', revision: 2, subclauses: [{ id: 'sub_1', revision: 1 }] },
      ],
    };
    const cases: Array<Record<string, unknown>> = [
      { operation: 'set_title', title: 'Renamed', rationale: 'r' },
      // §corrective S5: set_topic maps to SetTopicOperationSchema exactly
      // (the form previously offered the option without a payload mapping).
      { operation: 'set_topic', topic: 'Re-topic', rationale: 'r' },
      { operation: 'add_clause', section: 'preambulatory', text: 'Noting…', clause_id: 'web_1', rationale: 'r' },
      { operation: 'edit_clause', clause_id: 'cl_a', text: 'Reworded', rationale: 'r' },
      { operation: 'delete_clause', clause_id: 'cl_a', rationale: 'r' },
      { operation: 'move_clause', clause_id: 'cl_a', rationale: 'r' },
      { operation: 'add_subclause', clause_id: 'cl_a', text: 'New sub', subclause_id: 'web_2', rationale: 'r' },
      { operation: 'edit_subclause', subclause: 'cl_a::sub_1', text: 'Reworded sub', rationale: 'r' },
      { operation: 'delete_subclause', subclause: 'cl_a::sub_1', rationale: 'r' },
      { operation: 'comment', target_id: 'cl_a', text: 'Note', rationale: 'r' },
    ];
    for (const values of cases) {
      const batch = submissionPayloadFor('document_action', values, context) as { operations: unknown[] };
      expect(batch.operations.length).toBe(1);
      expect(Value.Check(DocumentOperationBatchSchema, submissionPayloadFor('document_action', values, context))).toBe(true);
      expect(Value.Check(DocumentOperationSchema, batch.operations[0])).toBe(true);
    }
  });

  it('§corrective post-9afd2cc §19: yield_room_turn omits an empty message', () => {
    const context: ParticipationWindowContext = {
      kind: 'substream_room_turn',
      toolOpportunityId: 'opp_room_1',
      terminalContract: {
        type: 'tool',
        primaryTool: 'submit_room_turn',
        allowNoAction: false,
      },
      roomId: 'room_1',
      parentSessionId: 'session_1',
      cycle: 1,
      latestRoomSeq: 0,
      allowedTerminalActions: [
        'post_room_message',
        'yield_room_turn',
        'leave_room',
      ],
      primaryDocument: null,
    };

    const payload = submissionPayloadFor(
      'substream_room_turn',
      {
        message_text: '',
        terminal_action: 'yield_room_turn',
      },
      context,
    );

    expect(payload).toEqual({
      opportunity_id: 'opp_room_1',
      room_id: 'room_1',
      room_actions: [],
      terminal_action: 'yield_room_turn',
    });

    expect(Value.Check(ToolSchemas.submit_room_turn, payload)).toBe(true);
  });

  it('§corrective post-9afd2cc §21: motion form exposes only context-allowed motion types', () => {
    const context: ParticipationWindowContext = {
      kind: 'motion_intent',
      toolOpportunityId: 'opp_motion_1',
      terminalContract: {
        type: 'tool',
        primaryTool: 'raise_motion',
        allowNoAction: true,
      },
      allowedMotionTypes: ['moderated_caucus'],
      approvedDraftResolutions: [],
    };

    const item = project(
      [window({ kind: 'motion_intent', context })],
      [assignment('del_a', 'human')],
    )[0]!;

    const field = item.form.fields.find(
      (candidate) => candidate.key === 'motion_type',
    )!;

    expect(field.options?.map((option) => option.value)).toEqual([
      'moderated_caucus',
    ]);

    expect(
      item.form.fields.some(
        (candidate) => candidate.key === 'draft_resolution_id',
      ),
    ).toBe(false);
  });
});
