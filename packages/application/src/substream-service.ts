/**
 * §Phase-4/§C: v2 substream API service.
 *
 * Read paths are authorization-aware: private room data (members, messages,
 * budgets, the document workspace, opportunities) is returned in full only
 * to the operator view or to an 'active' member of the room; everyone else
 * gets empty arrays. Invite-only rooms are invisible to non-members entirely
 * (403, matching §16 — authorization happens before any room data is
 * returned, never by hiding rows in the frontend).
 *
 * Write paths (applyAction/submitTurn) build the SAME CommitEffects the
 * session handler uses and apply them through HarnessDatabase.applyRoomEffects
 * / submitOpportunity — room rows are never written directly by this service
 * and every CAS guard from commitStep stays intact.
 */
import { NotFoundError, ConflictError, ForbiddenError, ValidationError } from './errors.js';
import { Value } from '@sinclair/typebox/value';
import type { HarnessDatabase } from '../../persistence/src/index.js';
import { ToolSchemas, type RoomTurnSubmissionToolArgs } from '../../contracts/src/index.js';
import { canonicalJson } from '../../domain/src/canonical-json.js';
import { presenceAllowsEntry, roomMembershipIdFor } from '../../domain/src/deliberation-room.js';
import type { CommitEffects } from '../../domain/src/resolution-outcome.js';
import type { ProjectionAudience } from './visibility.js';

// ---------------------------------------------------------------------------
// Read-model types (camelCase; mirrored by apps/web for the substream UI)
// ---------------------------------------------------------------------------

export interface SubstreamSummary {
  id: string;
  kind: string;
  title: string;
  purpose: string;
  access: string;
  persistence: string;
  status: string;
  hostDelegateId: string;
  memberCount: number;
  maxMembers: number;
  latestRoomSeq: number;
  primaryDocumentId: string | null;
  parentSessionId: string | null;
  createdStepSeq: number;
}

export interface SubstreamMember {
  roomId: string;
  delegateId: string;
  role: string;
  status: string;
  invitedByDelegateId: string | null;
  joinedStepSeq: number | null;
  leftStepSeq: number | null;
}

export interface SubstreamMessage {
  roomSeq: number;
  senderDelegateId: string;
  text: string;
  textHash: string;
  basedOnRoomSeq: number;
  replyToMessageId: string | null;
  addressedDelegateIds: string[];
  referencedDocumentIds: string[];
  referencedClauseIds: string[];
  responseRequested: boolean;
  controllerType: string;
  createdAt: string;
}

export interface SubstreamBudget {
  roomId: string;
  cycle: number;
  turnBudget: number;
  turnsConsumed: number;
  staleRetriesUsed: number;
}

export interface SubstreamDocument {
  id: string;
  title: string;
  topic: string;
  currentRevision: number;
  primaryRoomId: string | null;
}

export interface SubstreamOpportunity {
  id: string;
  windowId: string;
  delegateId: string;
  actionKind: string;
  status: string;
  cycle: number | null;
  roomId: string | null;
  createdAt: string;
  submissionJson: string | null;
}

export interface SubstreamSession {
  id: string;
  cycle: number;
  stage: string;
  remainingSeconds: number;
  finalCycle: boolean;
}

export interface SubstreamDetail {
  room: SubstreamSummary;
  session: SubstreamSession | null;
  members: SubstreamMember[];
  budgets: SubstreamBudget[];
  document: SubstreamDocument | null;
  myOpportunities: SubstreamOpportunity[];
}

export type SubstreamAction =
  | { action: 'request_to_join' }
  | { action: 'respond_to_invite'; invite_id: string; accept: boolean }
  | { action: 'enter_room' }
  | { action: 'leave_room' };

export interface SubstreamActionBody {
  expectedParentSessionId: string;
  expectedCycle: number;
  action: SubstreamAction;
}

export interface SubstreamSubmissionBody {
  expectedParentSessionId: string;
  expectedCycle: number;
  expectedRoomSeq: number;
  submission: RoomTurnSubmissionToolArgs;
}

export class SubstreamService {
  constructor(private readonly store: HarnessDatabase) {}

