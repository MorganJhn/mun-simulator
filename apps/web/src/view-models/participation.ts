import { DOCUMENT_OPERATION_VALUES, MOTION_TYPE_VALUES, ROOM_TURN_TERMINAL_VALUES, VOTE_CHOICE_VALUES } from '../../../../packages/contracts/src/enums.js';
import type { ParticipationWindowContext } from '../../../../packages/contracts/src/index.js';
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
  set_topic: 'Set topic',
  add_clause: 'Add clause',
  edit_clause: 'Edit clause',
  delete_clause: 'Delete clause',
  move_clause: 'Move clause',
  add_subclause: 'Add subclause',
  edit_subclause: 'Edit subclause',
  delete_subclause: 'Delete subclause',
  comment: 'Comment',
});

/** §audit CTRL-03 (§13)/§corrective S5: the domain form for a participation
 * window kind. Every field maps 1:1 to a snake_case tool-argument key of the
 * terminal tool the human submission resolves to. All NON-USER-AUTHORED
 * values (opportunity id, ballot id, room id, draft resolution id, question
 * id, document head, clause ids, revisions) come from the window's
 * authoritative context — never from editable free text. `dependsOn` hides
 * a field unless the referenced select equals the given value; motion
 * variants are DISCRIMINATED by their full field sets (a COTW submission
 * exposes topic + total_duration_seconds + turn_duration_seconds exactly
 * like the raise_motion schema demands). */
