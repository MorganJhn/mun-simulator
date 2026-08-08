/**
 * §audit WEB-05: canonical human-action enum VALUES — the single source of
 * truth for the values the human participation forms, the agent tool
 * schemas, and the action payloads share.
 *
 * This module deliberately imports nothing (no TypeBox) so the web bundle
 * can consume the values without dragging the schema library in. The
 * TypeBox unions in motions.ts / tools.ts / documents.ts derive their
 * Literal sets from these arrays, and a drift-guard unit test asserts the
 * document-operation discriminators still match DOCUMENT_OPERATION_VALUES.
 */

export const MOTION_TYPE_VALUES = [
  'moderated_caucus',
  'unmoderated_caucus',
  'consultation_of_whole',
  'present_draft_resolution',
] as const;
export type MotionType = (typeof MOTION_TYPE_VALUES)[number];

export const VOTE_CHOICE_VALUES = ['yes', 'no', 'abstain'] as const;
export type VoteChoice = (typeof VOTE_CHOICE_VALUES)[number];

export const ROOM_TURN_TERMINAL_VALUES = [
  'post_room_message',
  'propose_document_operations',
  'administer_room',
  'request_room_switch',
  'yield_room_turn',
  'leave_room',
] as const;
export type RoomTurnTerminalAction = (typeof ROOM_TURN_TERMINAL_VALUES)[number];

export const ROOM_ACTION_VALUES = [
  'create_room',
  'invite_delegate',
  'request_to_join',
  'respond_to_join_request',
  'enter_room',
  'leave_room',
  'close_room',
  'propose_document_operations',
] as const;
export type RoomAction = (typeof ROOM_ACTION_VALUES)[number];

export const DOCUMENT_OPERATION_VALUES = [
  'set_title',
  'set_topic',
  'add_clause',
  'edit_clause',
  'delete_clause',
  'move_clause',
  'add_subclause',
  'edit_subclause',
  'delete_subclause',
  'comment',
] as const;
export type DocumentOperationName = (typeof DOCUMENT_OPERATION_VALUES)[number];