  /** Public lobby: discoverable rooms only (access != invite_only). The
   * operator lobby lists every room of the run. Sorted by created_step_seq,
   * id — deterministic across identical runs. */
  listSubstreams(runId: string, audience: ProjectionAudience): { rooms: SubstreamSummary[] } {
    const counts = this.activeMemberCounts(runId);
    const rooms = this.store
      .roomRows(runId)
      .filter((row) => audience === 'operator_audit' || String(row.access) !== 'invite_only')
      .sort((a, b) => Number(a.created_step_seq) - Number(b.created_step_seq) || String(a.id).localeCompare(String(b.id)))
      .map((row) => mapSummary(row, counts.get(String(row.id)) ?? 0));
    return { rooms };
  }

  /** Room detail. 404 when the room does not belong to the run. Private
   * arrays are full only for the operator view or an active member; a public
   * viewer cannot even discover an invite-only room (403). */
  getSubstream(runId: string, roomId: string, audience: ProjectionAudience, representedDelegateId?: string): SubstreamDetail {
    const { row, authorized } = this.requireRoomAuth(runId, roomId, audience, representedDelegateId);
    const session = this.sessionFor(row);
    return {
      room: mapSummary(row, this.activeMemberCount(runId, roomId)),
      session,
      // §corrective S10 (§12.7): message history lives on the paged
      // /messages transport — the detail NEVER embeds the thread, and
      // budgets are the CURRENT cycle only.
      members: authorized ? this.store.roomMemberships(runId, roomId).map(mapMember) : [],
      budgets: authorized && session !== null ? this.store.roomCycleBudgetsFor(runId, roomId, session.cycle).map(mapBudget) : [],
      document: authorized ? this.documentFor(runId, row) : null,
      myOpportunities: authorized && representedDelegateId !== undefined
        ? this.store.roomOpportunitiesForDelegate(runId, representedDelegateId, roomId, ['open', 'submitted', 'declined', 'expired', 'cancelled', 'consumed'])
            .map(mapOpportunity)
        : [],
    };
  }

  /** §corrective S10 (§12.3): ONE paged message transport with three
   * explicit modes — no query args = the latest tail; `before` = the
   * preceding older page; `after` = only newer messages (live poll). Never
   * materializes the full thread. Same authorization rule as the private
   * detail arrays. */
  listMessagesPage(
    runId: string,
    roomId: string,
    audience: ProjectionAudience,
    representedDelegateId?: string,
    options: { before?: number; after?: number; limit?: number } = {},
  ): { messages: SubstreamMessage[]; oldestRoomSeq: number | null; latestRoomSeq: number; hasOlder: boolean; hasNewer: boolean; nextBefore: number | null; nextAfter: number } {
    const { row, authorized } = this.requireRoomAuth(runId, roomId, audience, representedDelegateId);
    const cap = Math.min(200, Math.max(1, options.limit ?? 100));
    const latestRoomSeq = Number(row.latest_room_seq);
    if (!authorized) {
      return toMessagePage([], latestRoomSeq, { hasOlder: false, hasNewer: false });
    }
    // §C1 on-join watermark: a delegate physically joining a room at seq N
    // cannot read the transcript from before they walked in. Operator
    // audit sees the full thread. The floor is the caller's presence
    // entered_at_room_seq (null → no floor: full history).
    const minSeq = audience === 'operator_audit' ? null : this.presenceFloor(runId, roomId, representedDelegateId);
    if (options.before !== undefined) {
      // Older page: strictly below `before`, capped — cap+1 makes hasOlder exact.
      const raw = this.store.roomMessagesBefore(runId, roomId, options.before, cap + 1, ...(minSeq !== null ? [minSeq] : []));
      const hasOlder = raw.length > cap;
      const page = (hasOlder ? raw.slice(raw.length - cap) : raw).map(mapMessage);
      return toMessagePage(page, latestRoomSeq, { hasOlder, hasNewer: page.length > 0 && page[page.length - 1]!.roomSeq < latestRoomSeq });
    }
    if (options.after !== undefined) {
      // Live poll: only rows newer than the caller's cursor.
      const raw = this.store.roomMessagesAfter(runId, roomId, options.after, cap + 1, ...(minSeq !== null ? [minSeq] : []));
      const hasNewer = raw.length > cap;
      const page = (hasNewer ? raw.slice(0, cap) : raw).map(mapMessage);
      return toMessagePage(page, latestRoomSeq, { hasOlder: false, hasNewer });
    }
    // Tail: the latest `cap` messages, ascending.
    const raw = this.store.roomMessagesTail(runId, roomId, cap + 1, ...(minSeq !== null ? [minSeq] : []));
    const hasOlder = raw.length > cap;
    const page = (hasOlder ? raw.slice(raw.length - cap) : raw).map(mapMessage);
    return toMessagePage(page, latestRoomSeq, { hasOlder, hasNewer: false });
  }

