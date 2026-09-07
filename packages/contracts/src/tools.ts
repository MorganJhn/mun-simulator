import { Type, type Static } from '@sinclair/typebox';

import { OpaqueId } from './api.js';
import { MOTION_TYPE_VALUES, ROOM_ACTION_VALUES, ROOM_TURN_TERMINAL_VALUES, VOTE_CHOICE_VALUES } from './enums.js';
import { DocumentOperationSchema } from './documents.js';

export const TOOL_NAMES = ['search_sources', 'read_source', 'read_research_bank', 'write_research_bank', 'write_position_paper', 'end_preparation', 'read_conference_notes', 'write_conference_notes', 'read_direct_notes', 'send_direct_note', 'read_diplomatic_channels', 'send_channel_message', 'read_room_messages', 'read_crisis_updates', 'submit_crisis_response', 'read_transcript', 'inspect_current_state', 'set_draft_resolution_role', 'raise_motion', 'request_floor', 'give_speech', 'raise_point', 'answer_point', 'cast_vote', 'end_turn', 'submit_room_turn', 'request_cotw_floor', 'give_cotw_speech', 'present_draft_resolution', 'ask_draft_resolution_question', 'answer_draft_resolution_question', 'submit_roll_call', 'request_gsl', 'cancel_gsl_request', 'give_gsl_speech', 'approve_gsl', 'remove_gsl', 'recognize_gsl_speaker', 'close_roll_call'] as const;
export type ToolName = typeof TOOL_NAMES[number];

