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
  { name: 'word_limit', description: 'Speech budget in words for this turn', reasons: ['gsl_speech', 'recognized_speech', 'cotw_speech', 'draft_resolution_answer', 'draft_resolution_presentation'] },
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
  { reason: 'backroom_diplomacy', label: 'Backroom diplomacy', detail: 'Post in the private backroom or pass', primaryTool: 'submit_room_turn' },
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
  roll_call: 'Roll call is open, {{delegate_country}}. The Chair needs every delegation\'s attendance before debate can continue. Respond with ONLY one {{primary_tool}} call using one of these attendance_type_id values: {{attendance_ids}}. That single call is your entire turn — do not read documents, send notes, or call any other tool.',
  gsl_request: 'The General Speakers\' List is open, {{delegate_country}} — this is your chance to get a speaking slot on the agenda. The list currently holds: {{speaker_list}}. {{my_status}} One {{primary_tool}} call is your entire turn; do not read documents or call any other tool.',
  gsl_speech: 'It is your turn to deliver a GSL speech, {{delegate_country}}. You have the floor for about {{word_limit}} words — open with your delegation\'s position on the agenda, give your strongest arguments and evidence, and close with a concrete call to action the committee can act on. Call {{primary_tool}} with the full speech text in that one call. That call is your entire turn; do not read documents or call any other tool. Longer speeches are cut off by the Chair.',
  procedural_vote: 'A procedural motion is on the floor for a vote, {{delegate_country}} ({{motion_count}} on the ballot). Consider your delegation\'s interests, then cast a single {{primary_tool}} call with choice yes, no, or abstain — procedural votes are not recorded against your position, so vote your delegation\'s procedure strategy. That single call is your entire turn; do not read documents or call any other tool.',
  recognized_speech: 'You are recognized to speak, {{delegate_country}}. You have about {{word_limit}} words — make them count: state your delegation\'s position, back it with the strongest evidence from your research, and propose what the committee should do. Call {{primary_tool}} now with the full speech text. That single call is your entire turn; do not read documents or call any other tool.',
  cotw_speech: 'You are recognized in the consultation of the whole, {{delegate_country}} — this is a working discussion, not a formal speech: negotiate openly, respond to what other delegations have said, and look for common ground on the draft text. You have about {{word_limit}} words. Call {{primary_tool}} now with your full contribution. That single call is your entire turn; do not read documents or call any other tool.',
  answer_directed_point: 'A point of type {{point_type}} was directed at you, {{delegate_country}}: "{{point_text}}". The window cannot close until you answer. Respond directly to what was raised — acknowledge it, state your delegation\'s position, and offer a way forward if possible. Call {{primary_tool}} now with your answer. That single call is your entire turn; do not read documents or call any other tool.',
  draft_resolution_answer: 'You have been asked a question on the draft resolution: "{{question_text}}". Answer as its sponsor: explain what the clause does, why it was written that way, and how it serves the committee — concede reasonable improvements if pressed. Call {{primary_tool}} now with your answer (about {{word_limit}} words or fewer). That single call is your entire turn; do not read documents or call any other tool.',
  draft_resolution_presentation: 'You are presenting the draft resolution, {{delegate_country}}. Walk the committee through the intent: the problem it addresses, the key operative clauses, and why this text can pass. You have about {{word_limit}} words before questions. Call {{primary_tool}} now with the full presentation. That single call is your entire turn; do not read documents or call any other tool.',
  draft_resolution_question: 'A draft resolution is being presented and questions are open, {{delegate_country}}. Ask the presenters the question that most affects your delegation\'s vote — costs, enforcement, timelines, or a clause you need clarified. Call {{primary_tool}} now with your question, or call end_turn to pass. That single call is your entire turn; do not read documents or call any other tool.',
  motion_intent: 'The floor is open for motions, {{delegate_country}}. Check the procedural snapshot for what the committee needs next — caucus time to negotiate, a consultation of the whole to work the draft, or presentation of a completed draft resolution. Call {{primary_tool}} with the motion you want (within the MOTION_CONTRACT bounds), or call end_turn to pass and let others move first. One call is your entire turn.',
  floor_intent: 'The Chair is taking floor requests, {{delegate_country}}. If you have something the committee must hear — a position not yet stated, a response to an attack, a proposal to table — call {{primary_tool}} to request the floor; otherwise call end_turn to pass. One call is your entire turn.',
  cotw_floor_intent: 'The consultation of the whole is taking turn requests, {{delegate_country}}. If you have a concrete contribution to the working discussion — a compromise, a drafting fix, a pushback — call {{primary_tool}} to request a turn; otherwise call end_turn to pass. One call is your entire turn.',
  formal_point: 'You may raise a formal point, {{delegate_country}} — but only when procedure genuinely requires it (quorum, order, a point of information). The Chair rules frivolous points out of order. If you have one, call {{primary_tool}} with the point type and text; otherwise call end_turn. One call is your entire turn.',
  note_passing: 'Notes are being passed, {{delegate_country}} — your private channel for lobbying, trade support, and coordination the whole room should not hear. Check your inbox (PRIVATE_NOTE_INBOX above) and your research position, then either call {{primary_tool}} to send a note that advances your delegation\'s goals, or call end_turn to pass this round. One call is your entire turn.',
  backroom_diplomacy: 'Channel diplomacy is open, {{delegate_country}} — coordinate bloc positions, trade votes, and draft compromise text where a note would be too visible. If a channel would advance your delegation\'s goals right now, call {{primary_tool}} with your message; otherwise call end_turn to pass. One call is your entire turn.',
  crisis_response: 'A crisis update has landed, {{delegate_country}}. Your delegation has interests at stake — assess the update against your position, then call {{primary_tool}} with your delegation\'s response: what you demand, what you can concede, and what you propose the committee do. One call is your entire turn.',
  listen_to_utterance: '{{delegate_country}}, a speech has just been delivered. Listen for what affects your delegation — claims to rebut, proposals to join, positions that shift the room. If it matters, capture the key point in your notes with write_conference_notes (when available); always end with {{primary_tool}}. One call chain is your entire turn.',
  cotw_listen: '{{delegate_country}}, a consultation of the whole contribution has just been made. Note any common ground or conflict with your delegation\'s position in write_conference_notes (when available); always end with {{primary_tool}}. One call chain is your entire turn.',
  substream_room_turn: 'It is your turn in the deliberation room, {{delegate_country}}. Read the room context above and contribute one concrete move — a proposal, a concession, or a counter — then call {{primary_tool}} with your turn. That call is your entire turn; do not read documents or call any other tool.',
  substream_direct_response: 'A counterpart has addressed you directly in the deliberation room, {{delegate_country}}. Respond to what they actually said — agree where you can, push back where you must — then call {{primary_tool}} with your response. That call is your entire turn; do not read documents or call any other tool.',
  substream_document_conflict: 'Two edits to the room document conflict, {{delegate_country}}. Read both versions in the room context, pick or merge the text that best serves the negotiation, and call {{primary_tool}} with your resolution. That call is your entire turn; do not read documents or call any other tool.',
  preparation_research: 'Research turn, {{delegate_country}}. Work the agenda: search your sources for what your delegation needs (policy record, allies\' positions, the specific proposals on the table), read what you find, and bank the key facts with write_research_bank. Every claim you will make in debate should trace to a source you saved here. End with {{primary_tool}} when this round\'s research is banked.',
  preparation_finalize: 'Final preparation turn, {{delegate_country}}. Your position paper is the product of this phase: consolidate your banked research into the delegation\'s position, red lines, and proposals — everything you will argue in committee should be in it. Submit it with {{primary_tool}}.',
};
