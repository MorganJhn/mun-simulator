/** Participation view model (ui-revamp §18.3-§18.5; corrective revision §5).
 * Pure projection + form selection — unit tested. The frontend never derives
 * "human actionability" from the backend responder set alone: a window's
 * `requiredDelegateIds` is the settlement contract, while human/assisted
 * controller assignments decide who the operator console must surface. */

export type ControllerType = 'agent' | 'human' | 'assisted';

export type ParticipationItemStatus =
  | 'open'
  | 'ready_to_settle'
  | 'settling'
  | 'settled'
  | 'cancelled'
  | 'expired';

export type HumanFormKind =
  | 'motion'
  | 'vote'
  | 'speech'
  | 'floor_request'
  | 'room_turn'
  | 'question'
  | 'answer'
  | 'document_operation';

export type HumanFormVm = {
  kind: HumanFormKind;
  /** Domain-specific fields; exact shape per form kind. */
  fields: Array<{ key: string; label: string; value: unknown }>;
};

/** Durable participation window (remediation §8): the backend exposes windows
 * over `/opportunities` with authoritative per-window revision, required +
 * received delegates, and lifecycle status. */
export type ParticipationWindowView = {
  id: string;
  runId: string;
  kind: 'motion_intent' | 'procedural_vote' | 'floor_request' | 'recognized_speech' | 'substream_room_turn' | 'document_action' | 'presentation_question' | 'presentation_answer';
  phase: string;
  sessionId: string | null;
  settlementPolicy: 'all_required' | 'deadline' | 'chair_closes';
  status: ParticipationItemStatus;
  revision: number;
  requiredDelegateIds: string[];
  receivedDelegateIds: string[];
  openedStepId: string;
  closedStepId: string | null;
  createdAt: string;
  updatedAt: string;
};

/** Controller assignment (remediation §7): who actually drives a delegate.
 * Only `active` assignments with controllerType human/assisted are
 * actionable by the human participation UI. */
export type ControllerAssignmentView = {
  id: string;
  runId: string;
  delegateId: string;
  controllerType: ControllerType;
  principalId: string | null;
  agentProfileId: string | null;
  activeFromStepSeq: number;
  activeThroughStepSeq: number | null;
  status: 'scheduled' | 'active' | 'ended';
};

/** One human/assisted participation row. Identity is unambiguous:
 * `${windowId}:${delegateId}` — a window may require several delegates, so
 * the window id alone is never a unique item id. */
export type ParticipationItemVm = {
  id: string;
  windowId: string;
  delegateId: string;
  delegateCountry: string;
  actionKind: string;
  controllerType: 'human' | 'assisted';
  /** Window lifecycle status (authoritative, from the backend window). */
  windowStatus: ParticipationItemStatus;
  /** Whether THIS delegate already submitted a validated/consumed response. */
  responded: boolean;
  revision: number;
  openedStep: number;
  /** The committed opening step id (resolved to `openedStep` when the step
   * is loaded; shown as-is when the step list lags the window). */
  openedStepId?: string | undefined;
  settlementPolicy: 'all_required' | 'deadline' | 'chair_closes';
  suggestion?: { summary: string; payload: unknown } | undefined;
  form: HumanFormVm;
};

export type ParticipationProjectionInput = {
  windows: ParticipationWindowView[];
  controllers: ControllerAssignmentView[] | undefined;
  steps: Array<{ id: string; stepSeq: number }>;
  delegates: Array<{ id: string; country: string }>;
};

/** Pure participation projection (corrective revision §5.1): one item per
 * REQUIRED delegate that has an ACTIVE human/assisted controller assignment.
 * Agent-controlled delegates never appear as human participation rows, and a
 * window that merely names the whole roster in its settlement contract does
 * not create a row per roster member. Responded state comes from the
 * window's received set, per delegate. */
export function buildParticipationItems({ windows, controllers, steps, delegates }: ParticipationProjectionInput): ParticipationItemVm[] {
  const items: ParticipationItemVm[] = [];
  for (const window of windows) {
    const received = new Set(window.receivedDelegateIds);
    const openedStep = steps.find((step) => step.id === window.openedStepId)?.stepSeq;
    for (const delegateId of window.requiredDelegateIds) {
      const assignment = controllers?.find((item) => item.delegateId === delegateId && item.status === 'active');
      if (assignment?.controllerType !== 'human' && assignment?.controllerType !== 'assisted') continue;
      const delegate = delegates.find((item) => item.id === delegateId);
      items.push({
        id: `${window.id}:${delegateId}`,
        windowId: window.id,
        delegateId,
        delegateCountry: delegate?.country ?? '—',
        actionKind: window.kind,
        controllerType: assignment.controllerType,
        windowStatus: window.status,
        responded: received.has(delegateId),
        revision: window.revision,
        openedStep: openedStep ?? 0,
        openedStepId: window.openedStepId,
        settlementPolicy: window.settlementPolicy,
        form: { kind: formKindForAction(window.kind), fields: [] },
      });
    }
  }
  return items;
}

/** ONE authoritative outstanding predicate (corrective revision §5.4): a
 * human/assisted response is outstanding only while the window is open and
 * this delegate has not yet responded. Settlement policy describes window
 * settlement, not human actionability. */
export function isParticipationOutstanding(item: ParticipationItemVm): boolean {
  return item.windowStatus === 'open' && !item.responded;
}

export const PARTICIPATION_STATUS_LABEL: Record<ParticipationItemStatus, string> = {
  open: 'Open',
  ready_to_settle: 'Ready to settle',
  settling: 'Settling',
  settled: 'Settled',
  cancelled: 'Cancelled',
  expired: 'Expired',
};

export const CONTROLLER_TYPE_LABEL: Record<ControllerType, string> = {
  agent: 'Agent controlled',
  human: 'Human controlled',
  assisted: 'Assisted',
};

export function participationStatusLabel(status: ParticipationItemStatus): string {
  return PARTICIPATION_STATUS_LABEL[status];
}

export function controllerTypeLabel(controllerType: ControllerType | string | undefined): string {
  if (controllerType === 'agent') return CONTROLLER_TYPE_LABEL.agent;
  if (controllerType === 'human') return CONTROLLER_TYPE_LABEL.human;
  if (controllerType === 'assisted') return CONTROLLER_TYPE_LABEL.assisted;
  return 'Agent controlled';
}

/** Action kind → form kind (ui-revamp §18.3): every human action has a
 * domain form, never a generic JSON editor. */
export function formKindForAction(actionKind: string): HumanFormKind {
  switch (actionKind) {
    case 'motion_intent':
      return 'motion';
    case 'procedural_vote':
      return 'vote';
    case 'recognized_speech':
      return 'speech';
    case 'floor_request':
      return 'floor_request';
    case 'substream_room_turn':
      return 'room_turn';
    case 'presentation_question':
      return 'question';
    case 'presentation_answer':
      return 'answer';
    case 'document_action':
      return 'document_operation';
    default:
      return 'document_operation';
  }
}

export const FORM_LABEL: Record<HumanFormKind, string> = {
  motion: 'Motion',
  vote: 'Vote',
  speech: 'Speech',
  floor_request: 'Floor request',
  room_turn: 'Room turn',
  question: 'Question',
  answer: 'Answer',
  document_operation: 'Document operation',
};