export function buildFormForWindow(windowKind: ParticipationWindowView['kind'], opportunityId: string, context: ParticipationWindowContext | null): HumanFormVm {
  switch (windowKind) {
    case 'motion_intent': {
      const motion = context?.kind === 'motion_intent' ? context : null;
      const drafts = (motion?.approvedDraftResolutions ?? []).map((draft) => ({ value: draft.id, label: draft.title || draft.id }));
      // §corrective post-9afd2cc §14.3: expose ONLY the motion types the
      // authoritative context allows — never the global enum.
      const allowed = new Set(motion?.allowedMotionTypes ?? MOTION_TYPE_VALUES);
      const motionOptions = MOTION_TYPE_OPTIONS.filter((option) => allowed.has(option.value));
      return {
        kind: 'motion',
        fields: [
          { key: 'motion_type', label: 'Motion type', kind: 'select', options: motionOptions, defaultValue: motionOptions[0]?.value ?? 'moderated_caucus' },
          { key: 'topic', label: 'Topic', kind: 'text', placeholder: 'Short topic for the caucus', dependsOn: { key: 'motion_type', equals: 'moderated_caucus' } },
          { key: 'purpose', label: 'Purpose', kind: 'text', placeholder: 'Purpose of the caucus', dependsOn: { key: 'motion_type', equals: 'unmoderated_caucus' } },
          { key: 'topic', label: 'Topic', kind: 'text', placeholder: 'Short topic of the consultation', dependsOn: { key: 'motion_type', equals: 'consultation_of_whole' } },
          { key: 'total_duration_seconds', label: 'Total duration (s)', kind: 'number', defaultValue: 300, dependsOn: { key: 'motion_type', equals: 'unmoderated_caucus' } },
          { key: 'total_duration_seconds', label: 'Total duration (s)', kind: 'number', defaultValue: 300, dependsOn: { key: 'motion_type', equals: 'moderated_caucus' } },
          { key: 'total_duration_seconds', label: 'Total duration (s)', kind: 'number', defaultValue: 300, dependsOn: { key: 'motion_type', equals: 'consultation_of_whole' } },
          { key: 'speaker_time_seconds', label: 'Speaker time (s)', kind: 'number', defaultValue: 60, dependsOn: { key: 'motion_type', equals: 'moderated_caucus' } },
          { key: 'turn_duration_seconds', label: 'Turn duration (s)', kind: 'number', defaultValue: 60, dependsOn: { key: 'motion_type', equals: 'consultation_of_whole' } },
          // §corrective post-9afd2cc §14.4: with authoritative context, the
          // draft field is either the approved selector or ABSENT — a
          // free-text draft id only exists for legacy context-less windows.
          ...(motion !== null
            ? (
                drafts.length > 0
                  ? [{
                      key: 'draft_resolution_id',
                      label: 'Draft resolution',
                      kind: 'select' as const,
                      options: drafts,
                      dependsOn: { key: 'motion_type', equals: 'present_draft_resolution' },
                    }]
                  : []
              )
            : [{
                key: 'draft_resolution_id',
                label: 'Draft resolution id',
                kind: 'text' as const,
                placeholder: 'Approved draft resolution id',
                dependsOn: { key: 'motion_type', equals: 'present_draft_resolution' },
              }]),
        ],
      };
    }
    case 'procedural_vote': {
      const vote = context?.kind === 'procedural_vote' ? context : null;
      const fields: ParticipationFormField[] = [{ key: 'choice', label: 'Vote', kind: 'select', options: [...VOTE_CHOICE_OPTIONS], defaultValue: 'yes' }];
      // §corrective S5: the REAL ballot id comes from the context; the
      // 'ballot_current' placeholder is gone. A legacy window without
      // context keeps an explicit ballot id field.
      if (vote === null) fields.push({ key: 'ballot_id', label: 'Ballot id', kind: 'text', placeholder: 'Ballot id' });
      return { kind: 'vote', fields };
    }
    case 'floor_request':
      return { kind: 'floor_request', fields: [] };
    case 'recognized_speech':
      return {
        kind: 'speech',
        fields: [
          { key: 'text', label: 'Speech text', kind: 'textarea', placeholder: 'The remarks you deliver to the committee' },
        ],
      };
    case 'substream_room_turn': {
      const roomTurn = context?.kind === 'substream_room_turn' ? context : null;
      const fields: ParticipationFormField[] = [];
      // §corrective S5: room identity is authoritative context — never
      // editable (a legacy window without context keeps the field).
      if (roomTurn === null) fields.push({ key: 'room_id', label: 'Room', kind: 'text', placeholder: 'Deliberation room id' });
      fields.push(
        { key: 'message_text', label: 'Message', kind: 'textarea', placeholder: 'Your message to the room' },
        { key: 'based_on_room_seq', label: 'Based on room seq (optional)', kind: 'number', optional: true },
        { key: 'terminal_action', label: 'How the turn ends', kind: 'select', options: withLabels(
          (roomTurn?.allowedTerminalActions ?? ROOM_TURN_TERMINAL_VALUES).filter((value) => value === 'post_room_message' || value === 'yield_room_turn' || value === 'leave_room'),
          { post_room_message: 'Post message and hold', yield_room_turn: 'Yield the turn', leave_room: 'Leave the room' },
        ), defaultValue: 'post_room_message' },
      );
      return { kind: 'room_turn', fields };
    }
    case 'presentation_question': {
      const question = context?.kind === 'presentation_question' ? context : null;
      const fields: ParticipationFormField[] = [];
      // §corrective post-9afd2cc §14.5: free-text draft ids exist ONLY for
      // legacy context-less windows; authoritative context uses the
      // selector or omits the field entirely (never free text).
      if (question === null) {
        fields.push(
          { key: 'draft_resolution_id', label: 'Draft resolution id', kind: 'text' },
          { key: 'clause_id', label: 'Clause id (optional)', kind: 'text', optional: true },
        );
      } else if (question.clauseOptions.length > 0) {
        fields.push({
          key: 'clause_id',
          label: 'Clause (optional)',
          kind: 'select',
          options: [
            { value: '', label: '— no specific clause —' },
            ...question.clauseOptions.map((clause) => ({
              value: clause.id,
              label: clause.label || clause.id,
            })),
          ],
          optional: true,
        });
      }
      fields.push({ key: 'text', label: 'Question', kind: 'textarea' });
      return { kind: 'question', fields };
    }
    case 'presentation_answer': {
      const answer = context?.kind === 'presentation_answer' ? context : null;
      const fields: ParticipationFormField[] = [];
      if (answer === null) {
        fields.push({ key: 'draft_resolution_id', label: 'Draft resolution id', kind: 'text' }, { key: 'question_id', label: 'Question id', kind: 'text' });
      }
      // §corrective post-9afd2cc §14.5: authoritative context with zero
      // clause options omits the cited-clauses field instead of allowing
      // arbitrary free text.
      if (answer === null) {
        fields.push({ key: 'cited_clause_ids', label: 'Cited clause ids (comma-separated)', kind: 'text', optional: true });
      } else if (answer.clauseOptions.length > 0) {
        fields.push({ key: 'cited_clause_ids', label: 'Cited clauses (comma-separated ids)', kind: 'select', options: answer.clauseOptions.map((clause) => ({ value: clause.id, label: clause.label || clause.id })), optional: true });
      }
      fields.push({ key: 'text', label: 'Answer', kind: 'textarea' });
      return { kind: 'answer', fields };
    }
    case 'document_action':
      return buildDocumentOperationForm(context);
    default:
      return { kind: 'document_operation', fields: [] };
  }
}

