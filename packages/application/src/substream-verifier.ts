/**
 * Deterministic substream verifier (Step 4A §19-§21).
 *
 * Loads one completed run, replays the authoritative substream runtime
 * events (status 'committed', authority 'authoritative', scope 'substream')
 * in stream_seq order through the SubstreamProjector, rebuilds the per-room
 * projection, compares it with the persisted room tables, and reports every
 * §21 invariant separately. Purely read-only: no database mutation anywhere.
 */
import type { HarnessDatabase } from '../../persistence/src/index.js';
import type { RuntimeEvent } from '../../domain/src/runtime-event.js';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { SubstreamProjector, type SubstreamMomentDelta } from './substream-projector.js';

export interface SubstreamInvariantResult {
  invariant: string;
  ok: boolean;
  detail?: string;
}

export interface SubstreamRoomResult {
  roomId: string;
  ok: boolean;
  checks: string[];
  mismatches: string[];
}

export interface SubstreamVerificationResult {
  ok: boolean;
  invariantResults: SubstreamInvariantResult[];
  roomResults: SubstreamRoomResult[];
}

/** §21 required invariant names — each reported separately. */
export const SUBSTREAM_INVARIANTS = [
  'room_sequence_continuous',
  'room_event_sequence_agrees_with_message_sequence',
  'one_active_presence_per_delegate',
  'membership_before_presence',
  'sender_is_active_member',
  'parent_session_exists',
  'room_parent_same_run',
  'ephemeral_room_closes_with_parent',
  'persistent_room_becomes_dormant',
  'parent_cycle_advances_exactly_once',
  'room_does_not_extend_parent_time',
  'turn_budgets_never_negative',
  'scheduler_decision_eligible_candidate',
  'wake_references_valid_room_and_participant',
  'workspace_link_run_scoped',
  'one_active_primary_workspace_per_document',
  'private_event_absent_from_public_projection',
] as const;

/** StepEvents (trace_events) that carry substream content a public
 * projection must never expose. */
const PRIVATE_SUBSTREAM_EVENT_TYPES = new Set([
  'substream.message_committed',
  'substream.membership_changed',
  'substream.presence_changed',
  'document.operation_accepted',
  'document.operation_rejected',
]);

interface FoldedRoom {
  roomId: string;
  opened: boolean;
  kind: string | null;
  access: string | null;
  status: string;
  closedStepSeq: number | null;
  latestRoomSeq: number;
  members: Set<string>;
  documentLinks: Map<string, { isPrimary: boolean; unlinkedAtStepSeq: number | null }>;
  operationAcceptedDocuments: Set<string>;
}

/** The reconstructed projection of one room, as folded from events. */
function emptyFoldedRoom(roomId: string): FoldedRoom {
  return {
    roomId,
    opened: false,
    kind: null,
    access: null,
    status: 'active',
    closedStepSeq: null,
    latestRoomSeq: 0,
    members: new Set<string>(),
    documentLinks: new Map<string, { isPrimary: boolean; unlinkedAtStepSeq: number | null }>(),
    operationAcceptedDocuments: new Set<string>(),
  };
}

