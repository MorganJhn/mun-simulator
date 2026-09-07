/**
 * Deliberation-room domain model (Phase 4 — substreams / unmoderated caucus).
 *
 * Rooms are bounded multi-LLM deliberation spaces under one parent
 * unmoderated-caucus session. The parent session remains authoritative: room
 * rows are written only inside the fenced commit transaction of a committed
 * step, and the simulated parent clock advances once per cycle settlement.
 * All functions here are pure and deterministic.
 */
import type { DocumentOperation } from './document-operations.js';

// ---------------------------------------------------------------------------
// Room identity
// ---------------------------------------------------------------------------

export type DeliberationRoomKind =
  | 'negotiation'
  | 'bilateral'
  | 'bloc'
  | 'document_workspace'
  | 'sponsor_consultation';

export type DeliberationRoomAccess =
  | 'open'
  | 'request_to_join'
  | 'invite_only';

export type DeliberationRoomPersistence =
  | 'ephemeral'
  | 'persistent';

export type DeliberationRoomStatus =
  | 'forming'
  | 'active'
  | 'idle_for_cycle'
  | 'dormant'
  | 'closing'
  | 'closed';

export interface DeliberationRoom {
  id: string;
  runId: string;

  kind: DeliberationRoomKind;
  title: string;
  purpose: string;

  access: DeliberationRoomAccess;
  persistence: DeliberationRoomPersistence;
  status: DeliberationRoomStatus;

  createdByDelegateId: string;
  hostDelegateId: string;

  parentSessionId: string | null;
  primaryDocumentId: string | null;

  maxMembers: number;

  latestRoomSeq: number;
  turnsUsed: number;
  totalTurnLimit: number;
  idleCycles: number;

  createdStepSeq: number;
  closedStepSeq: number | null;
}

// ---------------------------------------------------------------------------
// Membership and presence
// ---------------------------------------------------------------------------

export interface DeliberationRoomMembership {
  id: string;
  roomId: string;
  delegateId: string;

  role: 'host' | 'member' | 'invited' | 'join_requested';
  status: 'pending' | 'active' | 'left' | 'removed' | 'declined';

  invitedByDelegateId: string | null;

  joinedStepSeq: number | null;
  leftStepSeq: number | null;
}

export interface DelegateRoomPresence {
  runId: string;
  delegateId: string;

  activeRoomId: string | null;
  enteredAtRoomSeq: number | null;

