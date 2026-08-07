import type { SubstreamBudget, SubstreamDetail, SubstreamSummary } from '../types.js';

/** Substream view models (ui-revamp §9.3-§9.4, §15.5). Pure — unit tested. */

export type RoomStatusLabel = {
  label: string;
  tone: 'neutral' | 'success' | 'warning' | 'danger';
};

export function roomStatusLabel(status: string): RoomStatusLabel {
  switch (status) {
    case 'active':
      return { label: 'Active', tone: 'success' };
    case 'forming':
      return { label: 'Forming', tone: 'warning' };
    case 'idle_for_cycle':
      return { label: 'Idle', tone: 'neutral' };
    case 'dormant':
      return { label: 'Dormant', tone: 'neutral' };
    case 'closing':
      return { label: 'Closing', tone: 'warning' };
    case 'closed':
      return { label: 'Closed', tone: 'neutral' };
    default:
      return { label: status.replaceAll('_', ' '), tone: 'neutral' };
  }
}

export type RoomAccessLabel = { label: string; tone: 'neutral' | 'warning' | 'private' };

export function roomAccessLabel(access: string): RoomAccessLabel {
  switch (access) {
    case 'open':
      return { label: 'Open', tone: 'neutral' };
    case 'request_to_join':
      return { label: 'Request to join', tone: 'warning' };
    case 'invite_only':
      return { label: 'Invite only', tone: 'private' };
    default:
      return { label: access.replaceAll('_', ' '), tone: 'neutral' };
  }
}

export function roomKindLabel(kind: string | undefined): string {
  switch (kind) {
    case 'negotiation':
      return 'Negotiation';
    case 'bilateral':
      return 'Bilateral';
    case 'bloc':
      return 'Bloc';
    case 'document_workspace':
      return 'Document workspace';
    case 'sponsor_consultation':
      return 'Sponsor consultation';
    default:
      return kind?.replaceAll('_', ' ') ?? 'Room';
  }
}

/** Turn-budget row (ui-revamp §15.5): compact utilization, never a card wall. */
export function turnBudgetRows(budgets: SubstreamBudget[] | undefined): Array<{ roomId: string; cycle: number; used: number; limit: number; label: string }> {
  return (budgets ?? []).map((budget) => ({
    roomId: budget.roomId,
    cycle: budget.cycle,
    used: budget.turnsConsumed,
    limit: budget.turnBudget,
    label: budget.turnBudget > 0 ? `${budget.turnsConsumed} / ${budget.turnBudget} turns used` : 'Ready',
  }));
}

/** Lobby grouping by status (active rooms first, then forming/idle/dormant). */
export function groupRoomsByStatus(rooms: SubstreamSummary[]): Array<{ status: string; label: string; rooms: SubstreamSummary[] }> {
  const order = ['active', 'forming', 'idle_for_cycle', 'dormant', 'closing', 'closed'];
  const grouped = new Map<string, SubstreamSummary[]>();
  for (const room of rooms) {
    const key = order.includes(room.status) ? room.status : 'other';
    const list = grouped.get(key);
    if (list) list.push(room);
    else grouped.set(key, [room]);
  }
  const sorted = [...grouped.entries()].sort((a, b) => {
    const ai = order.indexOf(a[0] === 'other' ? 'closed' : a[0]);
    const bi = order.indexOf(b[0] === 'other' ? 'closed' : b[0]);
    return (ai === -1 ? order.length : ai) - (bi === -1 ? order.length : bi);
  });
  return sorted.map(([status, roomsOf]) => ({
    status,
    label: status === 'other' ? 'Other' : roomStatusLabel(status).label,
    rooms: roomsOf,
  }));
}

export type RoomSummaryVm = {
  id: string;
  title: string;
  purpose: string;
  kindLabel: string;
  access: RoomAccessLabel;
  status: RoomStatusLabel;
  hostDelegateId: string | null;
  memberCount: number;
  maxMembers: number;
  primaryDocumentId: string | null;
  latestRoomSeq: number;
};

export function toRoomSummary(room: SubstreamSummary): RoomSummaryVm {
  return {
    id: room.id,
    title: room.title,
    purpose: room.purpose,
    kindLabel: roomKindLabel(room.kind),
    access: roomAccessLabel(room.access),
    status: roomStatusLabel(room.status),
    hostDelegateId: room.hostDelegateId,
    memberCount: room.memberCount,
    maxMembers: room.maxMembers,
    primaryDocumentId: room.primaryDocumentId,
    latestRoomSeq: room.latestRoomSeq,
  };
}

export type RoomDetailVm = {
  room: RoomSummaryVm;
  session: { cycle: number; stageLabel: string; remainingSeconds: number; finalCycle: boolean } | null;
  budgets: ReturnType<typeof turnBudgetRows>;
  document: SubstreamDetail['document'];
  myOpportunities: SubstreamDetail['myOpportunities'];
  members: SubstreamDetail['members'];
  messages: SubstreamDetail['messages'];
};

export function toRoomDetail(detail: SubstreamDetail): RoomDetailVm {
  return {
    room: toRoomSummary(detail.room),
    session: detail.session
      ? {
          cycle: detail.session.cycle,
          stageLabel: detail.session.stage.replaceAll('_', ' '),
          remainingSeconds: detail.session.remainingSeconds,
          finalCycle: detail.session.finalCycle,
        }
      : null,
    budgets: turnBudgetRows(detail.budgets),
    document: detail.document,
    myOpportunities: detail.myOpportunities,
    members: detail.members,
    messages: detail.messages,
  };
}
