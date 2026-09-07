/**
 * Canonical InvocationRegistry (overnight plan Phase 6).
 *
 * ONE owner for the per-reason invocation contract: exposed tools, terminal
 * tools, the primary terminal tool, participation-window kind, human
 * decline allowance, mandatory obligation, point gating, and the planner's
 * activity type(s). Everything else derives from here:
 *   - toolsFor / terminal sets            (domain/src/tools.ts)
 *   - windowKindForReason                 (application, executor)
 *   - terminalToolForReason               (application, executor)
 *   - reasonForActivityType               (application, executor)
 *   - delegateActivityType                (application, resolution-planner)
 *   - the mandatory prompt obligation     (application, executor)
 *
 * This is the long-term prevention for the COTW-mismatch bug family: the
 * terminal tool is keyed by the PRECISE invocation reason, never inferred
 * from a broad window kind.
 */
import { TOOL_NAMES, type InvocationReason, type ParticipationWindowKind, type ToolName } from '../../contracts/src/index.js';
import type { ActivityType } from './activity.js';

export interface InvocationSpec {
  reason: InvocationReason;
  /** The planner's primary activity type for this reason; null when the
   * reason is never planned as a delegate activity. */
  activityType: ActivityType | null;
  /** Additional planner activity types that funnel into this reason
   * (aliases — each still maps to exactly ONE reason). */
  activityTypes?: readonly ActivityType[];
  phase: 'preparation' | 'conference';
  tools: readonly ToolName[];
  terminalTools: readonly ToolName[];
  primaryTerminalTool: ToolName | null;
  participationKind: ParticipationWindowKind | null;
  /** Whether a human decline may canonicalize to end_turn/no_action. */
  allowNoAction: boolean;
  /** Whether the reason's activity is mandatory (no safe no-action). */
  mandatory: boolean;
  /** Point-class reasons whose tools are gated behind pointsEnabled. */
  pointGated?: boolean;
}

const conferenceReadTools = ['read_research_bank', 'read_conference_notes', 'read_direct_notes', 'read_transcript', 'inspect_current_state', 'set_draft_resolution_role'] as const;

