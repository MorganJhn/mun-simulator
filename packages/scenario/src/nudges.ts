import type { InvocationReason } from '../../contracts/src/index.js';

/**
 * Activity nudge templates (user layer).
 *
 * Each invocation reason may have a freeform template with `{{variable}}`
 * placeholders. Scenario authors edit the text around the variables in the
 * scenario builder (Activity nudges); the engine injects the variable values
 * at prompt time. Missing/blank template = built-in default below (or no
 * nudge line when there is no default).
 *
 * SELF-EXTENSION: `NUDGE_VARIABLE_CATALOG` is the single list the builder UI
 * shows. Adding a custom variable is two entries in one PR:
 *   1. one catalog entry here (name, description, reasons), and
 *   2. one resolver in application/src/execution/nudge-variables.ts.
 * Structural work (new resolvers, new data sources) is agent-layer work;
 * wording tweaks are user-layer work (see AGENTS.md).
 */

/** `{{name}}` substitution. Unknown names are left intact so typos stay visible. */
export function renderNudgeTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}}/g, (match, name) => vars[String(name)] ?? match);
}

export interface NudgeVariableDef {
  name: string;
  description: string;
  reasons: InvocationReason[];
}

const ALL: InvocationReason[] = [
  'preparation_research', 'preparation_finalize', 'note_passing', 'backroom_diplomacy',
  'crisis_response', 'motion_intent', 'procedural_vote', 'floor_intent', 'recognized_speech',
  'listen_to_utterance', 'formal_point', 'answer_directed_point', 'substream_room_turn',
  'substream_direct_response', 'substream_document_conflict', 'cotw_floor_intent', 'cotw_speech',
  'cotw_listen', 'draft_resolution_presentation', 'draft_resolution_question',
  'draft_resolution_answer', 'roll_call', 'gsl_request', 'gsl_speech',
];

export const NUDGE_VARIABLE_CATALOG: NudgeVariableDef[] = [
  { name: 'delegate_country', description: 'This delegate\'s country name', reasons: ALL },
  { name: 'committee', description: 'Committee name', reasons: ALL },
  { name: 'phase', description: 'Current run phase', reasons: ALL },
  { name: 'obligation', description: 'mandatory or optional', reasons: ALL },
  { name: 'tool_list', description: 'All tools available this turn', reasons: ALL },
  { name: 'primary_tool', description: 'The tool that ends the turn', reasons: ALL },
  { name: 'attendance_ids', description: 'Valid attendance_type_id values', reasons: ['roll_call'] },
  { name: 'speaker_list', description: 'Countries currently on the GSL (or "none yet")', reasons: ['gsl_request'] },
  { name: 'my_status', description: 'One sentence: already on the GSL or not, with the right call', reasons: ['gsl_request'] },
  { name: 'word_limit', description: 'Speech budget in words for this turn', reasons: ['gsl_speech', 'recognized_speech', 'cotw_speech', 'draft_resolution_answer'] },
  { name: 'motion_count', description: 'Motions on the procedural ballot', reasons: ['procedural_vote'] },
  { name: 'point_type', description: 'Type of the directed point', reasons: ['answer_directed_point'] },
  { name: 'point_text', description: 'Text of the directed point', reasons: ['answer_directed_point'] },
  { name: 'question_text', description: 'The draft-resolution question to answer', reasons: ['draft_resolution_answer'] },
];

export interface NudgeReasonMeta {
  reason: InvocationReason;
  label: string;
  detail: string;
  primaryTool: string;
}

