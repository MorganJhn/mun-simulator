/**
 * Unit tests for the Phase-6 presentation view model (ui-revamp §17):
 * the question-queue derivation (§17.2), the linked question-exchange merge
 * (§17.3), and the closing summary (§17.4). The adapter is a thin query
 * wrapper, so only the pure view model is tested here.
 */
import { describe, expect, it } from 'vitest';
import {
  clauseLabel,
  deriveQuestionQueue,
  groupQuestionExchanges,
  presentationClosingSummary,
  presentationSponsorsIndex,
  questionOrdinal,
  type PresentationQuestionRow,
} from '../../apps/web/src/view-models/presentation.js';
import type { Delegate, TraceEvent } from '../../apps/web/src/types.js';

const DELEGATES: Delegate[] = [
  { id: 'del_1', country: 'India', rosterPosition: 1, speakingCount: 0 },
  { id: 'del_2', country: 'France', rosterPosition: 2, speakingCount: 0 },
  { id: 'del_3', country: 'China', rosterPosition: 3, speakingCount: 0 },
];

function row(overrides: Partial<PresentationQuestionRow> & { id: string; status: PresentationQuestionRow['status'] }): PresentationQuestionRow {
  return {
    runId: 'run_x',
    sessionId: 'ses_presentation',
    documentId: 'doc_dr1',
    requesterDelegateId: 'del_1',
    questionText: 'How will the verification mechanism be funded?',
    questionHash: 'h',
    clauseId: 'cl_doc_4',
    selectedStepId: null,
    answeredStepId: null,
    answerDelegateId: null,
    answerText: null,
    answerHash: null,
    createdStepId: 'step_000024',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function evt(seq: number, type: string, payload: Record<string, unknown> = {}, overrides: Partial<TraceEvent> = {}): TraceEvent {
  return {
    id: `evt_${seq}`,
    stepId: 'run_x_step_000024',
    type,
    content: '',
    visibility: 'public',
    actorId: null,
    payload,
    eventSeq: seq,
    publicSeq: seq,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('deriveQuestionQueue (§17.2)', () => {
  it('counts submitted and eligible, and picks the selected row with requester country and clause', () => {
    const rows = [
      row({ id: 'q1', status: 'submitted', createdAt: '2026-01-01T00:00:01.000Z' }),
      row({ id: 'q2', status: 'selected', requesterDelegateId: 'del_2', questionText: 'What is the inspection budget?', createdAt: '2026-01-01T00:00:02.000Z' }),
      row({ id: 'q3', status: 'answered', requesterDelegateId: 'del_3', clauseId: 'cl_doc_7', createdAt: '2026-01-01T00:00:03.000Z' }),
    ];
    const queue = deriveQuestionQueue(rows, DELEGATES);
    expect(queue.submitted).toBe(3);
    expect(queue.eligible).toBe(3);
    expect(queue.selected).toEqual({
      questionId: 'q2',
      requesterDelegateId: 'del_2',
      requesterCountry: 'France',
      clauseId: 'cl_doc_4',
      questionText: 'What is the inspection budget?',
    });
  });

  it('falls back to the most recently answered row when nothing is selected', () => {
    const rows = [
      row({ id: 'q1', status: 'answered', requesterDelegateId: 'del_1', createdAt: '2026-01-01T00:00:01.000Z' }),
      row({ id: 'q2', status: 'answered', requesterDelegateId: 'del_3', clauseId: null, createdAt: '2026-01-01T00:00:02.000Z' }),
    ];
    const queue = deriveQuestionQueue(rows, DELEGATES);
    expect(queue.selected?.questionId).toBe('q2');
    expect(queue.selected?.requesterCountry).toBe('China');
    expect(queue.selected?.clauseId).toBeNull();
  });

  it('subtracts rejected rows from eligible and never goes negative', () => {
    const rejected = [
      row({ id: 'q1', status: 'not_selected', createdAt: '2026-01-01T00:00:01.000Z' }),
      row({ id: 'q2', status: 'withdrawn', createdAt: '2026-01-01T00:00:02.000Z' }),
    ];
    const queue = deriveQuestionQueue(rejected, DELEGATES);
    expect(queue.submitted).toBe(2);
    expect(queue.eligible).toBe(0);
    expect(queue.selected).toBeNull();
  });

  it('returns zero counts and no selection for an empty session', () => {
    const queue = deriveQuestionQueue([], DELEGATES);
    expect(queue.submitted).toBe(0);
    expect(queue.eligible).toBe(0);
    expect(queue.selected).toBeNull();
  });
});

describe('groupQuestionExchanges (§17.3)', () => {
  it('merges selection + answer of the same question into one linked group', () => {
    const events = [
      evt(1, 'document.question_selected', { questionId: 'q_1_ses_002', documentId: 'doc_dr1', clauseId: 'cl_doc_4' }, { actorId: 'del_1', content: 'How will the mechanism be funded?' }),
      evt(2, 'document.question_answered', { questionId: 'q_1_ses_002', documentId: 'doc_dr1', citedClauseIds: ['cl_doc_4'] }, { actorId: 'del_2', content: 'A jointly administered inspection fund.' }),
    ];
    const groups = groupQuestionExchanges(events);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      kind: 'linked',
      questionId: 'q_1_ses_002',
      outcome: 'answered',
    });
    const linked = groups[0];
    if (linked?.kind !== 'linked') throw new Error('expected linked group');
    expect(linked.selection.eventSeq).toBe(1);
    expect(linked.resolution.eventSeq).toBe(2);
  });

  it('merges selection + unanswered into one linked group', () => {
    const events = [
      evt(1, 'document.question_selected', { questionId: 'q_1_ses_001', documentId: 'doc_dr1', clauseId: null }, { actorId: 'del_1' }),
      evt(2, 'document.question_unanswered', { questionId: 'q_1_ses_001' }, { content: 'The sponsors do not answer the question.' }),
    ];
    const groups = groupQuestionExchanges(events);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ kind: 'linked', outcome: 'unanswered' });
  });

  it('keeps lone events as single rows', () => {
    const events = [
      evt(1, 'document.question_selected', { questionId: 'q_1_ses_001' }),
      evt(2, 'document.no_questions', {}),
    ];
    const groups = groupQuestionExchanges(events);
    expect(groups).toHaveLength(2);
    expect(groups.every((group) => group.kind === 'single')).toBe(true);
  });

  it('keeps a selection with no resolution single while binding a later pair', () => {
    const events = [
      evt(1, 'document.question_selected', { questionId: 'q_1_ses_001' }),
      evt(2, 'document.question_selected', { questionId: 'q_1_ses_002' }),
      evt(3, 'document.question_answered', { questionId: 'q_1_ses_002' }),
    ];
    const groups = groupQuestionExchanges(events);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ kind: 'single' });
    expect(groups[1]).toMatchObject({ kind: 'linked', questionId: 'q_1_ses_002' });
  });
});

