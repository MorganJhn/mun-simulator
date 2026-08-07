/** Participation view model (ui-revamp §18.3-§18.5). Pure mapping + form
 * selection — unit tested (§25.1). The corrected backend binds the data
 * (see api/participation-queries.ts); these types and labels are the
 * frontend contract. */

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

export type ParticipationItemVm = {
  id: string;
  delegateId: string;
  actionKind: string;
  controllerType: Exclude<ControllerType, 'agent'> | undefined;
  status: ParticipationItemStatus;
  revision: number;
  openedStep: number;
  /** The committed opening step id (resolved to `openedStep` when the step
   * is loaded; shown as-is when the step list lags the window). */
  openedStepId?: string | undefined;
  deadlineAt?: string | undefined;
  required: boolean;
  suggestion?: { summary: string; payload: unknown } | undefined;
  form: HumanFormVm;
};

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
