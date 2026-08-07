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
import { Value } from '@sinclair/typebox/value';
import type { HarnessDatabase } from '../../persistence/src/index.js';
import { ToolSchemas, type RoomTurnSubmissionToolArgs } from '../../contracts/src/index.js';
import { canonicalJson } from '../../domain/src/canonical-json.js';
import { presenceAllowsEntry, roomMembershipIdFor } from '../../domain/src/deliberation-room.js';
import type { CommitEffects } from '../../domain/src/resolution-outcome.js';
import type { MUNView } from './visibility.js';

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
  messages: SubstreamMessage[];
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
  listSubstreams(runId: string, view: MUNView): { rooms: SubstreamSummary[] } {
    const counts = this.activeMemberCounts(runId);
    const rooms = this.store
      .roomRows(runId)
      .filter((row) => view === 'omniscient' || String(row.access) !== 'invite_only')
      .sort((a, b) => Number(a.created_step_seq) - Number(b.created_step_seq) || String(a.id).localeCompare(String(b.id)))
      .map((row) => mapSummary(row, counts.get(String(row.id)) ?? 0));
    return { rooms };
  }

  /** Room detail. 404 when the room does not belong to the run. Private
   * arrays are full only for the operator view or an active member; a public
   * viewer cannot even discover an invite-only room (403). */
  getSubstream(runId: string, roomId: string, view: MUNView, representedDelegateId?: string): SubstreamDetail {
    const row = this.requireRoom(runId, roomId);
    this.requireAuthorization(runId, row, view, representedDelegateId);
    const authorized = view === 'omniscient' || this.isActiveMember(runId, roomId, representedDelegateId);
    return {
      room: mapSummary(row, this.activeMemberCount(runId, roomId)),
      session: this.sessionFor(row),
      members: authorized ? this.store.roomMemberships(runId, roomId).map(mapMember) : [],
      messages: authorized ? this.store.roomMessages(runId, roomId).map(mapMessage) : [],
      budgets: authorized ? this.store.roomCycleBudgets(runId, roomId).map(mapBudget) : [],
      document: authorized ? this.documentFor(runId, row) : null,
      myOpportunities: authorized && representedDelegateId !== undefined
        ? this.store.roomOpportunities(runId, ['open', 'submitted', 'declined', 'expired', 'cancelled', 'consumed'])
            .filter((opportunity) => String(opportunity.delegate_id) === representedDelegateId && (opportunity.room_id === null || String(opportunity.room_id) === roomId))
            .map(mapOpportunity)
        : [],
    };
  }

  /** Message history for one room, ascending by room_seq, roomSeq > after,
   * capped at limit (default 100, max 200). Same authorization rule as the
   * private detail arrays. */
  listMessages(runId: string, roomId: string, view: MUNView, representedDelegateId?: string, after = 0, limit = 100): { messages: SubstreamMessage[]; nextAfter: number; latestRoomSeq: number; hasMore: boolean } {
    const row = this.requireRoom(runId, roomId);
    this.requireAuthorization(runId, row, view, representedDelegateId);
    const cap = Math.min(200, Math.max(1, limit));
    // §audit SUB-01: bounded query — fetch cap+1 rows so hasMore is exact
    // without ever materializing the full thread.
    const raw = view === 'omniscient' || this.isActiveMember(runId, roomId, representedDelegateId)
      ? this.store.roomMessagesAfter(runId, roomId, after, cap + 1)
      : [];
    const hasMore = raw.length > cap;
    const page = (hasMore ? raw.slice(0, cap) : raw).map(mapMessage);
    const nextAfter = page.length > 0 ? Number(page[page.length - 1]!.roomSeq) : after;
    return { messages: page, nextAfter, latestRoomSeq: Number(row.latest_room_seq), hasMore };
  }

  /** Room members. Same authorization rule. */
  listMembers(runId: string, roomId: string, view: MUNView, representedDelegateId?: string): { members: SubstreamMember[] } {
    const row = this.requireRoom(runId, roomId);
    this.requireAuthorization(runId, row, view, representedDelegateId);
    const members = view === 'omniscient' || this.isActiveMember(runId, roomId, representedDelegateId) ? this.store.roomMemberships(runId, roomId).map(mapMember) : [];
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
        if (String(row.access) === 'invite_only') throw Object.assign(new Error('This room does not accept join requests.'), { code: 'visibility_forbidden' });
        const existing = this.store.roomMemberships(runId, roomId).find((membership) => String(membership.delegate_id) === delegateId);
        if (existing) throw Object.assign(new Error(`Delegate ${delegateId} already has a membership in room ${roomId}.`), { code: 'room_state_conflict' });
        effects.roomMembershipChanges = [{ roomId, delegateId, action: 'join_request', stepSeq }];
        break;
      }
      case 'respond_to_invite': {
        if (body.action.invite_id !== roomMembershipIdFor(roomId, delegateId)) throw Object.assign(new Error('The invitation does not belong to this delegate.'), { code: 'room_state_conflict' });
        const membership = this.store.roomMemberships(runId, roomId).find((candidate) => String(candidate.delegate_id) === delegateId);
        if (!membership || String(membership.role) !== 'invited' || String(membership.status) !== 'pending') {
          throw Object.assign(new Error(`Delegate ${delegateId} has no pending invitation to room ${roomId}.`), { code: 'room_state_conflict' });
        }
        effects.roomMembershipChanges = [{ roomId, delegateId, action: 'activate', accept: body.action.accept, stepSeq }];
        if (body.action.accept) {
          effects.roomPresenceChanges = [{ runId, delegateId, activeRoomId: roomId, enteredAtRoomSeq: Number(row.latest_room_seq), stepSeq }];
        }
        break;
      }
      case 'enter_room': {
        const membership = this.store.roomMemberships(runId, roomId).find((candidate) => String(candidate.delegate_id) === delegateId);
        if (!membership || String(membership.status) !== 'active') throw Object.assign(new Error(`Delegate ${delegateId} is not an active member of room ${roomId}.`), { code: 'room_state_conflict' });
        const presence = this.store.roomPresence(runId).find((candidate) => String(candidate.delegate_id) === delegateId);
        const entry = presenceAllowsEntry(
          presence === undefined
            ? undefined
            : { runId, delegateId, activeRoomId: presence.active_room_id === null ? null : String(presence.active_room_id), enteredAtRoomSeq: presence.entered_at_room_seq === null ? null : Number(presence.entered_at_room_seq), updatedStepSeq: Number(presence.updated_step_seq) },
          roomId,
        );
        if (!entry.ok) throw Object.assign(new Error(`Delegate ${delegateId} cannot enter room ${roomId} (${entry.code}).`), { code: 'room_state_conflict' });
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
      throw Object.assign(new Error('The submission does not match the submit_room_turn contract.'), { code: 'invalid_submission' });
    }
    if (submission.room_id !== roomId) {
      throw Object.assign(new Error('The submission room must match the request URL.'), { code: 'invalid_submission' });
    }
    const row = this.requireRoom(runId, roomId);
    if (Number(row.latest_room_seq) !== body.expectedRoomSeq) throw Object.assign(new Error('The room advanced since this submission was prepared.'), { code: 'room_state_conflict' });
    if (row.parent_session_id === null || String(row.parent_session_id) !== body.expectedParentSessionId) {
      throw Object.assign(new Error('The room parent session does not match the submission.'), { code: 'room_state_conflict' });
    }
    const opportunity = this.store.db.prepare('SELECT * FROM delegate_action_opportunities WHERE id=? AND run_id=?').get(submission.opportunity_id, runId) as Record<string, unknown> | undefined;
    if (!opportunity) throw Object.assign(new Error('The opportunity does not exist in this run.'), { code: 'opportunity_conflict' });
    if (String(opportunity.delegate_id) !== delegateId) throw Object.assign(new Error('The opportunity belongs to a different delegate.'), { code: 'opportunity_conflict' });
    if (String(opportunity.status) !== 'open') throw Object.assign(new Error('The opportunity is not open for submission.'), { code: 'opportunity_conflict' });
    if (opportunity.cycle === null || Number(opportunity.cycle) !== body.expectedCycle) throw Object.assign(new Error('The opportunity cycle does not match the submission.'), { code: 'opportunity_conflict' });
    this.store.submitOpportunity(runId, submission.opportunity_id, canonicalJson(submission), this.runStepSeq(runId));
    return { opportunityId: submission.opportunity_id, status: 'submitted' };
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  private requireRoom(runId: string, roomId: string): Record<string, unknown> {
    const row = this.store.roomRow(runId, roomId);
    if (!row) throw new Error('Substream room not found');
    return row;
  }

  private runStepSeq(runId: string): number {
    return this.store.getRun(runId)?.stepSeq ?? 0;
  }

  /** Invite-only rooms are undiscoverable to non-operators; a public
   * viewer without an active membership is rejected before any room data
   * is returned. */
  private requireAuthorization(runId: string, row: Record<string, unknown>, view: MUNView, representedDelegateId?: string): void {
    if (view === 'omniscient') return;
    if (String(row.access) === 'invite_only' && !this.isActiveMember(runId, String(row.id), representedDelegateId)) {
      throw Object.assign(new Error('Operator or active-member authorization is required for this room.'), { code: 'visibility_forbidden' });
    }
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
    if (status !== 'active' && status !== 'forming') throw Object.assign(new Error(`Room ${row.id} is ${status}; human actions require an active or forming room.`), { code: 'room_state_conflict' });
    if (row.parent_session_id === null || String(row.parent_session_id) !== expectedParentSessionId) {
      throw Object.assign(new Error('The room parent session does not match the request.'), { code: 'room_state_conflict' });
    }
    const cycle = this.sessionStateCycle(String(row.parent_session_id));
    if (cycle === null || cycle !== expectedCycle) throw Object.assign(new Error('The session cycle does not match the request.'), { code: 'room_state_conflict' });
  }

  /** The parent session's current cycle, parsed defensively from the
   * serialized session state (UnmoderatedCaucusSession has `cycle` at the
   * top level; older shapes may wrap it under `active`). */
  private sessionStateCycle(sessionId: string): number | null {
    const state = this.sessionStateOf(sessionId) ?? this.store.sessionRow(sessionId)?.config ?? null;
    if (state === null) return null;
    const cycle = cycleOf(state);
    if (cycle !== null) return cycle;
    return null;
  }

  /** The serialized session state — contract prefers store.sessionState;
   * the session row's config JSON carries the same active session object
   * when the state read is unavailable. */
  private sessionStateOf(sessionId: string): Record<string, unknown> | null {
    try {
      return this.store.sessionState(sessionId);
    } catch {
      return null;
    }
  }

  private sessionFor(row: Record<string, unknown>): SubstreamSession | null {
    if (row.parent_session_id === null) return null;
    const sessionId = String(row.parent_session_id);
    const state = this.sessionStateOf(sessionId) ?? this.store.sessionRow(sessionId)?.config ?? null;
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
    const document = this.store.db.prepare('SELECT id,title,topic,current_revision,primary_room_id FROM committee_documents WHERE id=? AND run_id=?').get(String(row.primary_document_id), runId) as Record<string, unknown> | undefined;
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
    const row = this.store.db.prepare('SELECT COUNT(*) AS n FROM deliberation_room_memberships m JOIN deliberation_rooms r ON r.id=m.room_id WHERE r.run_id=? AND m.room_id=? AND m.status=?').get(runId, roomId, 'active') as { n: number };
    return row.n;
  }

  private activeMemberCounts(runId: string): Map<string, number> {
    const rows = this.store.db.prepare('SELECT m.room_id AS roomId, COUNT(*) AS n FROM deliberation_room_memberships m JOIN deliberation_rooms r ON r.id=m.room_id WHERE r.run_id=? AND m.status=? GROUP BY m.room_id').all(runId, 'active') as Array<{ roomId: string; n: number }>;
    return new Map(rows.map((row) => [row.roomId, row.n]));
  }
}

// ---------------------------------------------------------------------------
// Row mappers (modeled on packages/application/src/deliberation-room-context.ts)
// ---------------------------------------------------------------------------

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