describe('presentationClosingSummary (§17.4)', () => {
  it('counts answered vs unanswered from committed events inside the session window', () => {
    const events = [
      evt(1, 'session.draft_resolution_presentation_opened', { documentId: 'doc_dr1', revision: 2, sponsors: ['del_2', 'del_3'] }),
      evt(2, 'document.question_selected', { questionId: 'q_a', documentId: 'doc_dr1' }),
      evt(3, 'document.question_answered', { questionId: 'q_a', documentId: 'doc_dr1' }),
      evt(4, 'document.question_selected', { questionId: 'q_b', documentId: 'doc_dr1' }),
      evt(5, 'document.question_unanswered', { questionId: 'q_b' }),
      evt(6, 'session.draft_resolution_presentation_closed', { documentId: 'doc_dr1' }, { content: 'The draft-resolution presentation closed; the document remains approved and frozen.' }),
      evt(7, 'session.closed', {}, { visibility: 'system', content: 'The presentation closed; the committee returns to the motion window.' }),
    ];
    const closing = presentationClosingSummary(events, events[5]!);
    expect(closing).not.toBeNull();
    expect(closing?.answered).toBe(1);
    expect(closing?.unanswered).toBe(1);
    expect(closing?.closeReason).toContain('approved and frozen');
    expect(closing?.returnNote).toContain('returns to the motion window');
  });

  it('ignores question events from a previous presentation window', () => {
    const events = [
      evt(1, 'session.draft_resolution_presentation_opened', { documentId: 'doc_dr1' }),
      evt(2, 'document.question_selected', { questionId: 'q_old' }),
      evt(3, 'document.question_answered', { questionId: 'q_old' }),
      evt(4, 'session.draft_resolution_presentation_closed', { documentId: 'doc_dr1' }),
      evt(5, 'session.draft_resolution_presentation_opened', { documentId: 'doc_dr1' }),
      evt(6, 'document.question_selected', { questionId: 'q_new' }),
      evt(7, 'document.question_unanswered', { questionId: 'q_new' }),
      evt(8, 'session.draft_resolution_presentation_closed', { documentId: 'doc_dr1' }),
    ];
    const closing = presentationClosingSummary(events, events[7]!);
    expect(closing?.answered).toBe(0);
    expect(closing?.unanswered).toBe(1);
  });

  it('omits the return note when the run completed instead of returning to the motion window', () => {
    const events = [
      evt(1, 'session.draft_resolution_presentation_opened', { documentId: 'doc_dr1' }),
      evt(2, 'document.question_selected', { questionId: 'q_a' }),
      evt(3, 'document.question_answered', { questionId: 'q_a' }),
      evt(4, 'session.draft_resolution_presentation_closed', { documentId: 'doc_dr1' }),
      evt(5, 'run.completed', {}, { visibility: 'system' }),
    ];
    const closing = presentationClosingSummary(events, events[3]!);
    expect(closing?.answered).toBe(1);
    expect(closing?.unanswered).toBe(0);
    expect(closing?.returnNote).toBeNull();
  });

  it('returns null for a non-close event', () => {
    expect(presentationClosingSummary([evt(1, 'document.question_selected', {})], evt(2, 'document.question_selected', {}))).toBeNull();
  });
});

