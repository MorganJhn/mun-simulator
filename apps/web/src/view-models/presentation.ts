import type { Delegate, TraceEvent } from '../types.js';

// ---------------------------------------------------------------------------
// Phase 6 — draft-resolution presentation (ui-revamp §17)
//
// Pure derivations over committed stream events and the questions endpoint
// rows. Nothing here invents data: counts come from committed events, the
// queue summary from raw draft_resolution_questions rows, sponsors from the
// committed `session.draft_resolution_presentation_opened` payload. Unit
// tested (§25.8).
// ---------------------------------------------------------------------------

// §17.2: raw `draft_resolution_questions` rows as the questions endpoint
// returns them (snake_case columns, migration 026). The status machine is
// submitted → selected → answered | unanswered; `not_selected`/`withdrawn`
// mark questions the reducer rejected (duplicates are deduplicated before
// persistence, so those statuses are the only "rejected" markers).
export type PresentationQuestionRow = {
  id: string;
  runId: string;
  sessionId: string;
  documentId: string;
  requesterDelegateId: string;
  questionText: string;
  questionHash: string;
  clauseId: string | null;
  status: 'submitted' | 'selected' | 'answered' | 'unanswered' | 'not_selected' | 'withdrawn';
  selectedStepId: string | null;
  answeredStepId: string | null;
  answerDelegateId: string | null;
  answerText: string | null;
  answerHash: string | null;
  createdStepId: string;
  createdAt: string;
};

/** §17.2: the queue's selected question — the row the committee is working
 * on (status `selected`) or the most recently answered one. The budget is
 * deliberately absent: it is not in the rows, so the UI never invents one. */
export type QuestionQueueSelectedVm = {
  questionId: string;
  requesterDelegateId: string;
  requesterCountry: string;
  clauseId: string | null;
  questionText: string;
};

export type QuestionQueueVm = {
  /** Every question row recorded for the session. */
  submitted: number;
  /** submitted minus rejected questions (never negative). */
  eligible: number;
  selected: QuestionQueueSelectedVm | null;
};

/** Statuses the engine persists for questions that never entered the
 * eligible pool (rejected duplicates / withdrawn submissions). */
const REJECTED_QUESTION_STATUSES: Record<string, true> = { not_selected: true, withdrawn: true };

/** §17.2: summarize raw questions rows into the live queue module fields.
 * `eligible` never goes negative even if the endpoint reports more rejected
 * rows than submissions. Pure — unit tested. */