export const ToolSchemas = {
  search_sources: Type.Object({ query: Type.String({ minLength: 1, maxLength: 500 }), max_results: Type.Integer({ minimum: 1, maximum: 8 }) }, { additionalProperties: false }),
  read_source: Type.Object({ source_id: OpaqueId(), chunk_index: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  read_research_bank: Type.Object({ revision: Type.Literal('latest') }, { additionalProperties: false }),
  write_research_bank: Type.Object({ content: Type.String({ minLength: 0, maxLength: 16000 }), expected_revision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  write_position_paper: Type.Object({ title: Type.String({ minLength: 1, maxLength: 240 }), topic: Type.String({ minLength: 1, maxLength: 500 }), preambulatory_clauses: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { minItems: 1, maxItems: 20 }), operative_clauses: Type.Array(Type.String({ minLength: 1, maxLength: 3000 }), { minItems: 1, maxItems: 20 }), expected_revision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  end_preparation: Type.Object({ outcome: Type.Literal('complete') }, { additionalProperties: false }),
  read_conference_notes: Type.Object({ revision: Type.Literal('latest') }, { additionalProperties: false }),
  write_conference_notes: Type.Object({ content: Type.String({ minLength: 0, maxLength: 8000 }), expected_revision: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  read_direct_notes: Type.Object({
    scope: Type.Union([Type.Literal('inbox'), Type.Literal('conversation'), Type.Literal('all')]),
    other_delegate_id: Type.Optional(OpaqueId()),
    max_messages: Type.Integer({ minimum: 1, maximum: 50 }),
  }, { additionalProperties: false }),
  send_direct_note: Type.Object({
    recipient_delegate_id: OpaqueId(),
    subject: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
    text: Type.String({ minLength: 1, maxLength: 4000 }),
  }, { additionalProperties: false }),
  read_diplomatic_channels: Type.Object({
    scope: Type.Union([Type.Literal('open'), Type.Literal('all')]),
    max_messages_per_channel: Type.Integer({ minimum: 1, maximum: 50 }),
  }, { additionalProperties: false }),
  read_room_messages: Type.Object({
    room_id: OpaqueId(),
    after_seq: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Integer({ minimum: 1, maximum: 50 }),
  }, { additionalProperties: false }),
  send_channel_message: Type.Object({
    opportunity_id: OpaqueId(),
    channel_id: OpaqueId(),
    text: Type.String({ minLength: 1, maxLength: 4000 }),
  }, { additionalProperties: false }),
  read_crisis_updates: Type.Object({ scope: Type.Union([Type.Literal('active'), Type.Literal('all')]) }, { additionalProperties: false }),
  submit_crisis_response: Type.Object({
    opportunity_id: OpaqueId(),
    crisis_id: OpaqueId(),
    response_type: Type.Union([Type.Literal('public_directive'), Type.Literal('private_directive'), Type.Literal('communique'), Type.Literal('portfolio_action')]),
    text: Type.String({ minLength: 1, maxLength: 8000 }),
    visibility: Type.Union([Type.Literal('public'), Type.Literal('chair_private')]),
    target_delegate_ids: Type.Array(OpaqueId(), { maxItems: 12 }),
  }, { additionalProperties: false }),
  read_transcript: Type.Object({ anchor_event_id: OpaqueId(), max_events: Type.Integer({ minimum: 1, maximum: 50 }) }, { additionalProperties: false }),
  inspect_current_state: Type.Object({ scope: Type.Literal('current') }, { additionalProperties: false }),
  set_draft_resolution_role: Type.Object({
    draft_resolution_id: OpaqueId(),
    role: Type.Union([Type.Literal('sponsor'), Type.Literal('signatory')]),
    action: Type.Union([Type.Literal('add'), Type.Literal('remove')]),
  }, { additionalProperties: false }),
  // Union of complete objects (not an intersection): an intersection whose
  // first member is additionalProperties:false rejects the variant fields.
  raise_motion: Type.Union([
    Type.Object({ opportunity_id: OpaqueId(), motion_type: Type.Literal(MOTION_TYPE_VALUES[0]), topic: Type.String({ minLength: 1, maxLength: 240 }), total_duration_seconds: Type.Integer({ minimum: 60, maximum: 1200 }), speaker_time_seconds: Type.Integer({ minimum: 15, maximum: 180 }) }, { additionalProperties: false }),
    Type.Object({ opportunity_id: OpaqueId(), motion_type: Type.Literal(MOTION_TYPE_VALUES[1]), purpose: Type.String({ minLength: 1, maxLength: 240 }), total_duration_seconds: Type.Integer({ minimum: 60, maximum: 1800 }) }, { additionalProperties: false }),
    Type.Object({ opportunity_id: OpaqueId(), motion_type: Type.Literal(MOTION_TYPE_VALUES[2]), topic: Type.String({ minLength: 1, maxLength: 240 }), total_duration_seconds: Type.Integer({ minimum: 60, maximum: 1800 }), turn_duration_seconds: Type.Integer({ minimum: 15, maximum: 180 }) }, { additionalProperties: false }),
    Type.Object({ opportunity_id: OpaqueId(), motion_type: Type.Literal(MOTION_TYPE_VALUES[3]), draft_resolution_id: OpaqueId() }, { additionalProperties: false }),
  ]),
  request_floor: Type.Object({ opportunity_id: OpaqueId() }, { additionalProperties: false }),
  give_speech: Type.Object({ opportunity_id: OpaqueId(), text: Type.String({ minLength: 1, maxLength: 12000 }) }, { additionalProperties: false, description: 'Speech text sized to the recognized speaking time — the committee speech rate is about 130 words per minute of floor time (see the SPEECH_TIME_LIMIT line in the prompt). Speeches beyond the limit are cut off by the Chair; about double the limit is rejected.' }),
  raise_point: Type.Object({ opportunity_id: OpaqueId(), point_type: Type.Union([Type.Literal('order'), Type.Literal('personal_privilege'), Type.Literal('parliamentary_inquiry'), Type.Literal('information')]), target: Type.String({ minLength: 1, maxLength: 128 }), content: Type.String({ minLength: 1, maxLength: 1000 }) }, { additionalProperties: false }),
  answer_point: Type.Object({ opportunity_id: OpaqueId(), point_event_id: OpaqueId(), text: Type.String({ minLength: 1, maxLength: 4000 }) }, { additionalProperties: false }),
  cast_vote: Type.Object({ opportunity_id: OpaqueId(), ballot_id: OpaqueId(), choice: Type.Union(VOTE_CHOICE_VALUES.map((value) => Type.Literal(value))) }, { additionalProperties: false }),
  end_turn: Type.Object({ opportunity_id: OpaqueId(), outcome: Type.Union([Type.Literal('observation_complete'), Type.Literal('no_action')]) }, { additionalProperties: false }),
  // §Phase-5: consultation of the whole — floor request and speech tools.
  request_cotw_floor: Type.Object({ opportunity_id: OpaqueId() }, { additionalProperties: false }),
  give_cotw_speech: Type.Object({
    opportunity_id: OpaqueId(),
    text: Type.String({ minLength: 1, maxLength: 12000 }),
    references: Type.Array(Type.Object({ event_id: OpaqueId() }, { additionalProperties: false }), { maxItems: 12 }),
  }, { additionalProperties: false, description: 'Speech text sized to the recognized turn time — the committee speech rate is about 130 words per minute of floor time (see the SPEECH_TIME_LIMIT line in the prompt). Speeches beyond the limit are cut off by the Chair; about double the limit is rejected.' }),
  // §Phase-6: draft-resolution presentation tools.
  present_draft_resolution: Type.Object({
    opportunity_id: OpaqueId(),
    draft_resolution_id: OpaqueId(),
    revision: Type.Integer({ minimum: 0 }),
    text: Type.String({ minLength: 1, maxLength: 16000 }),
    highlighted_clause_ids: Type.Array(OpaqueId(), { maxItems: 24 }),
  }, { additionalProperties: false }),
  ask_draft_resolution_question: Type.Object({
    opportunity_id: OpaqueId(),
    draft_resolution_id: OpaqueId(),
    clause_id: Type.Optional(OpaqueId()),
    text: Type.String({ minLength: 1, maxLength: 2000 }),
  }, { additionalProperties: false }),
  answer_draft_resolution_question: Type.Object({
    opportunity_id: OpaqueId(),
    draft_resolution_id: OpaqueId(),
    question_id: OpaqueId(),
    text: Type.String({ minLength: 1, maxLength: 8000 }),
    cited_clause_ids: Type.Array(OpaqueId(), { maxItems: 24 }),
  }, { additionalProperties: false }),
  // §Phase-4: one submission ends the room turn. The message/document batch
  // are optional; room_actions carry administration; terminal_action decides
  // how the turn concludes.
  submit_room_turn: Type.Object({
    // Room-turn ids embed the run id, room id, AND delegate id — well past
    // the 128-char OpaqueId bound — so the fields get their own bound.
    opportunity_id: Type.String({ minLength: 1, maxLength: 240 }),
    room_id: Type.String({ minLength: 1, maxLength: 240 }),
    message: Type.Optional(Type.Object({
      text: Type.String({ minLength: 1, maxLength: 4000 }),
      based_on_room_seq: Type.Optional(Type.Integer({ minimum: 0 })),
      reply_to_message_id: Type.Optional(OpaqueId()),
      addressed_delegate_ids: Type.Optional(Type.Array(OpaqueId(), { maxItems: 8 })),
      referenced_document_ids: Type.Optional(Type.Array(OpaqueId(), { maxItems: 4 })),
      referenced_clause_ids: Type.Optional(Type.Array(OpaqueId(), { maxItems: 12 })),
      response_requested: Type.Optional(Type.Boolean()),
    }, { additionalProperties: false })),
    document_operation_batch: Type.Optional(Type.Object({
      document_id: OpaqueId(),
      expected_document_revision: Type.Integer({ minimum: 0 }),
      operations: Type.Array(DocumentOperationSchema, { minItems: 1, maxItems: 5 }),
      rationale: Type.String({ minLength: 1, maxLength: 1000 }),
    }, { additionalProperties: false })),
    room_actions: Type.Array(Type.Object({
      action: Type.Union(ROOM_ACTION_VALUES.map((value) => Type.Literal(value))),
      kind: Type.Optional(Type.Union([Type.Literal('negotiation'), Type.Literal('bilateral'), Type.Literal('bloc'), Type.Literal('document_workspace'), Type.Literal('sponsor_consultation')])),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 240 })),
      purpose: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
      access: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('request_to_join'), Type.Literal('invite_only')])),
      persistence: Type.Optional(Type.Union([Type.Literal('ephemeral'), Type.Literal('persistent')])),
      members: Type.Optional(Type.Array(OpaqueId(), { maxItems: 11 })),
      delegate_id: Type.Optional(OpaqueId()),
      accept: Type.Optional(Type.Boolean()),
      room_id: Type.Optional(OpaqueId()),
      document_id: Type.Optional(OpaqueId()),
      expected_document_revision: Type.Optional(Type.Integer({ minimum: 0 })),
      operations: Type.Optional(Type.Array(DocumentOperationSchema, { minItems: 1, maxItems: 5 })),
      rationale: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
    }, { additionalProperties: false }), { maxItems: 4 }),
    terminal_action: Type.Union(ROOM_TURN_TERMINAL_VALUES.map((value) => Type.Literal(value))),
  }, { additionalProperties: false }),
  submit_roll_call: Type.Object({ attendance_type_id: Type.String({ minLength: 1, maxLength: 64 }) }, { additionalProperties: false }),
  request_gsl: Type.Object({}, { additionalProperties: false }),
  cancel_gsl_request: Type.Object({}, { additionalProperties: false }),
  give_gsl_speech: Type.Object({ text: Type.String({ minLength: 1, maxLength: 12000 }) }, { additionalProperties: false }),
  approve_gsl: Type.Object({ delegate_id: OpaqueId(), position: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false }),
  remove_gsl: Type.Object({ delegate_id: OpaqueId() }, { additionalProperties: false }),
  recognize_gsl_speaker: Type.Object({ delegate_id: OpaqueId() }, { additionalProperties: false }),
  close_roll_call: Type.Object({}, { additionalProperties: false })
} as const;
// §Phase-4/§C: v2 substream API — room ids embed run+room+delegate and can
// exceed the 128-char OpaqueId bound, so roomId is a plain string ≤ 240.
export const SubstreamRoomParamsSchema = Type.Object({ runId: OpaqueId(), roomId: Type.String({ minLength: 1, maxLength: 240 }) }, { additionalProperties: false });
export const SubstreamMessagesQuerySchema = Type.Object({
  before: Type.Optional(Type.String({ pattern: '^[0-9]+$' })),
  after: Type.Optional(Type.String({ pattern: '^[0-9]+$' })),
  limit: Type.Optional(Type.String({ pattern: '^[0-9]+$' })),
}, { additionalProperties: false });
// Human room actions — union of complete objects (each carrying the shared
// expected_parent_session_id/expected_cycle guard fields).
export const SubstreamActionBodySchema = Type.Object({
  expected_parent_session_id: Type.String({ minLength: 1, maxLength: 240 }),
  expected_cycle: Type.Integer({ minimum: 1 }),
  action: Type.Union([
    Type.Object({ action: Type.Literal('request_to_join') }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('respond_to_invite'), invite_id: Type.String({ minLength: 1, maxLength: 240 }), accept: Type.Boolean() }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('enter_room') }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal('leave_room') }, { additionalProperties: false }),
  ]),
}, { additionalProperties: false });
export const SubstreamSubmissionBodySchema = Type.Object({
  expected_parent_session_id: Type.String({ minLength: 1, maxLength: 240 }),
  expected_cycle: Type.Integer({ minimum: 1 }),
  expected_room_seq: Type.Integer({ minimum: 0 }),
  submission: ToolSchemas.submit_room_turn,
}, { additionalProperties: false });
export type RoomTurnSubmissionToolArgs = Static<typeof ToolSchemas.submit_room_turn>;
export type ToolCallInput = { id: string; name: ToolName; arguments: Record<string, unknown> };

export type ToolResult = { ok: true; data: Record<string, unknown> } | { ok: false; error: { code: 'invalid_arguments'|'tool_unavailable'|'opportunity_mismatch'|'procedure_invalid'|'revision_conflict'|'content_too_large'|'budget_exhausted'|'duplicate_tool_call'|'duplicate_mutation'|'speech_too_long'|'anchor_not_visible'|'mandatory_action_required'|'provider_failure'; message: string; retryable: boolean } };