describe('presentationSponsorsIndex (§17.1)', () => {
  it('maps the committed opened payload sponsors per document', () => {
    const events = [
      evt(1, 'session.draft_resolution_presentation_opened', { documentId: 'doc_dr1', revision: 2, sponsors: ['del_2', 'del_3'] }),
      evt(2, 'document.presentation_committed', { documentId: 'doc_dr1', revision: 2 }, { actorId: 'del_2' }),
    ];
    const index = presentationSponsorsIndex(events);
    expect(index.get('doc_dr1')).toEqual(['del_2', 'del_3']);
    expect(index.size).toBe(1);
  });

  it('lets the latest opened event for a document win', () => {
    const events = [
      evt(1, 'session.draft_resolution_presentation_opened', { documentId: 'doc_dr1', sponsors: ['del_2'] }),
      evt(2, 'session.draft_resolution_presentation_opened', { documentId: 'doc_dr1', sponsors: ['del_2', 'del_3'] }),
    ];
    expect(presentationSponsorsIndex(events).get('doc_dr1')).toEqual(['del_2', 'del_3']);
  });
});

describe('presentation label helpers', () => {
  it('extracts the session question ordinal from the engine question id', () => {
    expect(questionOrdinal('q_run_ses_002_r01_s00000012')).toBe(2);
    expect(questionOrdinal('q_run_ses_011_r03_s00000024')).toBe(11);
    expect(questionOrdinal('q_without_segment')).toBeUndefined();
  });

  it('formats the clause reference from the trailing clause ordinal', () => {
    expect(clauseLabel('cl_doc_dr1_4')).toBe('Clause 4');
    expect(clauseLabel(null)).toBeNull();
    expect(clauseLabel(undefined)).toBeNull();
    expect(clauseLabel('')).toBeNull();
  });
});
