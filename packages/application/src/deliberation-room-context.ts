/**
 * Deliberation-room execution context (Phase 4 — substreams).
 *
 * The session handlers are pure: every room fact they plan and reduce over
 * comes from THIS committed-state context, which the engine builds once per
 * step. The context is deterministic — the scheduler clock is derived from
 * committed state, never the wall clock — so mock runs replay exactly.
 */
import type { DelegateView, RunView } from '../../contracts/src/index.js';
import type { DocumentRepository } from '../../ports/src/index.js';
import type { SqliteDocumentRepository } from '../../persistence/src/index.js';
import type { HarnessDatabase } from '../../persistence/src/index.js';
import type { DocumentConflict } from '../../domain/src/document-operations.js';
import type {
  DeliberationRoom,
  DeliberationRoomAccess,
  DeliberationRoomKind,
  DeliberationRoomMembership,
  DeliberationRoomMessage,
  DelegateRoomPresence,
  RoomLimits,
} from '../../domain/src/deliberation-room.js';
import { calculateActiveRoomCap, DEFAULT_ROOM_LIMITS } from '../../domain/src/deliberation-room.js';
import type { CommitteeDocumentView, ResolutionDocumentContent } from '../../domain/src/documents.js';
import type { RoomParticipantRuntime, RoomWakeReason } from '../../domain/src/room-scheduler.js';
import { schedulerClockMs } from '../../domain/src/room-scheduler.js';
import type { UnmoderatedCaucusSession } from '../../domain/src/session.js';
import { roomContextPrompt } from '../../domain/src/deliberation-room.js';

/** A committed deliberation-room_cycle_budgets row (pure shape). */
export interface RoomCycleBudgetRow {
  id: string;
  runId: string;
  roomId: string;
  cycle: number;
  turnBudget: number;
  turnsConsumed: number;
  staleRetriesUsed: number;
  createdStepSeq: number;
}

/** A committed document_workspace_links row (pure shape). */
export interface WorkspaceLinkRow {
  id: string;
  runId: string;
  documentId: string;
  roomId: string;
  isPrimary: boolean;
  linkedAtStepSeq: number;
  unlinkedAtStepSeq: number | null;
}

/** A committed delegate_action_opportunities row (pure shape). */
export interface OpportunityRow {
  id: string;
  runId: string;
  windowId: string;
  delegateId: string;
  actionKind: string;
  contextSnapshotId: string;
  contextHash: string;
  status: string;
  cycle: number | null;
  roomId: string | null;
  createdStepSeq: number;
  submissionJson: string | null;
}

/** All committed room facts the unmoderated-caucus handler plans with. */
export interface RoomPlanContext {
  runId: string;
  sessionId: string;
  cycle: number;
  finalCycle: boolean;
  /** Deterministic scheduler clock at the step being planned. */
  nowMs: number;
  runSeed: string;
  maxConcurrentCalls: number;
  cap: number;
  limits: RoomLimits;
  rooms: Map<string, DeliberationRoom>;
  memberships: Map<string, DeliberationRoomMembership[]>;
  presence: Map<string, DelegateRoomPresence>;
  /** Keyed `${roomId}\u0001${delegateId}`. */
  runtime: Map<string, RoomParticipantRuntime>;
  /** Keyed `${roomId}\u0001${cycle}`. */
  budgets: Map<string, RoomCycleBudgetRow>;
  messages: Map<string, DeliberationRoomMessage[]>;
  workspaceLinks: WorkspaceLinkRow[];
  documents: Map<string, CommitteeDocumentView>;
  documentContents: Map<string, ResolutionDocumentContent>;
  /** Current committed revision per document. */
  documentRevisions: Map<string, number>;
  openConflicts: Map<string, DocumentConflict[]>;
  /** Run-wide document count — id fabrication must not collide with unlinked heads (§audit PERF-03). */
  documentCount: number;
  opportunities: OpportunityRow[];
  /** Committed scheduler decisions for the current cycle (ordinal base). */
  decisionsThisCycle: number;
  /** Committed wakes per (room, delegate) for the current cycle. */
  wakesThisCycle: Map<string, number>;
  delegates: DelegateView[];
  stepSeq: number;
}

