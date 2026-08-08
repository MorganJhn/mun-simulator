import { DOCUMENT_OPERATION_VALUES, MOTION_TYPE_VALUES, ROOM_TURN_TERMINAL_VALUES, VOTE_CHOICE_VALUES } from '../../../../packages/contracts/src/enums.js';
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
  fields: ParticipationFormField[];
};

/** §audit CTRL-03 (§13): one input field of a domain participation form.
 * `key` is the snake_case tool-argument key the payload builder consumes —
 * the SAME normalized contract the agent tool loop produces, so reducers
 * never see transport-specific request bodies. `dependsOn` hides a field
 * unless the referenced select equals the given value. */
export type ParticipationFormField = {
  key: string;
  label: string;
  kind: 'select' | 'text' | 'textarea' | 'number';
  options?: Array<{ value: string; label: string }>;
  defaultValue?: unknown;
  placeholder?: string;
  optional?: boolean;
  dependsOn?: { key: string; equals: string };
};

// §audit WEB-05: option VALUES come from the canonical contract enums (the
// same arrays the agent tool schemas derive their Literals from) — labels
// are the only UI-local part. The forms, tool schemas and payload
// validation cannot drift apart.
const withLabels = <T extends string>(values: readonly T[], labels: Record<T, string>): Array<{ value: T; label: string }> =>
  values.map((value) => ({ value, label: labels[value] }));

export const MOTION_TYPE_OPTIONS = withLabels(MOTION_TYPE_VALUES, {
  moderated_caucus: 'Moderated caucus',
  unmoderated_caucus: 'Unmoderated caucus',
  consultation_of_whole: 'Consultation of the whole',
  present_draft_resolution: 'Present draft resolution',
});

export const VOTE_CHOICE_OPTIONS = withLabels(VOTE_CHOICE_VALUES, {
  yes: 'Yes',
  no: 'No',
  abstain: 'Abstain',
});

export const DOCUMENT_OPERATION_OPTIONS = withLabels(DOCUMENT_OPERATION_VALUES, {
  set_title: 'Set title',
  add_clause: 'Add clause',
  edit_clause: 'Edit clause',
  delete_clause: 'Delete clause',
  move_clause: 'Move clause',
  add_subclause: 'Add subclause',
  edit_subclause: 'Edit subclause',
  delete_subclause: 'Delete subclause',
  comment: 'Comment',
});

/** §audit CTRL-03 (§13): the domain form for a participation window kind.
 * Every field maps 1:1 to a snake_case tool-argument key of the terminal
 * tool the human submission resolves to (raise_motion, cast_vote,
 * request_floor, give_speech, submit_room_turn, ask/answer_draft_
 * resolution_question, document batch). The substream room turn reuses the
 * submit_room_turn schema's message shape — the same format the specialized
 * room composer submits. */