export const NUDGE_REASONS: NudgeReasonMeta[] = [
  { reason: 'roll_call', label: 'Roll call', detail: 'Declare attendance; every delegate must answer', primaryTool: 'submit_roll_call' },
  { reason: 'gsl_request', label: 'GSL sign-up', detail: 'Request the floor or pass', primaryTool: 'request_gsl' },
  { reason: 'gsl_speech', label: 'GSL speech', detail: 'Deliver a recognized GSL speech', primaryTool: 'give_gsl_speech' },
  { reason: 'procedural_vote', label: 'Procedural vote', detail: 'Every vote is needed for the ballot', primaryTool: 'cast_vote' },
  { reason: 'recognized_speech', label: 'Recognized speech', detail: 'Deliver a recognized floor speech', primaryTool: 'give_speech' },
  { reason: 'cotw_speech', label: 'COTW speech', detail: 'Deliver a consultation speech', primaryTool: 'give_cotw_speech' },
  { reason: 'answer_directed_point', label: 'Answer point', detail: 'Answer a directed point; blocks the window', primaryTool: 'answer_point' },
  { reason: 'draft_resolution_answer', label: 'Answer DR question', detail: 'Answer during DR presentation Q&A', primaryTool: 'answer_draft_resolution_question' },
  { reason: 'motion_intent', label: 'Motion intent', detail: 'Propose a motion or pass', primaryTool: 'raise_motion' },
  { reason: 'floor_intent', label: 'Floor request', detail: 'Request the floor or pass', primaryTool: 'request_floor' },
  { reason: 'cotw_floor_intent', label: 'COTW floor request', detail: 'Request the COTW floor or pass', primaryTool: 'request_cotw_floor' },
  { reason: 'formal_point', label: 'Raise point', detail: 'Raise a formal point', primaryTool: 'raise_point' },
  { reason: 'note_passing', label: 'Note passing', detail: 'Send a diplomatic note or pass', primaryTool: 'send_direct_note' },
  { reason: 'backroom_diplomacy', label: 'Backroom diplomacy', detail: 'Coordinate in channels or pass', primaryTool: 'send_channel_message' },
  { reason: 'crisis_response', label: 'Crisis response', detail: 'Respond to a crisis update', primaryTool: 'submit_crisis_response' },
  { reason: 'listen_to_utterance', label: 'Listen', detail: 'Acknowledge a speech', primaryTool: 'end_turn' },
  { reason: 'cotw_listen', label: 'COTW listen', detail: 'Acknowledge a COTW speech', primaryTool: 'end_turn' },
  { reason: 'substream_room_turn', label: 'Room turn', detail: 'Take a deliberation-room turn', primaryTool: 'submit_room_turn' },
  { reason: 'substream_direct_response', label: 'Room response', detail: 'Respond in a deliberation room', primaryTool: 'submit_room_turn' },
  { reason: 'substream_document_conflict', label: 'Document conflict', detail: 'Resolve a room document conflict', primaryTool: 'submit_room_turn' },
  { reason: 'draft_resolution_presentation', label: 'Present DR', detail: 'Present the draft resolution', primaryTool: 'present_draft_resolution' },
  { reason: 'draft_resolution_question', label: 'Ask DR question', detail: 'Question the presenters', primaryTool: 'ask_draft_resolution_question' },
  { reason: 'preparation_research', label: 'Prep research', detail: 'Open-ended research turn', primaryTool: 'end_preparation' },
  { reason: 'preparation_finalize', label: 'Prep finalize', detail: 'Finish the position paper', primaryTool: 'end_preparation' },
];

/** Built-in defaults. Blank/overridden per scenario via prompts.nudges. */
export const DEFAULT_NUDGES: Partial<Record<InvocationReason, string>> = {
  roll_call: 'Roll call is open, {{delegate_country}}. Respond with ONLY one {{primary_tool}} call using one of these attendance_type_id values: {{attendance_ids}}. That single call is your entire turn — do not read documents, send notes, or call any other tool.',
  gsl_request: 'The General Speakers List is open. The list currently holds: {{speaker_list}}. {{my_status}} Do not read documents or call any other tool.',
  gsl_speech: 'It is your turn to deliver a GSL speech, {{delegate_country}}. Call {{primary_tool}} now with your speech text (about {{word_limit}} words or fewer — longer speeches are cut off). That single call is your entire turn; do not read documents or call any other tool.',
  procedural_vote: 'A procedural motion is on the floor for a vote, {{delegate_country}} ({{motion_count}} on the ballot). Cast a single {{primary_tool}} call with choice yes, no, or abstain. That single call is your entire turn — do not read documents or call any other tool.',
  recognized_speech: 'You are recognized to speak, {{delegate_country}}. Call {{primary_tool}} now with your speech (about {{word_limit}} words or fewer). That single call is your entire turn; do not read documents or call any other tool.',
  cotw_speech: 'You are recognized in the consultation of the whole, {{delegate_country}}. Call {{primary_tool}} now with your speech (about {{word_limit}} words or fewer). That single call is your entire turn; do not read documents or call any other tool.',
  answer_directed_point: 'A point of type {{point_type}} was directed at you: "{{point_text}}". Call {{primary_tool}} now with your answer. That single call is your entire turn; do not read documents or call any other tool.',
  draft_resolution_answer: 'You have been asked a question on the draft resolution: "{{question_text}}". Call {{primary_tool}} now with your answer (about {{word_limit}} words or fewer). That single call is your entire turn; do not read documents or call any other tool.',
};