export function runtimeKey(roomId: string, delegateId: string): string {
  return `${roomId}\u0001${delegateId}`;
}

export function budgetKey(roomId: string, cycle: number): string {
  return `${roomId}\u0001${cycle}`;
}

export function mapRoomRow(row: Record<string, unknown>): DeliberationRoom {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    kind: String(row.kind) as DeliberationRoomKind,
    title: String(row.title),
    purpose: String(row.purpose),
    access: String(row.access) as DeliberationRoomAccess,
    persistence: String(row.persistence) as DeliberationRoom['persistence'],
    status: String(row.status) as DeliberationRoom['status'],
    createdByDelegateId: String(row.created_by_delegate_id),
    hostDelegateId: String(row.host_delegate_id),
    parentSessionId: row.parent_session_id === null ? null : String(row.parent_session_id),
    primaryDocumentId: row.primary_document_id === null ? null : String(row.primary_document_id),
    maxMembers: Number(row.max_members),
    latestRoomSeq: Number(row.latest_room_seq),
    turnsUsed: Number(row.turns_used),
    totalTurnLimit: Number(row.total_turn_limit),
    idleCycles: Number(row.idle_cycles),
    createdStepSeq: Number(row.created_step_seq),
    closedStepSeq: row.closed_step_seq === null ? null : Number(row.closed_step_seq),
  };
}

export function mapMembershipRow(row: Record<string, unknown>): DeliberationRoomMembership {
  return {
    id: String(row.id),
    roomId: String(row.room_id),
    delegateId: String(row.delegate_id),
    role: String(row.role) as DeliberationRoomMembership['role'],
    status: String(row.status) as DeliberationRoomMembership['status'],
    invitedByDelegateId: row.invited_by_delegate_id === null ? null : String(row.invited_by_delegate_id),
    joinedStepSeq: row.joined_step_seq === null ? null : Number(row.joined_step_seq),
    leftStepSeq: row.left_step_seq === null ? null : Number(row.left_step_seq),
  };
}

export function mapPresenceRow(row: Record<string, unknown>): DelegateRoomPresence {
  return {
    runId: String(row.run_id),
    delegateId: String(row.delegate_id),
    activeRoomId: row.active_room_id === null ? null : String(row.active_room_id),
    enteredAtRoomSeq: row.entered_at_room_seq === null ? null : Number(row.entered_at_room_seq),
    updatedStepSeq: Number(row.updated_step_seq),
  };
}

export function mapMessageRow(row: Record<string, unknown>): DeliberationRoomMessage {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    roomId: String(row.room_id),
    roomSeq: Number(row.room_seq),
    senderDelegateId: String(row.sender_delegate_id),
    basedOnRoomSeq: Number(row.based_on_room_seq),
    replyToMessageId: row.reply_to_message_id === null ? null : String(row.reply_to_message_id),
    addressedDelegateIds: JSON.parse(String(row.addressed_delegate_ids_json)) as string[],
    referencedDocumentIds: JSON.parse(String(row.referenced_document_ids_json)) as string[],
    referencedClauseIds: JSON.parse(String(row.referenced_clause_ids_json)) as string[],
    responseRequested: Number(row.response_requested) === 1,
    text: String(row.text),
    textHash: String(row.text_hash),
    controllerType: String(row.controller_type) as DeliberationRoomMessage['controllerType'],
    invocationId: row.invocation_id === null ? null : String(row.invocation_id),
    userCommandId: row.user_command_id === null ? null : String(row.user_command_id),
    committedStepId: String(row.committed_step_id),
    createdAt: String(row.created_at),
  };
}