function foldDelta(delta: SubstreamMomentDelta, rooms: Map<string, FoldedRoom>): void {
  const target = delta.roomId === undefined ? undefined : (rooms.get(delta.roomId) ?? emptyFoldedRoom(delta.roomId));
  if (target !== undefined && delta.roomId !== undefined) rooms.set(delta.roomId, target);
  if (delta.room && target) {
    target.opened = true;
    target.kind = delta.room.kind;
    target.access = delta.room.access;
    for (const member of delta.room.members) target.members.add(member);
  }
  if (delta.roomStatus && target) {
    target.status = delta.roomStatus.status;
    target.closedStepSeq = delta.roomStatus.closedStepSeq;
  }
  if (delta.message && target) {
    target.latestRoomSeq = Math.max(target.latestRoomSeq, delta.message.roomSeq);
  }
  if (delta.membership && target) {
    const { delegateId, action, accept } = delta.membership;
    if (action === 'leave' || action === 'remove' || action === 'decline') {
      target.members.delete(delegateId);
    } else if (action === 'invite' || action === 'join_request') {
      target.members.add(delegateId);
    } else if (action === 'respond_join_request' && accept === true) {
      target.members.add(delegateId);
    } else if (action === 'activate') {
      target.members.add(delegateId);
    }
  }
  if (delta.workspace && target) {
    target.documentLinks.set(delta.workspace.documentId, {
      isPrimary: delta.workspace.isPrimary,
      unlinkedAtStepSeq: delta.workspace.unlinkedAtStepSeq,
    });
  }
  if (delta.document && delta.document.status === 'committed' && target) {
    target.operationAcceptedDocuments.add(delta.document.documentId);
  }
}