/** §corrective S5 (§7.6): ONE discriminated form per document operation —
 * each branch produces exactly the fields `DocumentOperationSchema` needs.
 * Document identity and the expected revision come from context (never a
 * hardcoded 0); clause/subclause targets are selects over context clauses.
 * §7.7: add_clause/add_subclause ids are generated ONCE per form instance
 * (generatedIdsFor) under the client `web_` namespace, not per render. */
function buildDocumentOperationForm(context: ParticipationWindowContext | null): HumanFormVm {
  const doc = context?.kind === 'document_action' ? context : null;
  const clauseOptions = (doc?.clauses ?? []).map((clause) => ({ value: clause.id, label: `${clause.section} ${clause.id}` }));
  const clauseSelects = clauseOptions.length > 0
    ? clauseOptions
    : [];
  const subclauseOptions = (doc?.clauses ?? []).flatMap((clause) =>
    clause.subclauses.map((subclause) => ({ value: `${clause.id}::${subclause.id}`, label: `${clause.id} → ${subclause.id}` })),
  );
  const targetOptions = [...clauseOptions, ...subclauseOptions.map((option) => ({ value: option.value.split('::')[1]!, label: option.label }))];
  const fields: ParticipationFormField[] = [
    // §corrective S5: document identity is context — never editable (a
    // legacy window without context keeps the text field).
    ...(doc === null ? [{ key: 'document_id', label: 'Document id', kind: 'text' as const }] : []),
    { key: 'operation', label: 'Operation', kind: 'select', options: [...DOCUMENT_OPERATION_OPTIONS], defaultValue: 'add_clause' },
  ];
  if (doc === null) {
    // Legacy window: the operator supplies the revision explicitly (the
    // hardcoded 0 is gone — an empty submission would fail schema).
    fields.push({ key: 'expected_document_revision', label: 'Expected document revision', kind: 'number', defaultValue: 0, optional: true });
  }
  fields.push(
    // set_title / set_topic
    { key: 'title', label: 'New title', kind: 'text', dependsOn: { key: 'operation', equals: 'set_title' } },
    { key: 'topic', label: 'New topic', kind: 'text', dependsOn: { key: 'operation', equals: 'set_topic' } },
    // add_clause
    { key: 'section', label: 'Section', kind: 'select', options: [{ value: 'preambulatory', label: 'Preambulatory' }, { value: 'operative', label: 'Operative' }], defaultValue: 'operative', dependsOn: { key: 'operation', equals: 'add_clause' } },
    { key: 'after_clause_id', label: 'After clause (optional)', kind: 'select', options: [{ value: '', label: '— end of section —' }, ...clauseSelects], optional: true, dependsOn: { key: 'operation', equals: 'add_clause' } },
    { key: 'text', label: 'Clause text', kind: 'textarea', dependsOn: { key: 'operation', equals: 'add_clause' } },
    // edit_clause / delete_clause / move_clause targets
    { key: 'clause_id', label: 'Target clause', kind: 'select', options: clauseSelects, dependsOn: { key: 'operation', equals: 'edit_clause' } },
    { key: 'clause_id', label: 'Target clause', kind: 'select', options: clauseSelects, dependsOn: { key: 'operation', equals: 'delete_clause' } },
    { key: 'clause_id', label: 'Clause to move', kind: 'select', options: clauseSelects, dependsOn: { key: 'operation', equals: 'move_clause' } },
    { key: 'after_clause_id', label: 'After clause (optional)', kind: 'select', options: [{ value: '', label: '— start —' }, ...clauseSelects], optional: true, dependsOn: { key: 'operation', equals: 'move_clause' } },
    { key: 'text', label: 'New clause text', kind: 'textarea', dependsOn: { key: 'operation', equals: 'edit_clause' } },
    // add_subclause
    { key: 'clause_id', label: 'Parent clause', kind: 'select', options: clauseSelects, dependsOn: { key: 'operation', equals: 'add_subclause' } },
    { key: 'after_subclause_id', label: 'After subclause (optional)', kind: 'select', options: [{ value: '', label: '— end of clause —' }, ...subclauseOptions], optional: true, dependsOn: { key: 'operation', equals: 'add_subclause' } },
    { key: 'text', label: 'Subclause text', kind: 'textarea', dependsOn: { key: 'operation', equals: 'add_subclause' } },
    // edit_subclause / delete_subclause
    { key: 'subclause', label: 'Target subclause', kind: 'select', options: subclauseOptions, dependsOn: { key: 'operation', equals: 'edit_subclause' } },
    { key: 'subclause', label: 'Target subclause', kind: 'select', options: subclauseOptions, dependsOn: { key: 'operation', equals: 'delete_subclause' } },
    { key: 'text', label: 'New subclause text', kind: 'textarea', dependsOn: { key: 'operation', equals: 'edit_subclause' } },
    // comment
    { key: 'target_id', label: 'Target (clause or subclause)', kind: 'select', options: targetOptions, dependsOn: { key: 'operation', equals: 'comment' } },
    { key: 'text', label: 'Comment', kind: 'textarea', dependsOn: { key: 'operation', equals: 'comment' } },
    // rationale applies to every batch
    { key: 'rationale', label: 'Rationale', kind: 'text' },
  );
  return { kind: 'document_operation', fields };
}