export const INVOCATIONS: Record<InvocationReason, InvocationSpec> = {
  preparation_research: {
    reason: 'preparation_research',
    activityType: 'research_assignment',
    phase: 'preparation',
    tools: ['search_sources', 'read_source', 'read_research_bank', 'write_research_bank', 'read_conference_notes', 'write_conference_notes', 'write_position_paper', 'end_preparation'],
    terminalTools: ['end_preparation'],
    primaryTerminalTool: 'end_preparation',
    participationKind: null,
    allowNoAction: false,
    mandatory: false,
  },
  preparation_finalize: {
    reason: 'preparation_finalize',
    activityType: 'preparation_finalization',
    phase: 'preparation',
    tools: ['read_research_bank', 'write_research_bank', 'read_conference_notes', 'write_conference_notes', 'write_position_paper', 'end_preparation'],
    terminalTools: ['end_preparation'],
    primaryTerminalTool: 'end_preparation',
    participationKind: null,
    allowNoAction: false,
    mandatory: false,
  },
  note_passing: {
    reason: 'note_passing',
    activityType: 'pass_diplomatic_note',
    phase: 'conference',
    tools: ['read_direct_notes', 'read_conference_notes', 'send_direct_note', 'end_turn'],
    terminalTools: ['send_direct_note', 'end_turn'],
    primaryTerminalTool: 'send_direct_note',
    participationKind: null,
    allowNoAction: true,
    mandatory: false,
  },
  backroom_diplomacy: {
    reason: 'backroom_diplomacy',
    activityType: 'coordinate_backroom_diplomacy',
    phase: 'conference',
    tools: ['read_diplomatic_channels', 'send_channel_message', 'end_turn'],
    terminalTools: ['send_channel_message', 'end_turn'],
    primaryTerminalTool: 'send_channel_message',
    participationKind: null,
    allowNoAction: true,
    mandatory: false,
  },
  crisis_response: {
    reason: 'crisis_response',
    activityType: 'respond_to_crisis',
    phase: 'conference',
    tools: ['read_crisis_updates', 'submit_crisis_response', 'end_turn'],
    terminalTools: ['submit_crisis_response', 'end_turn'],
    primaryTerminalTool: 'submit_crisis_response',
    participationKind: null,
    allowNoAction: true,
    mandatory: false,
  },
  motion_intent: {
    reason: 'motion_intent',
    activityType: 'prepare_motion',
    phase: 'conference',
    tools: [...conferenceReadTools, 'raise_motion', 'end_turn'],
    terminalTools: ['raise_motion', 'end_turn'],
    primaryTerminalTool: 'raise_motion',
    participationKind: 'motion_intent',
    allowNoAction: true,
    mandatory: false,
  },
  procedural_vote: {
    reason: 'procedural_vote',
    activityType: 'cast_vote',
    phase: 'conference',
    tools: ['read_conference_notes', 'inspect_current_state', 'cast_vote'],
    terminalTools: ['cast_vote'],
    primaryTerminalTool: 'cast_vote',
    participationKind: 'procedural_vote',
    allowNoAction: false,
    mandatory: true,
  },
  floor_intent: {
    reason: 'floor_intent',
    activityType: 'request_floor',
    phase: 'conference',
    tools: [...conferenceReadTools, 'request_floor', 'end_turn'],
    terminalTools: ['request_floor', 'end_turn'],
    primaryTerminalTool: 'request_floor',
    participationKind: 'floor_request',
    allowNoAction: true,
    mandatory: false,
  },
  recognized_speech: {
    reason: 'recognized_speech',
    activityType: 'deliver_speech',
    phase: 'conference',
    tools: [...conferenceReadTools, 'give_speech'],
    terminalTools: ['give_speech'],
    primaryTerminalTool: 'give_speech',
    participationKind: 'recognized_speech',
    allowNoAction: false,
    mandatory: true,
  },
  listen_to_utterance: {
    reason: 'listen_to_utterance',
    activityType: 'listen_to_speech',
    phase: 'conference',
    tools: [...conferenceReadTools, 'write_conference_notes', 'end_turn'],
    terminalTools: ['end_turn'],
    primaryTerminalTool: 'end_turn',
    participationKind: null,
    allowNoAction: true,
    mandatory: true,
  },
  formal_point: {
    reason: 'formal_point',
    activityType: 'raise_point',
    phase: 'conference',
    tools: [...conferenceReadTools, 'raise_point', 'end_turn'],
    terminalTools: ['raise_point', 'end_turn'],
    primaryTerminalTool: 'raise_point',
    participationKind: null,
    allowNoAction: false,
    mandatory: false,
    pointGated: true,
  },
  answer_directed_point: {
    reason: 'answer_directed_point',
    activityType: 'answer_point',
    phase: 'conference',
    tools: [...conferenceReadTools, 'answer_point'],
    terminalTools: ['answer_point'],
    primaryTerminalTool: 'answer_point',
    participationKind: null,
    allowNoAction: false,
    mandatory: true,
    pointGated: true,
  },
  substream_room_turn: {
    reason: 'substream_room_turn',
    activityType: 'deliberation_room_turn',
    activityTypes: ['administer_deliberation_room'],
    phase: 'conference',
    tools: ['read_research_bank', 'read_conference_notes', 'write_conference_notes', 'read_room_messages', 'submit_room_turn'],
    terminalTools: ['submit_room_turn'],
    primaryTerminalTool: 'submit_room_turn',
    participationKind: 'substream_room_turn',
    allowNoAction: false,
    mandatory: false,
  },
  substream_direct_response: {
    reason: 'substream_direct_response',
    activityType: null,
    phase: 'conference',
    tools: ['read_research_bank', 'read_conference_notes', 'submit_room_turn'],
    terminalTools: ['submit_room_turn'],
    primaryTerminalTool: 'submit_room_turn',
    participationKind: null,
    allowNoAction: false,
    mandatory: false,
  },
  substream_document_conflict: {
    reason: 'substream_document_conflict',
    activityType: null,
    phase: 'conference',
    tools: ['read_conference_notes', 'submit_room_turn'],
    terminalTools: ['submit_room_turn'],
    primaryTerminalTool: 'submit_room_turn',
    participationKind: null,
    allowNoAction: false,
    mandatory: false,
  },
  cotw_floor_intent: {
    reason: 'cotw_floor_intent',
    activityType: 'request_cotw_floor',
    phase: 'conference',
    tools: [...conferenceReadTools, 'request_cotw_floor', 'end_turn'],
    terminalTools: ['request_cotw_floor', 'end_turn'],
    primaryTerminalTool: 'request_cotw_floor',
    participationKind: 'floor_request',
    allowNoAction: true,
    mandatory: false,
  },
  cotw_speech: {
    reason: 'cotw_speech',
    activityType: 'deliver_cotw_speech',
    phase: 'conference',
    tools: [...conferenceReadTools, 'give_cotw_speech'],
    terminalTools: ['give_cotw_speech'],
    primaryTerminalTool: 'give_cotw_speech',
    participationKind: 'recognized_speech',
    allowNoAction: false,
    mandatory: true,
  },
  cotw_listen: {
    reason: 'cotw_listen',
    activityType: 'listen_to_cotw_speech',
    phase: 'conference',
    tools: [...conferenceReadTools, 'write_conference_notes', 'end_turn'],
    terminalTools: ['end_turn'],
    primaryTerminalTool: 'end_turn',
    participationKind: null,
    allowNoAction: true,
    mandatory: false,
  },
  draft_resolution_presentation: {
    reason: 'draft_resolution_presentation',
    activityType: 'present_draft_resolution',
    phase: 'conference',
    tools: [...conferenceReadTools, 'present_draft_resolution'],
    terminalTools: ['present_draft_resolution'],
    primaryTerminalTool: 'present_draft_resolution',
    participationKind: null,
    allowNoAction: false,
    mandatory: true,
  },
  draft_resolution_question: {
    reason: 'draft_resolution_question',
    activityType: 'ask_draft_resolution_question',
    phase: 'conference',
    tools: [...conferenceReadTools, 'ask_draft_resolution_question', 'end_turn'],
    terminalTools: ['ask_draft_resolution_question', 'end_turn'],
    primaryTerminalTool: 'ask_draft_resolution_question',
    participationKind: 'presentation_question',
    allowNoAction: true,
    mandatory: false,
  },
  draft_resolution_answer: {
    reason: 'draft_resolution_answer',
    activityType: 'answer_draft_resolution_question',
    phase: 'conference',
    tools: [...conferenceReadTools, 'answer_draft_resolution_question'],
    terminalTools: ['answer_draft_resolution_question'],
    primaryTerminalTool: 'answer_draft_resolution_question',
    participationKind: 'presentation_answer',
    allowNoAction: false,
    mandatory: true,
  },
  roll_call: {
    reason: 'roll_call',
    activityType: 'submit_roll_call',
    phase: 'conference',
    tools: [...conferenceReadTools, 'submit_roll_call'],
    terminalTools: ['submit_roll_call'],
    primaryTerminalTool: 'submit_roll_call',
    participationKind: null,
    allowNoAction: false,
    mandatory: true,
  },
  gsl_request: {
    reason: 'gsl_request',
    activityType: 'request_gsl',
    phase: 'conference',
    tools: [...conferenceReadTools, 'request_gsl', 'cancel_gsl_request'],
    terminalTools: ['request_gsl', 'cancel_gsl_request', 'end_turn'],
    primaryTerminalTool: 'request_gsl',
    participationKind: null,
    allowNoAction: true,
    mandatory: false,
  },
  gsl_speech: {
    reason: 'gsl_speech',
    activityType: 'deliver_gsl_speech',
    phase: 'conference',
    tools: [...conferenceReadTools, 'give_gsl_speech'],
    terminalTools: ['give_gsl_speech'],
    primaryTerminalTool: 'give_gsl_speech',
    participationKind: null,
    allowNoAction: false,
    mandatory: true,
  },
};