  /** §C1: the caller's on-join watermark for a room — their active
   * presence row's entered_at_room_seq, or null (no floor) when they have
   * no active presence there (full history for non-present members). */
  private presenceFloor(runId: string, roomId: string, delegateId?: string): number | null {
    if (delegateId === undefined) return null;
    const presence = this.store.roomPresence(runId).find((row) => String(row.delegate_id) === delegateId);
    if (!presence || presence.active_room_id === null || String(presence.active_room_id) !== roomId) return null;
    const entered = presence.entered_at_room_seq === null ? null : Number(presence.entered_at_room_seq);
    return entered === null ? null : Math.max(0, entered);
  }

  /** Room members. Same authorization rule. */
  listMembers(runId: string, roomId: string, audience: ProjectionAudience, representedDelegateId?: string): { members: SubstreamMember[] } {
    const { authorized } = this.requireRoomAuth(runId, roomId, audience, representedDelegateId);
    const members = authorized ? this.store.roomMemberships(runId, roomId).map(mapMember) : [];
    return { members };
  }

  /** Apply one human room action through the shared effect machinery. */
  applyAction(runId: string, roomId: string, delegateId: string, body: SubstreamActionBody): { room: SubstreamSummary; members: SubstreamMember[]; myMembership: SubstreamMember | null } {
    const row = this.requireRoom(runId, roomId);
    this.guardRoomState(row, body.expectedParentSessionId, body.expectedCycle);
    const stepSeq = this.runStepSeq(runId);
    const effects: CommitEffects = {};
    switch (body.action.action) {
      case 'request_to_join': {
        if (String(row.access) === 'invite_only') throw new ForbiddenError('This room does not accept join requests.', 'visibility_forbidden');
        const existing = this.store.roomMemberships(runId, roomId).find((membership) => String(membership.delegate_id) === delegateId);
        if (existing) throw new ConflictError(`Delegate ${delegateId} already has a membership in room ${roomId}.`, 'room_state_conflict');
        effects.roomMembershipChanges = [{ roomId, delegateId, action: 'join_request', stepSeq }];
        break;
      }
      case 'respond_to_invite': {
        if (body.action.invite_id !== roomMembershipIdFor(roomId, delegateId)) throw new ConflictError('The invitation does not belong to this delegate.', 'room_state_conflict');
        const membership = this.store.roomMemberships(runId, roomId).find((candidate) => String(candidate.delegate_id) === delegateId);
        if (!membership || String(membership.role) !== 'invited' || String(membership.status) !== 'pending') {
          throw new ConflictError(`Delegate ${delegateId} has no pending invitation to room ${roomId}.`, 'room_state_conflict');
        }
        effects.roomMembershipChanges = [{ roomId, delegateId, action: 'activate', accept: body.action.accept, stepSeq }];
        if (body.action.accept) {
          effects.roomPresenceChanges = [{ runId, delegateId, activeRoomId: roomId, enteredAtRoomSeq: Number(row.latest_room_seq), stepSeq }];
        }
        break;
      }
      case 'enter_room': {
        const membership = this.store.roomMemberships(runId, roomId).find((candidate) => String(candidate.delegate_id) === delegateId);
        if (!membership || String(membership.status) !== 'active') throw new ConflictError(`Delegate ${delegateId} is not an active member of room ${roomId}.`, 'room_state_conflict');
        const presence = this.store.roomPresence(runId).find((candidate) => String(candidate.delegate_id) === delegateId);
        const entry = presenceAllowsEntry(
          presence === undefined
            ? undefined
            : { runId, delegateId, activeRoomId: presence.active_room_id === null ? null : String(presence.active_room_id), enteredAtRoomSeq: presence.entered_at_room_seq === null ? null : Number(presence.entered_at_room_seq), updatedStepSeq: Number(presence.updated_step_seq) },
          roomId,
        );
        if (!entry.ok) throw new ConflictError(`Delegate ${delegateId} cannot enter room ${roomId} (${entry.code}).`, 'room_state_conflict');
        effects.roomPresenceChanges = [{ runId, delegateId, activeRoomId: roomId, enteredAtRoomSeq: Number(row.latest_room_seq), stepSeq }];
        break;
      }
      case 'leave_room': {
        // §Phase-4/§C: a human leaving clears presence; the membership row
        // stays (never deleted).
        effects.roomPresenceChanges = [{ runId, delegateId, activeRoomId: null, enteredAtRoomSeq: null, stepSeq }];
        break;
      }
    }
    this.store.applyRoomEffects(runId, effects);
    const members = this.store.roomMemberships(runId, roomId).map(mapMember);
    return {
      room: mapSummary(row, this.activeMemberCount(runId, roomId)),
      members,
      myMembership: members.find((member) => member.delegateId === delegateId) ?? null,
    };
  }