/** §audit CTRL-03 (§13)/§corrective S5: assemble the terminal tool
 * arguments from form field values. ALL non-user-authored values come from
 * the authoritative window context: the opportunity id is
 * `context.toolOpportunityId` (distinct from the durable window id), the
 * ballot id, room id, draft resolution id, question id, document head and
 * revisions are context values — the payload never invents internal ids. */
export function submissionPayloadFor(windowKind: ParticipationWindowView['kind'], values: Record<string, unknown>, context?: ParticipationWindowContext | null): Record<string, unknown> {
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
  const opportunityId = (context !== null && context !== undefined && 'toolOpportunityId' in context && context.toolOpportunityId !== '') ? context.toolOpportunityId : text('opportunity_id') ?? '';
  const withId = (payload: Record<string, unknown>) => ({ opportunity_id: opportunityId, ...payload });
  switch (windowKind) {
    case 'motion_intent': {
      const motionType = text('motion_type') ?? 'moderated_caucus';
      if (motionType === 'moderated_caucus') return withId({ motion_type: motionType, topic: text('topic') ?? '', total_duration_seconds: number('total_duration_seconds') ?? 300, speaker_time_seconds: number('speaker_time_seconds') ?? 60 });
      if (motionType === 'unmoderated_caucus') return withId({ motion_type: motionType, purpose: text('purpose') ?? '', total_duration_seconds: number('total_duration_seconds') ?? 300 });
      if (motionType === 'consultation_of_whole') return withId({ motion_type: motionType, topic: text('topic') ?? '', total_duration_seconds: number('total_duration_seconds') ?? 300, turn_duration_seconds: number('turn_duration_seconds') ?? 60 });
      return withId({ motion_type: motionType, draft_resolution_id: text('draft_resolution_id') ?? '' });
    }
    case 'procedural_vote': {
      // §corrective S5: the REAL ballot id from context; 'ballot_current'
      // is gone. A legacy window without context requires the field.
      const ballotId = context !== null && context !== undefined && context.kind === 'procedural_vote' && context.ballotId !== ''
        ? context.ballotId
        : text('ballot_id') ?? '';
      return withId({ ballot_id: ballotId, choice: text('choice') ?? 'abstain' });
    }
    case 'floor_request':
      return withId({});
    case 'recognized_speech': {
      // §corrective post-9afd2cc §14.2: the exact terminal tool comes from
      // the authoritative terminalContract — COTW speech carries the
      // give_cotw_speech payload shape (references array).
      const primaryTool =
        context?.kind === 'recognized_speech'
        && context.terminalContract.type === 'tool'
          ? context.terminalContract.primaryTool
          : 'give_speech';

      if (primaryTool === 'give_cotw_speech') {
        return withId({
          text: text('text') ?? '',
          references: [],
        });
      }

      return withId({ text: text('text') ?? '' });
    }
    case 'substream_room_turn': {
      const roomId = context !== null && context !== undefined && context.kind === 'substream_room_turn' && context.roomId !== ''
        ? context.roomId
        : text('room_id') ?? '';

      const terminalAction = text('terminal_action') ?? 'post_room_message';
      const messageText = text('message_text');
      const basedOn = number('based_on_room_seq');

      // §corrective post-9afd2cc §14.6: a yield/leave turn omits the empty
      // message entirely — {message:{text:''}} is never produced.
      const message = messageText === undefined
        ? undefined
        : {
            text: messageText,
            ...(basedOn === undefined ? {} : { based_on_room_seq: basedOn }),
          };

      return withId({
        room_id: roomId,
        ...(message === undefined ? {} : { message }),
        room_actions: [],
        terminal_action: terminalAction,
      });
    }
    case 'presentation_question': {
      const draftResolutionId = context !== null && context !== undefined && context.kind === 'presentation_question' && context.draftResolutionId !== ''
        ? context.draftResolutionId
        : text('draft_resolution_id') ?? '';
      const clauseId = text('clause_id');
      return withId({ draft_resolution_id: draftResolutionId, ...(clauseId !== undefined && clauseId !== '' ? { clause_id: clauseId } : {}), text: text('text') ?? '' });
    }
    case 'presentation_answer': {
      const draftResolutionId = context !== null && context !== undefined && context.kind === 'presentation_answer' && context.draftResolutionId !== ''
        ? context.draftResolutionId
        : text('draft_resolution_id') ?? '';
      const questionId = context !== null && context !== undefined && context.kind === 'presentation_answer' && context.questionId !== ''
        ? context.questionId
        : text('question_id') ?? '';
      const cited = text('cited_clause_ids')?.split(',').map((item) => item.trim()).filter(Boolean) ?? [];
      return withId({ draft_resolution_id: draftResolutionId, question_id: questionId, text: text('text') ?? '', cited_clause_ids: cited });
    }
    case 'document_action':
      return documentOperationPayload(values, context);
    default:
      return withId({});
  }
}