export function buildFormForWindow(windowKind: ParticipationWindowView['kind'], opportunityId: string): HumanFormVm {
  switch (windowKind) {
    case 'motion_intent':
      return {
        kind: 'motion',
        fields: [
          { key: 'motion_type', label: 'Motion type', kind: 'select', options: [...MOTION_TYPE_OPTIONS], defaultValue: 'moderated_caucus' },
          { key: 'topic', label: 'Topic', kind: 'text', placeholder: 'Short topic for the caucus', dependsOn: { key: 'motion_type', equals: 'moderated_caucus' } },
          { key: 'purpose', label: 'Purpose', kind: 'text', placeholder: 'Purpose of the caucus', dependsOn: { key: 'motion_type', equals: 'unmoderated_caucus' } },
          { key: 'total_duration_seconds', label: 'Total duration (s)', kind: 'number', defaultValue: 300, dependsOn: { key: 'motion_type', equals: 'unmoderated_caucus' } },
          { key: 'total_duration_seconds', label: 'Total duration (s)', kind: 'number', defaultValue: 300, dependsOn: { key: 'motion_type', equals: 'moderated_caucus' } },
          { key: 'speaker_time_seconds', label: 'Speaker time (s)', kind: 'number', defaultValue: 60, dependsOn: { key: 'motion_type', equals: 'moderated_caucus' } },
          { key: 'turn_duration_seconds', label: 'Turn duration (s)', kind: 'number', defaultValue: 60, dependsOn: { key: 'motion_type', equals: 'consultation_of_whole' } },
          { key: 'draft_resolution_id', label: 'Draft resolution id', kind: 'text', dependsOn: { key: 'motion_type', equals: 'present_draft_resolution' } },
          { key: 'opportunity_id', label: 'Opportunity', kind: 'text', defaultValue: opportunityId },
        ],
      };
    case 'procedural_vote':
      return {
        kind: 'vote',
        fields: [
          { key: 'choice', label: 'Vote', kind: 'select', options: [...VOTE_CHOICE_OPTIONS], defaultValue: 'yes' },
          { key: 'ballot_id', label: 'Ballot', kind: 'text', defaultValue: 'ballot_current' },
          { key: 'opportunity_id', label: 'Opportunity', kind: 'text', defaultValue: opportunityId },
        ],
      };
    case 'floor_request':
      return { kind: 'floor_request', fields: [{ key: 'opportunity_id', label: 'Opportunity', kind: 'text', defaultValue: opportunityId }] };
    case 'recognized_speech':
      return {
        kind: 'speech',
        fields: [
          { key: 'text', label: 'Speech text', kind: 'textarea', placeholder: 'The remarks you deliver to the committee' },
          { key: 'opportunity_id', label: 'Opportunity', kind: 'text', defaultValue: opportunityId },
        ],
      };
    case 'substream_room_turn':
      return {
        kind: 'room_turn',
        fields: [
          { key: 'room_id', label: 'Room', kind: 'text', placeholder: 'Deliberation room id' },
          { key: 'message_text', label: 'Message', kind: 'textarea', placeholder: 'Your message to the room' },
          { key: 'based_on_room_seq', label: 'Based on room seq (optional)', kind: 'number', optional: true },
          { key: 'terminal_action', label: 'How the turn ends', kind: 'select', options: withLabels(
            ROOM_TURN_TERMINAL_VALUES.filter((value) => value === 'post_room_message' || value === 'yield_room_turn' || value === 'leave_room'),
            { post_room_message: 'Post message and hold', yield_room_turn: 'Yield the turn', leave_room: 'Leave the room' },
          ), defaultValue: 'post_room_message' },
          { key: 'opportunity_id', label: 'Opportunity', kind: 'text', defaultValue: opportunityId },
        ],
      };
    case 'presentation_question':
      return {
        kind: 'question',
        fields: [
          { key: 'draft_resolution_id', label: 'Draft resolution id', kind: 'text' },
          { key: 'clause_id', label: 'Clause id (optional)', kind: 'text', optional: true },
          { key: 'text', label: 'Question', kind: 'textarea' },
          { key: 'opportunity_id', label: 'Opportunity', kind: 'text', defaultValue: opportunityId },
        ],
      };
    case 'presentation_answer':
      return {
        kind: 'answer',
        fields: [
          { key: 'draft_resolution_id', label: 'Draft resolution id', kind: 'text' },
          { key: 'question_id', label: 'Question id', kind: 'text' },
          { key: 'text', label: 'Answer', kind: 'textarea' },
          { key: 'cited_clause_ids', label: 'Cited clause ids (comma-separated)', kind: 'text', optional: true },
          { key: 'opportunity_id', label: 'Opportunity', kind: 'text', defaultValue: opportunityId },
        ],
      };
    case 'document_action':
      return {
        kind: 'document_operation',
        fields: [
          { key: 'document_id', label: 'Document id', kind: 'text' },
          { key: 'operation', label: 'Operation', kind: 'select', options: [...DOCUMENT_OPERATION_OPTIONS], defaultValue: 'add_clause' },
          { key: 'clause_id', label: 'Clause id (target)', kind: 'text', optional: true },
          { key: 'text', label: 'Operation payload', kind: 'textarea' },
          { key: 'rationale', label: 'Rationale', kind: 'text' },
          { key: 'opportunity_id', label: 'Opportunity', kind: 'text', defaultValue: opportunityId },
        ],
      };
    default:
      return { kind: 'document_operation', fields: [{ key: 'opportunity_id', label: 'Opportunity', kind: 'text', defaultValue: opportunityId }] };
  }
}

/** §audit CTRL-03 (§13): assemble the terminal tool arguments from form
 * field values. Optional fields left blank are omitted; the opportunity id
 * is the window id (the durable opportunity). */