export function deriveQuestionQueue(rows: PresentationQuestionRow[], delegates: Delegate[]): QuestionQueueVm {
  const submitted = rows.length;
  const rejected = rows.reduce((total, row) => total + (REJECTED_QUESTION_STATUSES[row.status] === true ? 1 : 0), 0);
  const eligible = Math.max(0, submitted - rejected);
  const newestFirst = [...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const active =
    newestFirst.find((row) => row.status === 'selected') ?? newestFirst.find((row) => row.status === 'answered') ?? null;
  return {
    submitted,
    eligible,
    selected: active
      ? {
          questionId: active.id,
          requesterDelegateId: active.requesterDelegateId,
          requesterCountry: delegates.find((delegate) => delegate.id === active.requesterDelegateId)?.country ?? active.requesterDelegateId,
          clauseId: active.clauseId,
          questionText: active.questionText,
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// §17.1 Presentation card sponsors
// ---------------------------------------------------------------------------

/** §17.1: map document id → presenting sponsor delegate ids, taken from the
 * committed `session.draft_resolution_presentation_opened` payload.sponsors
 * (the presenter roster the engine recorded). The latest opened event for a
 * document wins (a fresh presentation supersedes an earlier one). The lead
 * sponsor is the committed `document.presentation_committed` actorId, which
 * the card already has. Pure — unit tested. */
export function presentationSponsorsIndex(events: TraceEvent[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  const sorted = [...events].sort((a, b) => a.eventSeq - b.eventSeq);
  for (const event of sorted) {
    if (event.type !== 'session.draft_resolution_presentation_opened') continue;
    const documentId = typeof event.payload?.documentId === 'string' ? event.payload.documentId : null;
    if (documentId === null) continue;
    const sponsors = Array.isArray(event.payload?.sponsors)
      ? event.payload.sponsors.filter((item): item is string => typeof item === 'string')
      : [];
    index.set(documentId, sponsors);
  }
  return index;
}

// ---------------------------------------------------------------------------
// §17.3 Linked question exchange
// ---------------------------------------------------------------------------

/** §17.3: one combined exchange object — a selected question and its
 * resolution (answer or unanswered close) for the same questionId. Single
 * events stay single rows. */
export type QuestionExchangeGroup =
  | { kind: 'single'; event: TraceEvent }
  | {
      kind: 'linked';
      questionId: string;
      selection: TraceEvent;
      resolution: TraceEvent;
      outcome: 'answered' | 'unanswered';
    };

/** The questionId a committed question event belongs to (payload.questionId). */
export function questionIdOf(event: TraceEvent): string | null {
  const raw = event.payload?.questionId;
  return typeof raw === 'string' && raw !== '' ? raw : null;
}

/** §17.3: merge selection + resolution events of the same question into ONE
 * linked group (the answer/unanswered state renders inside the same card).
 * Events keep their relative order; a resolution whose selection appears
 * later in the input still binds to its selection. Questions with no
 * resolution (e.g. an unanswered selection awaiting its close) and
 * `document.no_questions` stay single rows. Pure — unit tested. */
export function groupQuestionExchanges(events: TraceEvent[]): QuestionExchangeGroup[] {
  const buckets = new Map<string, TraceEvent[]>();
  for (const event of events) {
    const questionId = questionIdOf(event);
    if (questionId === null) continue;
    const bucket = buckets.get(questionId) ?? [];
    bucket.push(event);
    buckets.set(questionId, bucket);
  }
  const groups: QuestionExchangeGroup[] = [];
  const emitted = new Set<string>();
  for (const event of events) {
    const questionId = questionIdOf(event);
    if (questionId !== null && emitted.has(questionId)) continue;
    if (questionId === null) {
      groups.push({ kind: 'single', event });
      continue;
    }
    const bucket = buckets.get(questionId) ?? [event];
    const selection = bucket.find((item) => item.type === 'document.question_selected');
    const resolution = bucket.find(
      (item) => item.type === 'document.question_answered' || item.type === 'document.question_unanswered',
    );
    if (selection && resolution) {
      groups.push({
        kind: 'linked',
        questionId,
        selection,
        resolution,
        outcome: resolution.type === 'document.question_answered' ? 'answered' : 'unanswered',
      });
      emitted.add(questionId);
      continue;
    }
    groups.push({ kind: 'single', event });
  }
  return groups;
}

/** The session question ordinal encoded in the engine's question ids
 * (`q_<run>_ses_<NNN>_r<NN>_s<NNNNNNNN>`); undefined when the id does not
 * carry that segment. Display only — the linked card falls back to a plain
 * label when the format changes. */
export function questionOrdinal(questionId: string): number | undefined {
  const match = /_ses_(\d+)/.exec(questionId);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

/** Grounded clause reference for a question card: clause ids are
 * `cl_<document>_<n>` (+ optional sub-clause segments), so the trailing
 * number is the clause ordinal; otherwise the raw id is shown. */
export function clauseLabel(clauseId: string | null | undefined): string | null {
  if (typeof clauseId !== 'string' || clauseId === '') return null;
  const match = /_(\d+)$/.exec(clauseId);
  return match ? `Clause ${Number(match[1])}` : `Clause ${clauseId}`;
}

// ---------------------------------------------------------------------------
// §17.4 Closing result
// ---------------------------------------------------------------------------

/** §17.4: compact closing summary for a presentation session, derived only
 * from committed events inside the session window — no endpoint query for
 * historical sessions. */
export type PresentationClosingVm = {
  documentId: string | null;
  /** Questions that were selected and answered inside the window. */
  answered: number;
  /** Questions that were selected and closed unanswered inside the window. */
  unanswered: number;
  /** The committed close event text ("…the document remains approved and
   * frozen."). */
  closeReason: string;
  /** The committed system `session.closed` note that follows the close, when
   * one exists ("…the committee returns to the motion window."). Null when
   * the run completed instead (no phase return). */
  returnNote: string | null;
};

/** §17.4: closing counts for the presentation session that produced
 * `closedEvent`. The window spans the latest
 * `session.draft_resolution_presentation_opened` at or before the close (the
 * eventSeq ordering is the engine's committed sequence) through the close
 * event itself; selected→answered counts as answered, selected→unanswered as
 * unanswered. A selection with no committed resolution is never counted.
 * Returns null when the event is not a presentation close. Pure — unit
 * tested. */
export function presentationClosingSummary(events: TraceEvent[], closedEvent: TraceEvent): PresentationClosingVm | null {
  if (closedEvent.type !== 'session.draft_resolution_presentation_closed') return null;
  const sorted = [...events].sort((a, b) => a.eventSeq - b.eventSeq);
  const documentId = typeof closedEvent.payload?.documentId === 'string' ? closedEvent.payload.documentId : null;

  let openSeq: number | null = null;
  for (const event of sorted) {
    if (event.eventSeq > closedEvent.eventSeq) break;
    if (event.type !== 'session.draft_resolution_presentation_opened') continue;
    const openedDocumentId = typeof event.payload?.documentId === 'string' ? event.payload.documentId : null;
    if (documentId === null || openedDocumentId === documentId) openSeq = event.eventSeq;
  }
  const windowStart = openSeq ?? 0;

  const selectedByQuestion = new Map<string, TraceEvent>();
  const answeredInWindow = new Set<string>();
  const unansweredInWindow = new Set<string>();
  for (const event of sorted) {
    if (event.eventSeq < windowStart || event.eventSeq > closedEvent.eventSeq) continue;
    const questionId = questionIdOf(event);
    if (questionId === null) continue;
    if (event.type === 'document.question_selected' && !selectedByQuestion.has(questionId)) {
      selectedByQuestion.set(questionId, event);
    } else if (event.type === 'document.question_answered') {
      answeredInWindow.add(questionId);
    } else if (event.type === 'document.question_unanswered') {
      unansweredInWindow.add(questionId);
    }
  }
  let answered = 0;
  let unanswered = 0;
  for (const questionId of selectedByQuestion.keys()) {
    if (answeredInWindow.has(questionId)) answered += 1;
    else if (unansweredInWindow.has(questionId)) unanswered += 1;
  }

  let returnNote: string | null = null;
  for (const event of sorted) {
    if (event.eventSeq <= closedEvent.eventSeq) continue;
    if (event.type === 'session.closed' && event.visibility === 'system') {
      returnNote = event.content;
      break;
    }
  }

  return {
    documentId,
    answered,
    unanswered,
    closeReason: closedEvent.content,
    returnNote,
  };
}