export function mapRuntimeRow(row: Record<string, unknown>): RoomParticipantRuntime {
  return {
    roomId: String(row.room_id),
    delegateId: String(row.delegate_id),
    lastSeenRoomSeq: Number(row.last_seen_room_seq),
    lastSpokeRoomSeq: row.last_spoke_room_seq === null ? null : Number(row.last_spoke_room_seq),
    nextEligibleAt: row.next_eligible_at === null ? null : String(row.next_eligible_at),
    cooldownUntil: row.cooldown_until === null ? null : String(row.cooldown_until),
    consecutiveTurns: Number(row.consecutive_turns),
    turnsUsed: Number(row.turns_used),
    wakeReasons: JSON.parse(String(row.wake_reasons_json)) as RoomWakeReason[],
    status: String(row.status) as RoomParticipantRuntime['status'],
  };
}

export function mapBudgetRow(row: Record<string, unknown>): RoomCycleBudgetRow {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    roomId: String(row.room_id),
    cycle: Number(row.cycle),
    turnBudget: Number(row.turn_budget),
    turnsConsumed: Number(row.turns_consumed),
    staleRetriesUsed: Number(row.stale_retries_used),
    createdStepSeq: Number(row.created_step_seq),
  };
}

export function mapWorkspaceLinkRow(row: Record<string, unknown>): WorkspaceLinkRow {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    documentId: String(row.document_id),
    roomId: String(row.room_id),
    isPrimary: Number(row.is_primary) === 1,
    linkedAtStepSeq: Number(row.linked_at_step_seq),
    unlinkedAtStepSeq: row.unlinked_at_step_seq === null ? null : Number(row.unlinked_at_step_seq),
  };
}

export function mapOpportunityRow(row: Record<string, unknown>): OpportunityRow {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    windowId: String(row.window_id),
    delegateId: String(row.delegate_id),
    actionKind: String(row.action_kind),
    contextSnapshotId: String(row.context_snapshot_id),
    contextHash: String(row.context_hash),
    status: String(row.status),
    cycle: row.cycle === null ? null : Number(row.cycle),
    roomId: row.room_id === null ? null : String(row.room_id),
    createdStepSeq: Number(row.created_step_seq),
    submissionJson: row.submission_json === null ? null : String(row.submission_json),
  };
}


/** Build the ROOM_CONTEXT prompt line for one delegate's room turn, from
 * committed state only (the deterministic mock scripts off this JSON). */
export function roomContextPromptFor(
  store: HarnessDatabase,
  documents: SqliteDocumentRepository,
  run: RunView,
  delegateId: string,
  roomId: string,
): string {
  const state = store.state(run.id) as { activeSession?: UnmoderatedCaucusSession | null };
  const session = state.activeSession;
  const roomRow = store.roomRow(run.id, roomId);
  const memberships = store.roomMemberships(run.id, roomId);
  const membership = memberships.find((row) => String(row.delegate_id) === delegateId);
  const presence = store.roomPresence(run.id).find((row) => String(row.delegate_id) === delegateId);
  const runtime = store.roomRuntimeRows(run.id, roomId).find((row) => String(row.delegate_id) === delegateId);
  const messages = store.roomMessages(run.id, roomId);
  const memberIds = memberships.filter((row) => String(row.status) === 'active').map((row) => String(row.delegate_id));
  const primaryDocumentId = roomRow && roomRow.primary_document_id !== null ? String(roomRow.primary_document_id) : null;
  let currentDocumentRevision: number | null = null;
  if (primaryDocumentId) {
    try {
      currentDocumentRevision = documents.currentRevision(run.id, primaryDocumentId).revision;
    } catch {
      currentDocumentRevision = null;
    }
  }
  const discoverableRooms = store.roomRows(run.id)
    .filter((row) => {
      const status = String(row.status);
      const access = String(row.access);
      const id = String(row.id);
      if (status !== 'active' || id === roomId || access === 'invite_only') return false;
      return !memberships.some((item) => String(item.delegate_id) === delegateId);
    })
    .map((row) => ({ id: String(row.id), title: String(row.title), access: String(row.access) as DeliberationRoomAccess }));
  return roomContextPrompt({
    delegateId,
    roomId,
    roomTitle: roomRow ? String(roomRow.title) : '',
    roomKind: (roomRow ? String(roomRow.kind) : 'negotiation') as DeliberationRoomKind,
    cycle: session?.kind === 'unmoderated_caucus' ? session.cycle : 0,
    finalCycle: session?.kind === 'unmoderated_caucus' ? session.finalCycle : false,
    turnsUsed: runtime ? Number(runtime.turns_used) : 0,
    consecutiveTurns: runtime ? Number(runtime.consecutive_turns) : 0,
    latestRoomSeq: roomRow ? Number(roomRow.latest_room_seq) : 0,
    latestMessageId: messages.at(-1) ? String(messages.at(-1)!.id) : null,
    activeMember: membership !== undefined && String(membership.status) === 'active',
    presenceRoomId: presence && presence.active_room_id !== null ? String(presence.active_room_id) : null,
    membershipStatus: membership ? String(membership.status) : 'none',
    totalTurnLimit: roomRow ? Number(roomRow.total_turn_limit) : 0,
    primaryDocumentId,
    currentDocumentRevision,
    memberIds,
    discoverableRooms,
  });
}