export function submissionPayloadFor(windowKind: ParticipationWindowView['kind'], values: Record<string, unknown>): Record<string, unknown> {
  const text = (key: string): string | undefined => {
    const value = values[key];
    if (value === undefined || value === null) return undefined;
    const stringValue = String(value).trim();
    return stringValue === '' ? undefined : stringValue;
  };
  const number = (key: string): number | undefined => {
    const value = values[key];
    if (value === undefined || value === null) return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const withId = (payload: Record<string, unknown>) => ({ opportunity_id: text('opportunity_id') ?? '', ...payload });
  switch (windowKind) {
    case 'motion_intent': {
      const motionType = text('motion_type') ?? 'moderated_caucus';
      if (motionType === 'moderated_caucus') return withId({ motion_type: motionType, topic: text('topic') ?? '', total_duration_seconds: number('total_duration_seconds') ?? 300, speaker_time_seconds: number('speaker_time_seconds') ?? 60 });
      if (motionType === 'unmoderated_caucus') return withId({ motion_type: motionType, purpose: text('purpose') ?? '', total_duration_seconds: number('total_duration_seconds') ?? 300 });
      if (motionType === 'consultation_of_whole') return withId({ motion_type: motionType, topic: text('topic') ?? '', total_duration_seconds: number('total_duration_seconds') ?? 300, turn_duration_seconds: number('turn_duration_seconds') ?? 60 });
      return withId({ motion_type: motionType, draft_resolution_id: text('draft_resolution_id') ?? '' });
    }
    case 'procedural_vote':
      return withId({ ballot_id: text('ballot_id') ?? 'ballot_current', choice: text('choice') ?? 'abstain' });
    case 'floor_request':
      return withId({});
    case 'recognized_speech':
      return withId({ text: text('text') ?? '' });
    case 'substream_room_turn': {
      const message: Record<string, unknown> = { text: text('message_text') ?? '' };
      const basedOn = number('based_on_room_seq');
      if (basedOn !== undefined) message.based_on_room_seq = basedOn;
      return withId({ room_id: text('room_id') ?? '', message, room_actions: [], terminal_action: text('terminal_action') ?? 'post_room_message' });
    }
    case 'presentation_question': {
      const clauseId = text('clause_id');
      return withId({ draft_resolution_id: text('draft_resolution_id') ?? '', ...(clauseId !== undefined ? { clause_id: clauseId } : {}), text: text('text') ?? '' });
    }
    case 'presentation_answer': {
      const cited = text('cited_clause_ids')?.split(',').map((item) => item.trim()).filter(Boolean) ?? [];
      return withId({ draft_resolution_id: text('draft_resolution_id') ?? '', question_id: text('question_id') ?? '', text: text('text') ?? '', cited_clause_ids: cited });
    }
    case 'document_action': {
      const operation = text('operation') ?? 'add_clause';
      const clauseId = text('clause_id');
      const op: Record<string, unknown> = { type: operation };
      if (operation.startsWith('edit_') || operation.startsWith('delete_') || operation === 'comment') op.clause_id = clauseId ?? '';
      op.text = text('text') ?? '';
      return withId({ document_id: text('document_id') ?? '', expected_document_revision: 0, operations: [op], rationale: text('rationale') ?? '' });
    }
    default:
      return withId({});
  }
}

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
  /** §remediation S2: the step sequence the window opened in — resolved
   * server-side so the participation inbox needs no run-wide steps fetch. */
  openedStepSeq: number | null;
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
  windows: ParticipationWindowView[] | undefined;
  controllers: ControllerAssignmentView[] | undefined;
  delegates: Array<{ id: string; country: string }>;
};

/** Pure participation projection (corrective revision §5.1): one item per
 * REQUIRED delegate that has an ACTIVE human/assisted controller assignment.
 * Agent-controlled delegates never appear as human participation rows, and a
 * window that merely names the whole roster in its settlement contract does
 * not create a row per roster member. Responded state comes from the
 * window's received set, per delegate. */
export function buildParticipationItems({ windows, controllers, delegates }: ParticipationProjectionInput): ParticipationItemVm[] {
  const items: ParticipationItemVm[] = [];
  for (const window of windows ?? []) {
    const received = new Set(window.receivedDelegateIds);
    const openedStep = window.openedStepSeq ?? 0;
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
        form: buildFormForWindow(window.kind, window.id),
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