export function verifySubstreams(store: HarnessDatabase, runId: string): SubstreamVerificationResult {
  const run = store.getRun(runId);
  if (!run) throw new Error(`Run ${runId} not found`);

  // -------------------------------------------------------------------------
  // Authoritative substream events, replayed in stream_seq order.
  // -------------------------------------------------------------------------
  const eventRows = store.db
    .prepare(
      "SELECT * FROM runtime_events WHERE run_id=? AND status='committed' AND authority='authoritative' AND scope='substream' ORDER BY stream_seq",
    )
    .all(runId) as Array<Record<string, unknown>>;
  const events = eventRows.map((row) => mapRuntimeEvent(row));

  // -------------------------------------------------------------------------
  // Persisted room tables (snake_case columns, deterministic orders).
  // -------------------------------------------------------------------------
  const rooms = (store.roomRows(runId) as Array<Record<string, unknown>>).filter((row) => row.record_state === 'committed');
  const messages = store.roomMessages(runId) as Array<Record<string, unknown>>;
  const memberships = store.roomMemberships(runId) as Array<Record<string, unknown>>;
  const presence = store.roomPresence(runId) as Array<Record<string, unknown>>;
  const budgets = store.roomCycleBudgets(runId) as Array<Record<string, unknown>>;
  const decisions = store.roomSchedulerDecisions(runId) as Array<Record<string, unknown>>;
  const wakes = store.roomWakes(runId) as Array<Record<string, unknown>>;
  const workspaceLinks = store.workspaceLinks(runId) as Array<Record<string, unknown>>;
  const sessions = store.db.prepare('SELECT * FROM committee_sessions WHERE run_id=? ORDER BY id').all(runId) as Array<Record<string, unknown>>;
  const documents = store.db.prepare('SELECT * FROM committee_documents WHERE run_id=? ORDER BY id').all(runId) as Array<Record<string, unknown>>;
  const documentRevisions = store.db
    .prepare('SELECT document_id,revision FROM committee_document_revisions WHERE document_id IN (SELECT id FROM committee_documents WHERE run_id=?) ORDER BY document_id,revision')
    .all(runId) as Array<{ document_id: string; revision: number }>;
  const stepSeqById = new Map(
    (store.db.prepare('SELECT id,step_seq FROM resolution_steps WHERE run_id=?').all(runId) as Array<{ id: string; step_seq: number }>).map((row) => [row.id, row.step_seq]),
  );

  const sessionById = new Map(sessions.map((session) => [String(session.id), session]));
  const documentById = new Map(documents.map((document) => [String(document.id), document]));
  const roomsById = new Map(rooms.map((room) => [String(room.id), room]));

  // -------------------------------------------------------------------------
  // Fold events through the projector.
  // -------------------------------------------------------------------------
  const projector = new SubstreamProjector();
  const folded = new Map<string, FoldedRoom>();
  let maxRoomEventStepSeq = 0;
  for (const event of events) {
    const stepSeq = event.committedStepId === undefined ? 0 : (stepSeqById.get(event.committedStepId) ?? 0);
    if (stepSeq > maxRoomEventStepSeq) maxRoomEventStepSeq = stepSeq;
    const delta = projector.apply(event);
    foldDelta(delta, folded);
  }

  // -------------------------------------------------------------------------
  // Per-room checks.
  // -------------------------------------------------------------------------
  const roomResults: SubstreamRoomResult[] = [];
  for (const room of rooms) {
    const roomId = String(room.id);
    const checks: string[] = [];
    const mismatches: string[] = [];
    const foldedRoom = folded.get(roomId);
    const storedMessages = messages
      .filter((message) => String(message.room_id) === roomId)
      .sort((a, b) => Number(a.room_seq) - Number(b.room_seq));

    // 1. Messages' room_seq are exactly 1..n contiguous and match the room's
    //    latest_room_seq.
    const contiguous = storedMessages.every((message, index) => Number(message.room_seq) === index + 1);
    const latestMatches = storedMessages.length === Number(room.latest_room_seq);
    if (contiguous && latestMatches) {
      checks.push(`messages contiguous 1..${storedMessages.length} matching latest_room_seq`);
    } else {
      mismatches.push(
        `message room_seq not contiguous 1..n or latest_room_seq mismatch (stored ${storedMessages.length}, latest_room_seq ${String(room.latest_room_seq)})`,
      );
    }

    // 2. Every message_committed event's payload matches the stored row.
    const messageEvents = events.filter((event) => event.eventType === 'substream.message_committed' && event.scopeId === roomId);
    const storedBySeq = new Map(storedMessages.map((message) => [Number(message.room_seq), message]));
    let messageEventMismatches = 0;
    for (const event of messageEvents) {
      const payload = event.payload;
      const roomSeq = Number(payload.roomSeq ?? payload.room_seq);
      const stored = storedBySeq.get(roomSeq);
      if (!stored) {
        mismatches.push(`message_committed event roomSeq ${roomSeq} has no stored message row`);
        messageEventMismatches += 1;
        continue;
      }
      if (String(stored.sender_delegate_id) !== String(payload.senderDelegateId ?? payload.sender_delegate_id)) {
        mismatches.push(`message_committed roomSeq ${roomSeq} sender ${String(payload.senderDelegateId ?? payload.sender_delegate_id)} != stored ${String(stored.sender_delegate_id)}`);
        messageEventMismatches += 1;
      }
      if (String(stored.text_hash) !== String(payload.textHash ?? payload.text_hash)) {
        mismatches.push(`message_committed roomSeq ${roomSeq} textHash ${String(payload.textHash ?? payload.text_hash)} != stored ${String(stored.text_hash)}`);
        messageEventMismatches += 1;
      }
      const recomputed = sha256Canonical(String(stored.text));
      if (recomputed !== String(stored.text_hash)) {
        mismatches.push(`message roomSeq ${roomSeq} text does not hash to stored text_hash (expected ${String(stored.text_hash)}, got ${recomputed})`);
        messageEventMismatches += 1;
      }
    }
    if (messageEventMismatches === 0 && messageEvents.length === storedMessages.length) {
      checks.push(`${messageEvents.length} message_committed events match stored rows (sender, textHash, text hash)`);
    } else if (messageEventMismatches === 0) {
      checks.push(`${messageEvents.length} message_committed events match stored rows`);
    }

    // 3. A room_opened event exists for the persisted room.
    if (foldedRoom?.opened) {
      checks.push('room_opened event exists');
    } else {
      mismatches.push('no substream.room_opened event for persisted room');
    }

    // 4. Persisted status matches the reconstructed terminal status
    //    (from room_status_changed events, else 'active').
    const expectedStatus = foldedRoom?.status ?? 'active';
    if (String(room.status) === expectedStatus) {
      checks.push(`status matches reconstructed terminal status (${expectedStatus})`);
    } else {
      mismatches.push(`status ${String(room.status)} != reconstructed ${expectedStatus}`);
    }

    // 5. Working paper: a room with a primary document must have the
    //    document (revision 0) or an accepted document-operation chain.
    const primaryDocumentId = room.primary_document_id;
    if (primaryDocumentId === null || primaryDocumentId === undefined) {
      checks.push('no primary document (no working paper required)');
    } else {
      const documentExists = documentById.has(String(primaryDocumentId));
      const revisionZero = documentRevisions.some((revision) => revision.document_id === String(primaryDocumentId) && revision.revision === 0);
      const acceptedChain = foldedRoom?.operationAcceptedDocuments.has(String(primaryDocumentId)) ?? false;
      if (documentExists && (revisionZero || acceptedChain)) {
        checks.push('working paper present (document with revision 0 or accepted operation chain)');
      } else {
        mismatches.push(`working paper document ${String(primaryDocumentId)} missing (document ${documentExists ? 'exists' : 'missing'}, revision 0 ${revisionZero ? 'exists' : 'missing'}, accepted chain ${acceptedChain ? 'exists' : 'missing'})`);
      }
    }

    roomResults.push({ roomId, ok: mismatches.length === 0, checks, mismatches });
  }

  // -------------------------------------------------------------------------
  // §21 invariants — each reported separately.
  // -------------------------------------------------------------------------
  const invariantResults: SubstreamInvariantResult[] = [];
  const result = (invariant: string, ok: boolean, detail?: string): void => {
    invariantResults.push({ invariant, ok, ...(detail === undefined ? {} : { detail }) });
  };

  // room_sequence_continuous: each room's stored message room_seq is exactly
  // 1..n (no gaps, no duplicates).
  {
    const failures: string[] = [];
    for (const room of rooms) {
      const roomId = String(room.id);
      const seqs = messages
        .filter((message) => String(message.room_id) === roomId)
        .map((message) => Number(message.room_seq))
        .sort((a, b) => a - b);
      if (!seqs.every((seq, index) => seq === index + 1)) failures.push(`${roomId}: ${seqs.join(',')}`);
    }
    result('room_sequence_continuous', failures.length === 0, failures.length === 0 ? `${rooms.length} rooms contiguous` : failures.join('; '));
  }

  // room_event_sequence_agrees_with_message_sequence: the message_committed
  // events in stream order carry room_seq 1..n and agree with the persisted
  // message sequence and the room's latest_room_seq.
  {
    const failures: string[] = [];
    for (const room of rooms) {
      const roomId = String(room.id);
      const eventSeqs = events
        .filter((event) => event.eventType === 'substream.message_committed' && event.scopeId === roomId)
        .map((event) => Number(event.payload.roomSeq ?? event.payload.room_seq));
      const contiguous = eventSeqs.every((seq, index) => seq === index + 1);
      const agrees = eventSeqs.length === Number(room.latest_room_seq);
      if (!contiguous || !agrees) failures.push(`${roomId}: events ${eventSeqs.join(',')} vs latest_room_seq ${String(room.latest_room_seq)}`);
    }
    result('room_event_sequence_agrees_with_message_sequence', failures.length === 0, failures.length === 0 ? `message events agree with ${rooms.length} rooms` : failures.join('; '));
  }

  // one_active_presence_per_delegate: no delegate has more than one presence
  // row with an active room, and every active room is a room of this run.
  {
    const failures: string[] = [];
    const activeByDelegate = new Map<string, string[]>();
    for (const row of presence) {
      if (row.active_room_id === null || row.active_room_id === undefined) continue;
      const delegateId = String(row.delegate_id);
      const active = activeByDelegate.get(delegateId) ?? [];
      active.push(String(row.active_room_id));
      activeByDelegate.set(delegateId, active);
      if (!roomsById.has(String(row.active_room_id))) failures.push(`presence ${delegateId} references unknown room ${String(row.active_room_id)}`);
    }
    for (const [delegateId, active] of activeByDelegate) {
      if (active.length > 1) failures.push(`${delegateId} active in ${active.length} rooms`);
    }
    result('one_active_presence_per_delegate', failures.length === 0, failures.length === 0 ? `${activeByDelegate.size} delegates actively present` : failures.join('; '));
  }

  // membership_before_presence: an active presence requires an active
  // membership in the same room.
  {
    const failures: string[] = [];
    for (const row of presence) {
      if (row.active_room_id === null || row.active_room_id === undefined) continue;
      const membership = memberships.find((item) => String(item.room_id) === String(row.active_room_id) && String(item.delegate_id) === String(row.delegate_id));
      if (!membership || String(membership.status) !== 'active' || membership.joined_step_seq === null || membership.joined_step_seq === undefined) {
        failures.push(`${String(row.delegate_id)} present in ${String(row.active_room_id)} without active membership`);
      }
    }
    result('membership_before_presence', failures.length === 0, failures.length === 0 ? 'all active presence backed by active membership' : failures.join('; '));
  }

  // sender_is_active_member: every message sender is an active member of the
  // room at the message's committed step.
  {
    const failures: string[] = [];
    for (const message of messages) {
      const membership = memberships.find((item) => String(item.room_id) === String(message.room_id) && String(item.delegate_id) === String(message.sender_delegate_id));
      const stepSeq = message.committed_step_id === null || message.committed_step_id === undefined ? 0 : (stepSeqById.get(String(message.committed_step_id)) ?? 0);
      const joinedBefore = membership?.joined_step_seq === null || membership?.joined_step_seq === undefined ? false : Number(membership.joined_step_seq) <= stepSeq;
      const leftAfter = membership?.left_step_seq === null || membership?.left_step_seq === undefined ? true : Number(membership.left_step_seq) > stepSeq;
      if (!membership || String(membership.status) !== 'active' || !joinedBefore || !leftAfter) {
        failures.push(`message ${String(message.id)} sender ${String(message.sender_delegate_id)} not active member of ${String(message.room_id)} at step ${stepSeq}`);
      }
    }
    result('sender_is_active_member', failures.length === 0, failures.length === 0 ? `${messages.length} senders authorized` : failures.join('; '));
  }

  // parent_session_exists: every room's parent_session_id references a
  // committee_sessions row. (committee_sessions has no parent_session_id
  // column, so there is no session-to-session parent to check.)
  {
    const failures: string[] = [];
    for (const room of rooms) {
      const parentSessionId = room.parent_session_id;
      if (parentSessionId === null || parentSessionId === undefined) continue;
      if (!sessionById.has(String(parentSessionId))) failures.push(`room ${String(room.id)} parent session ${String(parentSessionId)} missing`);
    }
    result('parent_session_exists', failures.length === 0, failures.length === 0 ? `${sessions.length} sessions for ${rooms.length} rooms` : failures.join('; '));
  }

  // room_parent_same_run: the parent session belongs to the same run.
  {
    const failures: string[] = [];
    for (const room of rooms) {
      const parentSessionId = room.parent_session_id;
      if (parentSessionId === null || parentSessionId === undefined) continue;
      const session = sessionById.get(String(parentSessionId));
      if (session && String(session.run_id) !== String(room.run_id)) {
        failures.push(`room ${String(room.id)} parent session ${String(parentSessionId)} belongs to run ${String(session.run_id)}`);
      }
    }
    result('room_parent_same_run', failures.length === 0, failures.length === 0 ? 'all room parents in same run' : failures.join('; '));
  }

  // ephemeral_room_closes_with_parent: for a completed run, ephemeral rooms
  // are closed with a closed_step_seq set.
  {
    const completed = run.status === 'completed';
    const failures: string[] = [];
    for (const room of rooms) {
      if (String(room.persistence) !== 'ephemeral') continue;
      if (!completed) continue;
      if (String(room.status) !== 'closed' || room.closed_step_seq === null || room.closed_step_seq === undefined) {
        failures.push(`${String(room.id)} status ${String(room.status)} closed_step_seq ${String(room.closed_step_seq)}`);
      }
    }
    result(
      'ephemeral_room_closes_with_parent',
      failures.length === 0,
      completed ? (failures.length === 0 ? 'all ephemeral rooms closed' : failures.join('; ')) : 'run not completed; skipped',
    );
  }

  // persistent_room_becomes_dormant: for a completed run, persistent rooms
  // are dormant outside their permitted context.
  {
    const completed = run.status === 'completed';
    const failures: string[] = [];
    for (const room of rooms) {
      if (String(room.persistence) !== 'persistent') continue;
      if (!completed) continue;
      if (String(room.status) !== 'dormant') failures.push(`${String(room.id)} status ${String(room.status)}`);
    }
    result(
      'persistent_room_becomes_dormant',
      failures.length === 0,
      completed ? (failures.length === 0 ? 'all persistent rooms dormant' : failures.join('; ')) : 'run not completed; skipped',
    );
  }

  // parent_cycle_advances_exactly_once: one substream.cycle_settled event per
  // cycle; remainingSeconds strictly decreases by secondsPerCycle each
  // settlement; the parent session's remaining_seconds equals initial minus
  // count*secondsPerCycle.
  {
    const settlements = store.db
      .prepare("SELECT event_seq,payload_json FROM trace_events WHERE run_id=? AND type='substream.cycle_settled' ORDER BY event_seq")
      .all(runId) as Array<{ event_seq: number; payload_json: string }>;
    const failures: string[] = [];
    const parentSessions = new Set<string>();
    for (const room of rooms) {
      if (room.parent_session_id !== null && room.parent_session_id !== undefined) parentSessions.add(String(room.parent_session_id));
    }
    let detail = `${settlements.length} settlements`;
    for (const sessionId of parentSessions) {
      const session = sessionById.get(sessionId);
      if (!session) {
        failures.push(`parent session ${sessionId} missing`);
        continue;
      }
      const config = (typeof session.config_json === 'string' ? JSON.parse(session.config_json) : {}) as Record<string, unknown>;
      const totalSeconds = Number(config.totalSeconds ?? session.total_seconds);
      const maxCycles = Number(config.maxCycles);
      const secondsPerCycle = Number(config.secondsPerCycle);
      if (settlements.length !== maxCycles) failures.push(`session ${sessionId}: ${settlements.length} settlements != ${maxCycles} cycles`);
      const remaining: number[] = settlements.map((settlement) => Number((JSON.parse(settlement.payload_json) as Record<string, unknown>).remainingSeconds));
      const decreasingBy = remaining.every((value, index) => value === totalSeconds - (index + 1) * secondsPerCycle);
      if (!decreasingBy) failures.push(`session ${sessionId}: remainingSeconds ${remaining.join(',')} not strictly decreasing by ${secondsPerCycle}`);
      const sessionRemaining = Number(session.remaining_seconds);
      const expectedRemaining = totalSeconds - settlements.length * secondsPerCycle;
      if (sessionRemaining !== expectedRemaining) failures.push(`session ${sessionId}: remaining_seconds ${sessionRemaining} != ${expectedRemaining}`);
      detail = `${settlements.length} settlements, remaining ${remaining.join(',')}`;
    }
    result('parent_cycle_advances_exactly_once', failures.length === 0, failures.length === 0 ? detail : failures.join('; '));
  }

  // room_does_not_extend_parent_time: the max step among the session's room
  // events does not exceed the run's completed step.
  {
    const ok = maxRoomEventStepSeq <= run.stepSeq;
    result('room_does_not_extend_parent_time', ok, ok ? `max room event step ${maxRoomEventStepSeq} <= run step ${run.stepSeq}` : `room events extend to step ${maxRoomEventStepSeq} > run step ${run.stepSeq}`);
  }

  // turn_budgets_never_negative: turns_consumed <= turn_budget and
  // stale_retries_used <= 1 on every budget row.
  {
    const failures: string[] = [];
    for (const budget of budgets) {
      const turnsConsumed = Number(budget.turns_consumed);
      const turnBudget = Number(budget.turn_budget);
      const staleRetries = Number(budget.stale_retries_used);
      if (turnsConsumed < 0 || turnsConsumed > turnBudget || staleRetries < 0 || staleRetries > 1) {
        failures.push(`${String(budget.room_id)} cycle ${String(budget.cycle)}: ${turnsConsumed}/${turnBudget} turns, ${staleRetries} stale retries`);
      }
    }
    result('turn_budgets_never_negative', failures.length === 0, failures.length === 0 ? `${budgets.length} budget rows within limits` : failures.join('; '));
  }

  // scheduler_decision_eligible_candidate: the decided delegate has an active
  // membership in that room at the decision's step.
  {
    const failures: string[] = [];
    for (const decision of decisions) {
      const membership = memberships.find((item) => String(item.room_id) === String(decision.room_id) && String(item.delegate_id) === String(decision.delegate_id));
      const stepSeq = Number(decision.step_seq);
      const joinedBefore = membership?.joined_step_seq === null || membership?.joined_step_seq === undefined ? false : Number(membership.joined_step_seq) <= stepSeq;
      const leftAfter = membership?.left_step_seq === null || membership?.left_step_seq === undefined ? true : Number(membership.left_step_seq) > stepSeq;
      if (!membership || String(membership.status) !== 'active' || !joinedBefore || !leftAfter) {
        failures.push(`decision ${String(decision.id)}: ${String(decision.delegate_id)} not eligible in ${String(decision.room_id)} at step ${stepSeq}`);
      }
    }
    result('scheduler_decision_eligible_candidate', failures.length === 0, failures.length === 0 ? `${decisions.length} decisions eligible` : failures.join('; '));
  }

  // wake_references_valid_room_and_participant: the wake's room exists and
  // the delegate is a participant (membership) of that room.
  {
    const failures: string[] = [];
    for (const wake of wakes) {
      const roomId = String(wake.room_id);
      if (!roomsById.has(roomId)) {
        failures.push(`wake ${String(wake.id)} references unknown room ${roomId}`);
        continue;
      }
      const membership = memberships.find((item) => String(item.room_id) === roomId && String(item.delegate_id) === String(wake.delegate_id));
      if (!membership) failures.push(`wake ${String(wake.id)} delegate ${String(wake.delegate_id)} is not a participant of ${roomId}`);
    }
    result('wake_references_valid_room_and_participant', failures.length === 0, failures.length === 0 ? `${wakes.length} wakes reference valid rooms and participants` : failures.join('; '));
  }

  // workspace_link_run_scoped: the link's run_id equals the document's run_id.
  {
    const failures: string[] = [];
    for (const link of workspaceLinks) {
      const document = documentById.get(String(link.document_id));
      if (!document) {
        failures.push(`link ${String(link.id)} references missing document ${String(link.document_id)}`);
        continue;
      }
      if (String(link.run_id) !== String(document.run_id)) {
        failures.push(`link ${String(link.id)} run ${String(link.run_id)} != document run ${String(document.run_id)}`);
      }
    }
    result('workspace_link_run_scoped', failures.length === 0, failures.length === 0 ? `${workspaceLinks.length} links run-scoped` : failures.join('; '));
  }

  // one_active_primary_workspace_per_document: at most one primary,
  // unlinked workspace link per document.
  {
    const failures: string[] = [];
    const activePrimaryByDocument = new Map<string, number>();
    for (const link of workspaceLinks) {
      if (Number(link.is_primary) !== 1) continue;
      if (link.unlinked_at_step_seq !== null && link.unlinked_at_step_seq !== undefined) continue;
      const documentId = String(link.document_id);
      activePrimaryByDocument.set(documentId, (activePrimaryByDocument.get(documentId) ?? 0) + 1);
    }
    for (const [documentId, count] of activePrimaryByDocument) {
      if (count > 1) failures.push(`document ${documentId} has ${count} active primary links`);
    }
    result('one_active_primary_workspace_per_document', failures.length === 0, failures.length === 0 ? `${activePrimaryByDocument.size} documents with one active primary workspace` : failures.join('; '));
  }

  // private_event_absent_from_public_projection: no delegate_private substream
  // content in the public (public|system) stream, and no invite_only
  // room_opened milestone in the public projection.
  {
    const failures: string[] = [];
    for (const event of events) {
      if (event.visibility !== 'public' && event.visibility !== 'system') continue;
      if (PRIVATE_SUBSTREAM_EVENT_TYPES.has(event.eventType)) {
        failures.push(`private event ${event.eventType} (stream ${event.streamSeq}) appears with visibility ${event.visibility}`);
      }
      if (event.eventType === 'substream.room_opened') {
        const access = String(event.payload.access ?? event.payload.access);
        if (access === 'invite_only') failures.push(`invite_only room_opened (stream ${event.streamSeq}) is publicly visible`);
      }
    }
    // The public StepEvent projection must not contain an invite_only room
    // milestone either (StepEvents for invite_only rooms are not emitted).
    const publicRoomOpened = store.db
      .prepare("SELECT payload_json FROM trace_events WHERE run_id=? AND type='substream.room_opened'")
      .all(runId) as Array<{ payload_json: string }>;
    for (const row of publicRoomOpened) {
      const access = String((JSON.parse(row.payload_json) as Record<string, unknown>).access);
      if (access === 'invite_only') failures.push('public StepEvent projection contains an invite_only room_opened milestone');
    }
    result('private_event_absent_from_public_projection', failures.length === 0, failures.length === 0 ? 'no private substream content in public projection' : failures.join('; '));
  }

  const ok = invariantResults.every((item) => item.ok) && roomResults.every((room) => room.ok);
  return { ok, invariantResults, roomResults };
}