/** Build the deterministic room context for one planning step. The engine
 * calls this once per advance, immediately before planning, so plan and
 * reduce see the same committed state. §audit PERF-03: state comes from the
 * session-scoped store snapshot (active rooms + their memberships/runtime/
 * budgets/messages + the document heads those rooms link) — never the
 * run-wide room history. */
export function buildRoomPlanContext(
  store: HarnessDatabase,
  documents: DocumentRepository,
  run: RunView,
  session: UnmoderatedCaucusSession,
): RoomPlanContext {
  const snapshot = store.loadUnmoderatedCycleSnapshot(run.id);
  const rooms = new Map<string, DeliberationRoom>();
  for (const row of snapshot.rooms) {
    const room = mapRoomRow(row);
    rooms.set(room.id, room);
  }
  const memberships = new Map<string, DeliberationRoomMembership[]>();
  for (const row of snapshot.memberships) {
    const membership = mapMembershipRow(row);
    const list = memberships.get(membership.roomId) ?? [];
    list.push(membership);
    memberships.set(membership.roomId, list);
  }
  const presence = new Map<string, DelegateRoomPresence>();
  for (const row of snapshot.presence) {
    const item = mapPresenceRow(row);
    presence.set(item.delegateId, item);
  }
  const runtime = new Map<string, RoomParticipantRuntime>();
  for (const row of snapshot.runtime) {
    const item = mapRuntimeRow(row);
    runtime.set(runtimeKey(item.roomId, item.delegateId), item);
  }
  const budgets = new Map<string, RoomCycleBudgetRow>();
  for (const row of snapshot.budgets) {
    const item = mapBudgetRow(row);
    budgets.set(budgetKey(item.roomId, item.cycle), item);
  }
  const messages = new Map<string, DeliberationRoomMessage[]>();
  for (const row of snapshot.messages) {
    const item = mapMessageRow(row);
    const list = messages.get(item.roomId) ?? [];
    list.push(item);
    messages.set(item.roomId, list);
  }
  const workspaceLinks = snapshot.workspaceLinks.map(mapWorkspaceLinkRow);
  // All statuses: the planner gates roomless re-draws on committed
  // opportunities; the reducer filters by status itself.
  const opportunities = snapshot.opportunities.map(mapOpportunityRow);
  const documentMap = new Map<string, CommitteeDocumentView>();
  const documentContents = new Map<string, ResolutionDocumentContent>();
  const documentRevisions = new Map<string, number>();
  for (const row of snapshot.documents) {
    const document = documents.get(run.id, String(row.id));
    if (!document) continue;
    documentMap.set(document.id, document);
    documentContents.set(document.id, documents.currentRevision(run.id, document.id).content);
    documentRevisions.set(document.id, documents.currentRevision(run.id, document.id).revision);
  }
  const openConflicts = new Map<string, DocumentConflict[]>();
  for (const documentId of documentMap.keys()) {
    const conflicts = documents.listOpenConflicts(run.id, documentId);
    if (conflicts.length) openConflicts.set(documentId, conflicts);
  }
  const decisionsThisCycle = snapshot.schedulerDecisions.filter((row) => Number(row.cycle) === session.cycle).length;
  const wakesThisCycle = new Map<string, number>();
  for (const row of snapshot.wakes) {
    if (Number(row.cycle) !== session.cycle) continue;
    const key = runtimeKey(String(row.room_id), String(row.delegate_id));
    wakesThisCycle.set(key, (wakesThisCycle.get(key) ?? 0) + 1);
  }
  return {
    runId: run.id,
    sessionId: session.id,
    cycle: session.cycle,
    finalCycle: session.finalCycle,
    nowMs: schedulerClockMs({ createdAt: run.createdAt, stepSeq: run.stepSeq + 1 }),
    runSeed: run.seed,
    maxConcurrentCalls: run.config.provider.concurrency,
    cap: calculateActiveRoomCap(store.delegates(run.id).length),
    limits: DEFAULT_ROOM_LIMITS,
    rooms,
    memberships,
    presence,
    runtime,
    budgets,
    messages,
    workspaceLinks,
    documents: documentMap,
    documentContents,
    documentRevisions,
    openConflicts,
    documentCount: snapshot.documentCount,
    opportunities,
    decisionsThisCycle,
    wakesThisCycle,
    delegates: store.delegates(run.id),
    stepSeq: run.stepSeq,
  };
}
/** §audit PERF-03: ROOM_CONTEXT prompt line derived from the shared planning
 * snapshot — the per-invocation prompt never re-reads the store. `session`
 * carries the cycle/finalCycle flags (the snapshot has no session row). */