/** §corrective S5 (§7.6/§7.7): build a canonical DocumentOperationBatch
 * payload. The expected revision comes from the context head (a hardcoded
 * 0 would fail the schema's stale check); generated ids come from the
 * form instance state. */
function documentOperationPayload(values: Record<string, unknown>, context?: ParticipationWindowContext | null): Record<string, unknown> {
  const text = (key: string): string | undefined => {
    const value = values[key];
    if (value === undefined || value === null) return undefined;
    const stringValue = String(value).trim();
    return stringValue === '' ? undefined : stringValue;
  };
  const doc = context !== null && context !== undefined && context.kind === 'document_action' ? context : null;
  const documentId = doc?.documentId ?? text('document_id') ?? '';
  // §corrective S5: the revision is the context head — never a hardcoded 0.
  const expectedDocumentRevision = doc !== null ? doc.currentRevision : (Number(values.expected_document_revision) || 0);
  const clause = (id: string | undefined): { revision: number } | undefined => doc?.clauses.find((item) => item.id === id);
  const subclause = (combined: string | undefined): { clauseId: string; subclauseId: string; revision: number } | undefined => {
    if (combined === undefined) return undefined;
    const [clauseId, subclauseId] = combined.split('::');
    const parent = doc?.clauses.find((item) => item.id === clauseId);
    const sub = parent?.subclauses.find((item) => item.id === subclauseId);
    return parent !== undefined && sub !== undefined ? { clauseId: parent.id, subclauseId: sub.id, revision: sub.revision } : undefined;
  };
  const operation = text('operation') ?? 'add_clause';
  const ops: Record<string, unknown>[] = [];
  switch (operation) {
    case 'set_title':
      ops.push({ type: 'set_title', expected_document_revision: expectedDocumentRevision, title: text('title') ?? '' });
      break;
    // §corrective S5: set_topic maps to SetTopicOperationSchema exactly —
    // the form previously offered the option without a payload mapping, so
    // the batch failed schema validation (empty operations).
    case 'set_topic':
      ops.push({ type: 'set_topic', expected_document_revision: expectedDocumentRevision, topic: text('topic') ?? '' });
      break;
    case 'add_clause':
      ops.push({
        type: 'add_clause',
        clause_id: text('clause_id') ?? '',
        section: text('section') ?? 'operative',
        after_clause_id: text('after_clause_id') ?? null,
        text: text('text') ?? '',
      });
      break;
    case 'edit_clause':
      ops.push({ type: 'edit_clause', clause_id: text('clause_id') ?? '', expected_clause_revision: clause(text('clause_id'))?.revision ?? 0, text: text('text') ?? '' });
      break;
    case 'delete_clause':
      ops.push({ type: 'delete_clause', clause_id: text('clause_id') ?? '', expected_clause_revision: clause(text('clause_id'))?.revision ?? 0 });
      break;
    case 'move_clause':
      ops.push({ type: 'move_clause', clause_id: text('clause_id') ?? '', after_clause_id: text('after_clause_id') ?? null });
      break;
    case 'add_subclause': {
      // §corrective post-9afd2cc §14.7: the UI stores parentClauseId::
      // subclauseId; the canonical payload needs only the subclause id and
      // the anchor must belong to the selected parent — a cross-parent
      // anchor is intentionally schema-invalid so the form cannot submit.
      const parentClauseId = text('clause_id') ?? '';
      const combinedAnchor = text('after_subclause_id');

      let afterSubclauseId: string | null = null;

      if (combinedAnchor !== undefined) {
        const [anchorParentId, anchorSubclauseId] = combinedAnchor.split('::');

        if (anchorParentId !== parentClauseId || !anchorSubclauseId) {
          afterSubclauseId = '__invalid_parent_anchor__';
        } else {
          afterSubclauseId = anchorSubclauseId;
        }
      }

      ops.push({
        type: 'add_subclause',
        clause_id: parentClauseId,
        subclause_id: text('subclause_id') ?? '',
        after_subclause_id: afterSubclauseId,
        text: text('text') ?? '',
      });
      break;
    }
    case 'edit_subclause': {
      const target = subclause(text('subclause'));
      ops.push({ type: 'edit_subclause', clause_id: target?.clauseId ?? '', subclause_id: target?.subclauseId ?? '', expected_subclause_revision: target?.revision ?? 0, text: text('text') ?? '' });
      break;
    }
    case 'delete_subclause': {
      const target = subclause(text('subclause'));
      ops.push({ type: 'delete_subclause', clause_id: target?.clauseId ?? '', subclause_id: target?.subclauseId ?? '', expected_subclause_revision: target?.revision ?? 0 });
      break;
    }
    case 'comment':
      // §corrective S5 (§7.6): comments address `target_id` (clause OR
      // subclause), not the old generic `clause_id`.
      ops.push({ type: 'comment', target_id: text('target_id') ?? '', text: text('text') ?? '' });
      break;
  }
  const payload: Record<string, unknown> = {
    document_id: documentId,
    expected_document_revision: expectedDocumentRevision,
    operations: ops,
    rationale: text('rationale') ?? '',
  };
  // opportunity_id travels with the payload like every terminal tool call.
  const contextOpp = context !== null && context !== undefined && 'toolOpportunityId' in context ? context.toolOpportunityId : text('opportunity_id');
  return { opportunity_id: contextOpp ?? '', ...payload };
}

/** Durable participation window (remediation §8): the backend exposes windows
 * over `/opportunities` with authoritative per-window revision, required +
 * received delegates, and lifecycle status. §corrective S5: the window also
 * carries the terminal-tool opportunity identity and the typed execution
 * context. */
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
  /** §corrective S5: the terminal tool's opportunity_id — distinct from the
   * durable window id; null on legacy windows. */
  toolOpportunityId: string | null;
  contextVersion: number;
  /** §corrective S5: the authoritative typed execution context; null on
   * legacy windows. */
  context: ParticipationWindowContext | null;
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
  /** §corrective S5: the window's authoritative execution context (builds
   * the terminal tool call) and the terminal-tool opportunity id. */
  context: ParticipationWindowContext | null;
  toolOpportunityId: string | null;
  /** §corrective S5: the window context version the submission echoes (OCC). */
  contextVersion: number;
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
        form: buildFormForWindow(window.kind, window.id, window.context),
        context: window.context,
        toolOpportunityId: window.toolOpportunityId,
        contextVersion: window.contextVersion,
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