  /** Validate a human room-turn submission and flip the matching open
   * opportunity to 'submitted'. The flip is a CAS against (id, run,
   * status='open'); a concurrent or repeated submit fails with 409
   * opportunity_conflict (the idempotency layer replays the first result
   * for the same Idempotency-Key). */
  submitTurn(runId: string, roomId: string, delegateId: string, body: SubstreamSubmissionBody): { opportunityId: string; status: 'submitted' } {
    const submission = body.submission;
    if (!Value.Check(ToolSchemas.submit_room_turn, submission)) {
      throw new ValidationError('The submission does not match the submit_room_turn contract.', 'invalid_submission');
    }
    if (submission.room_id !== roomId) {
      throw new ValidationError('The submission room must match the request URL.', 'invalid_submission');
    }
    const row = this.requireRoom(runId, roomId);
    if (Number(row.latest_room_seq) !== body.expectedRoomSeq) throw new ConflictError('The room advanced since this submission was prepared.', 'room_state_conflict');
    if (row.parent_session_id === null || String(row.parent_session_id) !== body.expectedParentSessionId) {
      throw new ConflictError('The room parent session does not match the submission.', 'room_state_conflict');
    }
    const opportunity = this.store.opportunityRow(runId, submission.opportunity_id);
    if (!opportunity) throw new ConflictError('The opportunity does not exist in this run.', 'opportunity_conflict');
    if (String(opportunity.delegate_id) !== delegateId) throw new ConflictError('The opportunity belongs to a different delegate.', 'opportunity_conflict');
    if (String(opportunity.status) !== 'open') throw new ConflictError('The opportunity is not open for submission.', 'opportunity_conflict');
    if (opportunity.cycle === null || Number(opportunity.cycle) !== body.expectedCycle) throw new ConflictError('The opportunity cycle does not match the submission.', 'opportunity_conflict');
    this.store.submitOpportunity(runId, submission.opportunity_id, canonicalJson(submission), this.runStepSeq(runId));
    return { opportunityId: submission.opportunity_id, status: 'submitted' };
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private requireRoom(runId: string, roomId: string): Record<string, unknown> {
    const row = this.store.roomRow(runId, roomId);
    if (!row) throw new NotFoundError('Substream room not found');
    return row;
  }

  private runStepSeq(runId: string): number {
    return this.store.getRun(runId)?.stepSeq ?? 0;
  }

  /** Invite-only rooms are undiscoverable outside the operator audience; a
   * delegate without an active membership is rejected before any room data
   * is returned. */
  private requireAuthorization(runId: string, row: Record<string, unknown>, audience: ProjectionAudience, representedDelegateId?: string): void {
    if (audience === 'operator_audit') return;
    if (String(row.access) === 'invite_only' && !this.isActiveMember(runId, String(row.id), representedDelegateId)) {
      throw new ForbiddenError('Operator or active-member authorization is required for this room.', 'visibility_forbidden');
    }
  }

  private requireRoomAuth(runId: string, roomId: string, audience: ProjectionAudience, representedDelegateId?: string): { row: Record<string, unknown>; authorized: boolean } {
    const row = this.requireRoom(runId, roomId);
    this.requireAuthorization(runId, row, audience, representedDelegateId);
    return { row, authorized: audience === 'operator_audit' || this.isActiveMember(runId, roomId, representedDelegateId) };
  }

  private isActiveMember(runId: string, roomId: string, delegateId?: string): boolean {
    if (delegateId === undefined) return false;
    const membership = this.store.roomMemberships(runId, roomId).find((candidate) => String(candidate.delegate_id) === delegateId);
    return Boolean(membership && String(membership.status) === 'active');
  }

  /** Shared write-path guards: room status, parent session, and cycle must
   * match what the human saw when the action was prepared. */
  private guardRoomState(row: Record<string, unknown>, expectedParentSessionId: string, expectedCycle: number): void {
    const status = String(row.status);
    if (status !== 'active' && status !== 'forming') throw new ConflictError(`Room ${row.id} is ${status}; human actions require an active or forming room.`, 'room_state_conflict');
    if (row.parent_session_id === null || String(row.parent_session_id) !== expectedParentSessionId) {
      throw new ConflictError('The room parent session does not match the request.', 'room_state_conflict');
    }
    const cycle = this.sessionStateCycle(String(row.parent_session_id));
    if (cycle === null || cycle !== expectedCycle) throw new ConflictError('The session cycle does not match the request.', 'room_state_conflict');
  }

  /** The parent session's current cycle, parsed defensively from the
   * serialized session state (UnmoderatedCaucusSession has `cycle` at the
   * top level; older shapes may wrap it under `active`). */
  private sessionStateCycle(sessionId: string): number | null {
    const state = this.sessionStateOf(sessionId);
    if (state === null) return null;
    return cycleOf(state);
  }

  /** The serialized session state — contract prefers store.sessionState;
   * the session row's config JSON carries the same active session object
   * when the state read is unavailable (null or throwing). */
  private sessionStateOf(sessionId: string): Record<string, unknown> | null {
    try {
      return this.store.sessionState(sessionId) ?? this.store.sessionRow(sessionId)?.config ?? null;
    } catch {
      return this.store.sessionRow(sessionId)?.config ?? null;
    }
  }

  private sessionFor(row: Record<string, unknown>): SubstreamSession | null {
    if (row.parent_session_id === null) return null;
    const sessionId = String(row.parent_session_id);
    const state = this.sessionStateOf(sessionId);
    if (state === null) return null;
    const cycle = cycleOf(state);
    const stage = typeof state.stage === 'string' ? state.stage : null;
    const remainingSeconds = typeof state.remainingSeconds === 'number' ? state.remainingSeconds : null;
    const finalCycle = typeof state.finalCycle === 'boolean' ? state.finalCycle : null;
    if (cycle === null || stage === null || remainingSeconds === null || finalCycle === null) return null;
    return { id: sessionId, cycle, stage, remainingSeconds, finalCycle };
  }

  private documentFor(runId: string, row: Record<string, unknown>): SubstreamDocument | null {
    if (row.primary_document_id === null) return null;
    const document = this.store.documentHead(runId, String(row.primary_document_id));
    if (!document) return null;
    return {
      id: String(document.id),
      title: String(document.title),
      topic: String(document.topic),
      currentRevision: Number(document.current_revision),
      primaryRoomId: document.primary_room_id === null ? null : String(document.primary_room_id),
    };
  }

  private activeMemberCount(runId: string, roomId: string): number {
    const row = { n: this.store.countActiveRoomMembers(runId, roomId) };
    return row.n;
  }

  private activeMemberCounts(runId: string): Map<string, number> {
    const rows = this.store.activeMembersByRoom(runId);
    return new Map(rows.map((row) => [row.roomId, row.n]));
  }
}

// ---------------------------------------------------------------------------
// Row mappers (modeled on packages/application/src/deliberation-room-context.ts)
// ---------------------------------------------------------------------------

/** One paged message transport envelope from a mapped page + flags. */
function toMessagePage(page: SubstreamMessage[], latestRoomSeq: number, flags: { hasOlder: boolean; hasNewer: boolean }): { messages: SubstreamMessage[]; oldestRoomSeq: number | null; latestRoomSeq: number; hasOlder: boolean; hasNewer: boolean; nextBefore: number | null; nextAfter: number } {
  return {
    messages: page,
    oldestRoomSeq: page.length > 0 ? page[0]!.roomSeq : null,
    latestRoomSeq,
    hasOlder: flags.hasOlder,
    hasNewer: flags.hasNewer,
    nextBefore: flags.hasOlder && page.length > 0 ? page[0]!.roomSeq : null,
    nextAfter: page.length > 0 ? page[page.length - 1]!.roomSeq : 0,
  };
}

function mapSummary(row: Record<string, unknown>, memberCount: number): SubstreamSummary {
  return {
    id: String(row.id),
    kind: String(row.kind),
    title: String(row.title),
    purpose: String(row.purpose),
    access: String(row.access),
    persistence: String(row.persistence),
    status: String(row.status),
    hostDelegateId: String(row.host_delegate_id),
    memberCount,
    maxMembers: Number(row.max_members),
    latestRoomSeq: Number(row.latest_room_seq),
    primaryDocumentId: row.primary_document_id === null ? null : String(row.primary_document_id),
    parentSessionId: row.parent_session_id === null ? null : String(row.parent_session_id),
    createdStepSeq: Number(row.created_step_seq),
  };
}

function mapMember(row: Record<string, unknown>): SubstreamMember {
  return {
    roomId: String(row.room_id),
    delegateId: String(row.delegate_id),
    role: String(row.role),
    status: String(row.status),
    invitedByDelegateId: row.invited_by_delegate_id === null ? null : String(row.invited_by_delegate_id),
    joinedStepSeq: row.joined_step_seq === null ? null : Number(row.joined_step_seq),
    leftStepSeq: row.left_step_seq === null ? null : Number(row.left_step_seq),
  };
}

function mapMessage(row: Record<string, unknown>): SubstreamMessage {
  return {
    roomSeq: Number(row.room_seq),
    senderDelegateId: String(row.sender_delegate_id),
    text: String(row.text),
    textHash: String(row.text_hash),
    basedOnRoomSeq: Number(row.based_on_room_seq),
    replyToMessageId: row.reply_to_message_id === null ? null : String(row.reply_to_message_id),
    addressedDelegateIds: JSON.parse(String(row.addressed_delegate_ids_json)) as string[],
    referencedDocumentIds: JSON.parse(String(row.referenced_document_ids_json)) as string[],
    referencedClauseIds: JSON.parse(String(row.referenced_clause_ids_json)) as string[],
    responseRequested: Number(row.response_requested) === 1,
    controllerType: String(row.controller_type),
    createdAt: String(row.created_at),
  };
}

function mapBudget(row: Record<string, unknown>): SubstreamBudget {
  return {
    roomId: String(row.room_id),
    cycle: Number(row.cycle),
    turnBudget: Number(row.turn_budget),
    turnsConsumed: Number(row.turns_consumed),
    staleRetriesUsed: Number(row.stale_retries_used),
  };
}

function mapOpportunity(row: Record<string, unknown>): SubstreamOpportunity {
  return {
    id: String(row.id),
    windowId: String(row.window_id),
    delegateId: String(row.delegate_id),
    actionKind: String(row.action_kind),
    status: String(row.status),
    cycle: row.cycle === null ? null : Number(row.cycle),
    roomId: row.room_id === null ? null : String(row.room_id),
    createdAt: String(row.created_at),
    submissionJson: row.submission_json === null ? null : String(row.submission_json),
  };
}

/** The session's cycle, at the top level of the serialized state or under
 * `active` (both shapes occur in committed session states). */
function cycleOf(state: Record<string, unknown>): number | null {
  if (typeof state.cycle === 'number') return state.cycle;
  const active = state.active;
  if (typeof active === 'object' && active !== null && typeof (active as Record<string, unknown>).cycle === 'number') {
    return (active as { cycle: number }).cycle;
  }
  return null;
}