export function roomContextPromptForSnapshot(
  context: RoomPlanContext,
  delegateId: string,
  roomId: string,
  session: { cycle: number; finalCycle: boolean } | null,
): string {
  const room = context.rooms.get(roomId);
  const memberships = context.memberships.get(roomId) ?? [];
  const membership = memberships.find((item) => item.delegateId === delegateId);
  const presence = context.presence.get(delegateId);
  const runtime = context.runtime.get(runtimeKey(roomId, delegateId));
  const messages = context.messages.get(roomId) ?? [];
  const memberIds = memberships.filter((item) => item.status === 'active').map((item) => item.delegateId);
  const primaryDocumentId = room?.primaryDocumentId ?? null;
  let currentDocumentRevision: number | null = null;
  if (primaryDocumentId !== null) {
    const revision = context.documentRevisions.get(primaryDocumentId);
    if (revision !== undefined) currentDocumentRevision = revision;
  }
  const discoverableRooms = [...context.rooms.values()]
    .filter((candidate) => candidate.status === 'active' && candidate.id !== roomId && candidate.access !== 'invite_only')
    .filter((candidate) => !memberships.some((item) => item.delegateId === delegateId))
    .map((candidate) => ({ id: candidate.id, title: candidate.title, access: candidate.access }));
  return roomContextPrompt({
    delegateId,
    roomId,
    roomTitle: room ? room.title : '',
    roomKind: (room ? room.kind : 'negotiation') as DeliberationRoomKind,
    cycle: session?.cycle ?? 0,
    finalCycle: session?.finalCycle ?? false,
    turnsUsed: runtime ? runtime.turnsUsed : 0,
    consecutiveTurns: runtime ? runtime.consecutiveTurns : 0,
    latestRoomSeq: room ? room.latestRoomSeq : 0,
    latestMessageId: messages.at(-1) ? messages.at(-1)!.id : null,
    activeMember: membership !== undefined && membership.status === 'active',
    presenceRoomId: presence && presence.activeRoomId !== null ? presence.activeRoomId : null,
    membershipStatus: membership ? membership.status : 'none',
    totalTurnLimit: room ? room.totalTurnLimit : 0,
    primaryDocumentId,
    currentDocumentRevision,
    memberIds,
    discoverableRooms,
  });
}