/** Map a runtime_events row to the domain RuntimeEvent shape (mirrors
 * SqliteRuntimeEventStore.mapRow; the verifier reads with its own filter so
 * it stays independent of store pagination). */
function mapRuntimeEvent(row: Record<string, unknown>): RuntimeEvent {
  const optionalString = (name: string): { [key: string]: string } => {
    const value = row[name];
    return value === null || value === undefined ? {} : { [name.replace(/(_[a-z])/g, (match) => match[1]!.toUpperCase())]: String(value) };
  };
  return {
    id: String(row.id),
    runId: String(row.run_id),
    streamSeq: Number(row.stream_seq),
    eventType: String(row.event_type),
    authority: row.authority as RuntimeEvent['authority'],
    visibility: row.visibility as RuntimeEvent['visibility'],
    channel: row.channel as RuntimeEvent['channel'],
    ...optionalString('step_attempt_id'),
    ...optionalString('committed_step_id'),
    ...optionalString('activity_id'),
    ...optionalString('invocation_id'),
    ...optionalString('trace_node_id'),
    ...optionalString('actor_id'),
    ...optionalString('domain_event_id'),
    ...optionalString('status'),
    ...optionalString('summary'),
    ...(row.scope === null || row.scope === undefined ? {} : { scope: row.scope as Exclude<RuntimeEvent['scope'], undefined> }),
    ...optionalString('scope_id'),
    ...(row.room_seq === null || row.room_seq === undefined ? {} : { roomSeq: Number(row.room_seq) }),
    payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
    occurredAt: String(row.occurred_at),
  };
}