export function invocationSpec(reason: InvocationReason): InvocationSpec {
  const spec = INVOCATIONS[reason];
  if (spec === undefined) throw new Error(`InvocationRegistry: no spec for reason ${reason}.`);
  return spec;
}

/** §11.2: the exposed tool set for a reason. Point-class reasons are gated
 * behind `pointsEnabled` (the Chair only recognizes points when points are
 * enabled). */
export function toolsFor(reason: InvocationReason, pointsEnabled = false): ToolName[] {
  const spec = INVOCATIONS[reason];
  if (spec === undefined) throw new Error(`InvocationRegistry: no spec for reason ${reason}.`);
  if (spec.pointGated === true && !pointsEnabled) return [];
  return [...spec.tools];
}

/** §11.2: the participation-window kind a worker loop opens for a reason
 * (null = no durable human opportunity). */
export function windowKindForReason(reason: InvocationReason): ParticipationWindowKind | null {
  return INVOCATIONS[reason]?.participationKind ?? null;
}

/** §11.2: the terminal tool a HUMAN submission maps to per reason — the
 * SAME normalized contract the agent tool loop produces, so reducers never
 * see transport-specific request bodies. */
export function terminalToolForReason(reason: InvocationReason): ToolName | null {
  return INVOCATIONS[reason]?.primaryTerminalTool ?? null;
}

/** §11.2: whether the reason's activity is a mandatory obligation (no safe
 * no-action path in prompts). */
export function isMandatoryInvocation(reason: InvocationReason): boolean {
  return INVOCATIONS[reason]?.mandatory ?? false;
}

/**
 * §11.2: activity type → reason, built ONCE at module load. Every activity
 * type (primary or alias) must map to exactly ONE reason; a duplicate
 * claim fails the process — the planner and the executor can never drift.
 */
const activityTypeToReason = new Map<string, InvocationReason>();
for (const spec of Object.values(INVOCATIONS)) {
  const types = [spec.activityType, ...(spec.activityTypes ?? [])].filter((type): type is ActivityType => type !== null);
  for (const activityType of types) {
    const existing = activityTypeToReason.get(activityType);
    if (existing !== undefined) {
      throw new Error(`InvocationRegistry: activity type ${activityType} claimed by both ${existing} and ${spec.reason}.`);
    }
    activityTypeToReason.set(activityType, spec.reason);
  }
}

export function reasonForActivityType(activityType: string): InvocationReason {
  const reason = activityTypeToReason.get(activityType);
  if (reason === undefined) throw new Error(`No invocation reason for activity type ${activityType}.`);
  return reason;
}

/** §11.5: every registry-declared tool must be a real tool name. */
for (const spec of Object.values(INVOCATIONS)) {
  for (const tool of spec.tools) {
    if (!TOOL_NAMES.includes(tool)) {
      throw new Error(`InvocationRegistry: ${spec.reason} exposes unknown tool ${tool}.`);
    }
  }
}