  updatedStepSeq: number;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export interface DeliberationRoomMessage {
  id: string;
  runId: string;
  roomId: string;

  roomSeq: number;
  senderDelegateId: string;

  basedOnRoomSeq: number;
  replyToMessageId: string | null;

  addressedDelegateIds: string[];
  referencedDocumentIds: string[];
  referencedClauseIds: string[];

  responseRequested: boolean;

  text: string;
  textHash: string;

  controllerType: 'agent' | 'human' | 'assisted';

  invocationId: string | null;
  userCommandId: string | null;

  committedStepId: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Cap and access policy
// ---------------------------------------------------------------------------

/** Active-room cap: clamp(ceil(delegates / 4), 2, 6). */
export function calculateActiveRoomCap(delegateCount: number): number {
  return Math.min(6, Math.max(2, Math.ceil(delegateCount / 4)));
}

/** Default additional room limits (Phase 4 spec). */
export interface RoomLimits {
  /** Rooms created per delegate per session. */
  roomsPerDelegatePerSession: number;
  /** Active presence per delegate. */
  activePresencePerDelegate: number;
  /** Minimum room members at creation. */
  minimumRoomMembers: number;
  /** Consecutive turns allowed before the scheduler forces a break. */
  consecutiveTurns: number;
  /** Active LLM invocations per room (scheduler dispatch limit). */
  activeInvocationsPerRoom: number;
  /** Stale retries per delegate per cycle. */
  staleRetriesPerDelegatePerCycle: number;
  /** Turn budget per room per cycle. */
  turnBudgetPerRoomPerCycle: number;
}

export const DEFAULT_ROOM_LIMITS: RoomLimits = {
  roomsPerDelegatePerSession: 2,
  activePresencePerDelegate: 1,
  minimumRoomMembers: 2,
  consecutiveTurns: 2,
  activeInvocationsPerRoom: 2,
  staleRetriesPerDelegatePerCycle: 1,
  turnBudgetPerRoomPerCycle: 6,
};

/** Access policy: an invite-only room is discoverable/readable only by its
 * members and by an operator. A non-member cannot see its existence. */
export function roomVisibleTo(
  room: Pick<DeliberationRoom, 'access'>,
  viewer: { operator: boolean; activeMember: boolean },
): boolean {
  if (viewer.operator) return true;
  if (room.access === 'invite_only') return viewer.activeMember;
  return true;
}

/** §Phase-4: one active presence per delegate is a database invariant; this
 * helper expresses the same rule for pure code paths. */
export function presenceAllowsEntry(
  presence: DelegateRoomPresence | undefined,
  targetRoomId: string,
  maxActive = 1,
): { ok: true } | { ok: false; code: 'already_active_elsewhere' | 'already_in_room' } {
  if (!presence || presence.activeRoomId === null) return { ok: true };
  if (presence.activeRoomId === targetRoomId) return { ok: false, code: 'already_in_room' };
  if (maxActive <= 1) return { ok: false, code: 'already_active_elsewhere' };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Turn submissions (the normalized agent/human contract)
// ---------------------------------------------------------------------------

export interface RoomMessageSubmission {
  text: string;
  /** Room sequence the message is based on (staleness check); defaults to
   * the room's latest committed sequence when absent. */
  basedOnRoomSeq?: number;
  replyToMessageId?: string;
  addressedDelegateIds?: string[];
  referencedDocumentIds?: string[];
  referencedClauseIds?: string[];
  responseRequested?: boolean;
}

export type RoomAction =
  | { action: 'create_room'; kind: DeliberationRoomKind; title: string; purpose: string; access: DeliberationRoomAccess; persistence: DeliberationRoomPersistence; members: string[] }
  | { action: 'invite_delegate'; delegate_id: string }
  | { action: 'request_to_join' }
  | { action: 'respond_to_join_request'; delegate_id: string; accept: boolean }
  | { action: 'enter_room'; room_id: string }
  | { action: 'leave_room' }
  | { action: 'close_room' }
  | { action: 'propose_document_operations'; document_id: string; expected_document_revision: number; operations: DocumentOperation[]; rationale: string };

export type RoomTurnTerminalAction =
  | 'post_room_message'
  | 'propose_document_operations'
  | 'administer_room'
  | 'request_room_switch'
  | 'yield_room_turn'
  | 'leave_room';

/** One normalized room turn — the single submission contract shared by
 * agents (tool arguments) and humans (API submissions). */
export interface RoomTurnSubmission {
  opportunityId: string;
  roomId: string;
  message?: RoomMessageSubmission;
  documentOperationBatch?: {
    documentId: string;
    expectedDocumentRevision: number;
    operations: DocumentOperation[];
    rationale: string;
  };
  roomActions: RoomAction[];
  terminalAction: RoomTurnTerminalAction;
}

/** Parse the submit_room_turn tool's snake_case arguments into the domain
 * form. Throws a deterministic Error for malformed input (the tool schema
 * rejects it before this point). */
export function parseRoomTurnSubmission(
  opportunityId: string,
  roomId: string,
  arguments_: Record<string, unknown>,
): RoomTurnSubmission {
  const messageRaw = arguments_.message;
  const batchRaw = arguments_.document_operation_batch;
  const actionsRaw = Array.isArray(arguments_.room_actions) ? arguments_.room_actions : [];
  const terminal = String(arguments_.terminal_action ?? 'yield_room_turn') as RoomTurnTerminalAction;
  const submission: RoomTurnSubmission = {
    opportunityId,
    roomId,
    roomActions: actionsRaw.map((raw) => parseRoomAction(raw as Record<string, unknown>)),
    terminalAction: terminal,
  };
  if (messageRaw && typeof messageRaw === 'object') {
    const message = messageRaw as Record<string, unknown>;
    submission.message = {
      text: String(message.text ?? ''),
      ...(typeof message.based_on_room_seq === 'number' ? { basedOnRoomSeq: message.based_on_room_seq } : {}),
      ...(typeof message.reply_to_message_id === 'string' ? { replyToMessageId: message.reply_to_message_id } : {}),
      ...(Array.isArray(message.addressed_delegate_ids) ? { addressedDelegateIds: message.addressed_delegate_ids.map(String) } : {}),
      ...(Array.isArray(message.referenced_document_ids) ? { referencedDocumentIds: message.referenced_document_ids.map(String) } : {}),
      ...(Array.isArray(message.referenced_clause_ids) ? { referencedClauseIds: message.referenced_clause_ids.map(String) } : {}),
      ...(typeof message.response_requested === 'boolean' ? { responseRequested: message.response_requested } : {}),
    };
  }
  if (batchRaw && typeof batchRaw === 'object') {
    const batch = batchRaw as Record<string, unknown>;
    submission.documentOperationBatch = {
      documentId: String(batch.document_id ?? ''),
      expectedDocumentRevision: Number(batch.expected_document_revision ?? -1),
      operations: (Array.isArray(batch.operations) ? batch.operations : []).map((operation) => parseDocumentOperation(operation as Record<string, unknown>)),
      rationale: String(batch.rationale ?? ''),
    };
  }
  return submission;
}

/** Convert a snake_case tool-contract document operation (DocumentOperationSchema)
 * into the camelCase domain form. Throws for malformed input. */
export function parseDocumentOperation(raw: Record<string, unknown>): DocumentOperation {
  const type = String(raw.type ?? '');
  switch (type) {
    case 'set_title':
      return { type, expectedDocumentRevision: Number(raw.expected_document_revision), title: String(raw.title ?? '') };
    case 'add_clause':
      return { type, clauseId: String(raw.clause_id ?? ''), section: String(raw.section ?? '') as 'preambulatory' | 'operative', afterClauseId: raw.after_clause_id === null ? null : String(raw.after_clause_id ?? ''), text: String(raw.text ?? '') };
    case 'edit_clause':
      return { type, clauseId: String(raw.clause_id ?? ''), expectedClauseRevision: Number(raw.expected_clause_revision), text: String(raw.text ?? '') };
    case 'delete_clause':
      return { type, clauseId: String(raw.clause_id ?? ''), expectedClauseRevision: Number(raw.expected_clause_revision) };
    case 'move_clause':
      return { type, clauseId: String(raw.clause_id ?? ''), afterClauseId: raw.after_clause_id === null ? null : String(raw.after_clause_id ?? '') };
    case 'add_subclause':
      return { type, clauseId: String(raw.clause_id ?? ''), subclauseId: String(raw.subclause_id ?? ''), afterSubclauseId: raw.after_subclause_id === null ? null : String(raw.after_subclause_id ?? ''), text: String(raw.text ?? '') };
    case 'edit_subclause':
      return { type, clauseId: String(raw.clause_id ?? ''), subclauseId: String(raw.subclause_id ?? ''), expectedSubclauseRevision: Number(raw.expected_subclause_revision), text: String(raw.text ?? '') };
    case 'delete_subclause':
      return { type, clauseId: String(raw.clause_id ?? ''), subclauseId: String(raw.subclause_id ?? ''), expectedSubclauseRevision: Number(raw.expected_subclause_revision) };
    case 'comment':
      return { type, targetId: String(raw.target_id ?? ''), text: String(raw.text ?? '') };
    default:
      throw new Error(`Unknown document operation: ${type}`);
  }
}

function parseRoomAction(raw: Record<string, unknown>): RoomAction {
  const action = String(raw.action ?? '');
  switch (action) {
    case 'create_room': {
      const members = Array.isArray(raw.members) ? raw.members.map(String) : [];
      const kind = String(raw.kind ?? 'negotiation') as DeliberationRoomKind;
      const access = String(raw.access ?? 'open') as DeliberationRoomAccess;
      const persistence = String(raw.persistence ?? 'ephemeral') as DeliberationRoomPersistence;
      return { action, kind, title: String(raw.title ?? ''), purpose: String(raw.purpose ?? ''), access, persistence, members };
    }
    case 'invite_delegate':
      return { action, delegate_id: String(raw.delegate_id ?? '') };
    case 'request_to_join':
      return { action };
    case 'respond_to_join_request':
      return { action, delegate_id: String(raw.delegate_id ?? ''), accept: raw.accept === true };
    case 'enter_room':
      return { action, room_id: String(raw.room_id ?? '') };
    case 'leave_room':
      return { action };
    case 'close_room':
      return { action };
    case 'propose_document_operations':
      return { action, document_id: String(raw.document_id ?? ''), expected_document_revision: Number(raw.expected_document_revision ?? -1), operations: (Array.isArray(raw.operations) ? raw.operations : []).map((operation) => parseDocumentOperation(operation as Record<string, unknown>)), rationale: String(raw.rationale ?? '') };
    default:
      throw new Error(`Unknown room action: ${action}`);
  }
}

// ---------------------------------------------------------------------------
// Staleness
// ---------------------------------------------------------------------------

export interface ProposedRoomTurn {
  roomId: string;
  delegateId: string;

  basedOnRoomSeq: number;

  basedOnDocumentRevisions: Record<string, number>;

  relevance:
    | 'direct_reply'
    | 'general_contribution'
    | 'document_action'
    | 'room_administration';

  submission: RoomTurnSubmission;
}

export interface CurrentRoomState {
  latestRoomSeq: number;
  documentRevisions: Record<string, number>;
}

export type FreshnessResult =
  | { fresh: true }
  | { fresh: false; code: 'stale_message_base' | 'stale_document_base' };

/** §Phase-4: bounded staleness — a turn whose base is too far behind the
 * room's latest committed state is retried (at most once per delegate per
 * cycle), never applied. */
export function validateRoomTurnFreshness(
  proposed: ProposedRoomTurn,
  current: CurrentRoomState,
): FreshnessResult {
  const messagesSinceBase =
    current.latestRoomSeq - proposed.basedOnRoomSeq;

  if (
    proposed.relevance === 'direct_reply' &&
    messagesSinceBase > 2
  ) {
    return { fresh: false, code: 'stale_message_base' };
  }

  if (
    proposed.relevance === 'general_contribution' &&
    messagesSinceBase > 4
  ) {
    return { fresh: false, code: 'stale_message_base' };
  }

  if (proposed.relevance === 'document_action') {
    const valid = Object.entries(proposed.basedOnDocumentRevisions).every(
      ([documentId, revision]) =>
        current.documentRevisions[documentId] === revision,
    );
    if (!valid) return { fresh: false, code: 'stale_document_base' };
  }

  return { fresh: true };
}

// ---------------------------------------------------------------------------
// Final-cycle validators (validators — not only prompts — enforce these)
// ---------------------------------------------------------------------------

export function roomCreationAllowedInCycle(finalCycle: boolean): boolean {
  return !finalCycle;
}

export function workingPaperCreationAllowedInCycle(finalCycle: boolean): boolean {
  return !finalCycle;
}

export function roomJoinAllowedInCycle(
  finalCycle: boolean,
  alreadyMember: boolean,
): boolean {
  return !finalCycle || alreadyMember;
}

// ---------------------------------------------------------------------------
// Deterministic ids
// ---------------------------------------------------------------------------

/** Run-scoped deterministic room id: `room_<run>_<step>_<ordinal>`. */
export function roomIdFor(runId: string, stepSeq: number, ordinal: number): string {
  return `room_${runId}_${String(stepSeq).padStart(10, '0')}_${String(ordinal).padStart(6, '0')}`;
}

export function roomMembershipIdFor(roomId: string, delegateId: string): string {
  return `rmem_${roomId}_${delegateId}`;
}

export function roomMessageIdFor(roomId: string, roomSeq: number): string {
  return `rmsg_${roomId}_${String(roomSeq).padStart(10, '0')}`;
}

export function roomRuntimeIdFor(runId: string, roomId: string, delegateId: string): string {
  return `rrt_${runId}_${roomId}_${delegateId}`;
}

export function roomCycleBudgetIdFor(roomId: string, cycle: number): string {
  return `rcyc_${roomId}_${String(cycle).padStart(6, '0')}`;
}

export function roomSchedulerDecisionIdFor(runId: string, cycle: number, ordinal: number): string {
  return `rsched_${runId}_${String(cycle).padStart(6, '0')}_${String(ordinal).padStart(6, '0')}`;
}

export function roomWakeIdFor(runId: string, cycle: number, roomId: string, delegateId: string, ordinal: number): string {
  return `rwake_${runId}_${String(cycle).padStart(6, '0')}_${roomId}_${delegateId}_${String(ordinal).padStart(6, '0')}`;
}

export function workspaceLinkIdFor(runId: string, documentId: string, roomId: string): string {
  return `wlink_${runId}_${documentId}_${roomId}`;
}

export function opportunityIdFor(runId: string, windowId: string, delegateId: string): string {
  return `opp_${runId}_${windowId}_${delegateId}`;
}

/** The room-turn opportunity id format (used by the planner). */
export function roomOpportunityId(runId: string, stepSeq: number, roomId: string, delegateId: string): string {
  return `opp_room_${runId}_step_${String(stepSeq).padStart(10, '0')}_room_${roomId}_${delegateId}`;
}

/** Parse a room-turn opportunity id. The room id and delegate id are opaque
 * (both contain underscores), so the anchors are the literal `_step_`,
 * `_room_` and the `del_` delegate prefix. Null for ids not produced by the
 * room planner. */
export function parseRoomOpportunityId(opportunityId: string): { runId: string; stepSeq: number; roomId: string; delegateId: string } | null {
  const match = /^opp_room_(run_[0-9a-f]+)_step_(\d+)_room_(.+)_(del_.+)$/.exec(opportunityId);
  if (!match) return null;
  return { runId: match[1]!, stepSeq: Number(match[2]), roomId: match[3]!, delegateId: match[4]! };
}

// ---------------------------------------------------------------------------
// Unmoderated-caucus cycle math (Phase 4 spec)
// ---------------------------------------------------------------------------

export function calculateUnmoderatedCycles(totalSeconds: number): number {
  if (totalSeconds <= 300) return 2;
  if (totalSeconds <= 600) return 4;
  if (totalSeconds <= 900) return 5;
  return 6;
}

/** Room-turn context embedded in the provider prompt so the deterministic
 * mock can script behavior from committed state only. */
export function roomContextPrompt(
  input: {
    delegateId: string;
    roomId: string;
    roomTitle: string;
    roomKind: DeliberationRoomKind;
    cycle: number;
    finalCycle: boolean;
    turnsUsed: number;
    consecutiveTurns: number;
    latestRoomSeq: number;
    latestMessageId: string | null;
    activeMember: boolean;
    presenceRoomId: string | null;
    membershipStatus: string;
    totalTurnLimit: number;
    primaryDocumentId: string | null;
    currentDocumentRevision: number | null;
    memberIds: string[];
    discoverableRooms: Array<{ id: string; title: string; access: DeliberationRoomAccess }>;
    /** §C2 groupchat: the watermarked chat transcript — messages with
     * room_seq >= the delegate's on-join watermark, latest 10, oldest
     * first. Absent for delegates with no watermark (never joined). */
    transcript?: Array<{ seq: number; sender: string; text: string }>;
  },
): string {
  return `ROOM_CONTEXT ${JSON.stringify(input)}`;
}
