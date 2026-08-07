import { MessageSquareQuote } from 'lucide-react';
import type { Delegate, TraceEvent } from '../types.js';
import { clauseLabel, questionOrdinal } from '../view-models/presentation.js';
import { EventTime } from './workspace/ProceedingsStream.js';

/** §17.3: one linked exchange — a selected question bound to its resolution
 * (answer or unanswered close) for the same questionId, rendered as a single
 * combined card instead of two separate rows. */
export type QuestionExchangePair = {
  selection: TraceEvent;
  resolution: TraceEvent;
  outcome: 'answered' | 'unanswered';
};

export type QuestionExchangeCardProps = {
  /** The lone question event, when this is a single-row exchange. */
  event?: TraceEvent | undefined;
  /** The selection + resolution pair, when this is one linked exchange. */
  pair?: QuestionExchangePair | undefined;
  delegates: Delegate[];
  onSelect?: (() => void) | undefined;
};

/**
 * §Phase-6 (§17.1/§17.3): one question exchange on the presented draft
 * resolution. A lone event renders as a single row (selection, answer, or
 * unanswered close); a `pair` renders the selection and its resolution as
 * ONE linked object (§17.3). Delegates resolve actor countries; the
 * committed event content stays the text — provenance is never inferred.
 */
export function QuestionExchangeCard({ event, pair, delegates, onSelect }: QuestionExchangeCardProps) {
  if (pair) {
    return <LinkedQuestionExchangeCard pair={pair} delegates={delegates} onSelect={onSelect} />;
  }
  if (!event) return null;
  const payload = event.payload as { questionId?: string; clauseId?: string | null; citedClauseIds?: string[] };
  const questionId = typeof payload.questionId === 'string' ? payload.questionId : null;
  const cited = Array.isArray(payload.citedClauseIds) ? (payload.citedClauseIds as string[]).length : 0;
  const label = event.type === 'document.question_selected' ? 'QUESTION SELECTED'
    : event.type === 'document.question_answered' ? 'QUESTION ANSWERED'
    : event.type === 'document.question_unanswered' ? 'QUESTION UNANSWERED'
    : 'QUESTIONS';
  const title = event.type === 'document.question_selected' ? 'Question selected'
    : event.type === 'document.question_answered' ? 'Answer delivered'
    : event.type === 'document.question_unanswered' ? 'No answer delivered'
    : 'Question period';
  return (
    <article className="stream-public" onClick={onSelect}>
      <EventTime value={event.createdAt} />
      <span className="stream-public__icon" aria-hidden="true"><MessageSquareQuote size={13} /></span>
      <div className="stream-public__body">
        <span className="stream-public__label">{label}</span>
        <span className="stream-public__title">{title}</span>
        <span className="stream-public__text">{event.content}</span>
        <span className="stream-public__facts">
          {questionId ? <span>Question {questionId.slice(-8)}</span> : null}
          {typeof payload.clauseId === 'string' && payload.clauseId !== '' ? <span>{clauseLabel(payload.clauseId)}</span> : null}
          {cited > 0 ? <span>{cited} cited clause{cited === 1 ? '' : 's'}</span> : null}
        </span>
      </div>
    </article>
  );
}

/** §17.3: the linked card — question block and answer block in one object:
 * "Question 2 — India asks about Clause 4" / "Answer · France: <answer>".
 * The question ordinal comes from the committed questionId; requester and
 * answerer resolve to countries via the roster. */
function LinkedQuestionExchangeCard({ pair, delegates, onSelect }: {
  pair: QuestionExchangePair;
  delegates: Delegate[];
  onSelect?: (() => void) | undefined;
}) {
  const { selection, resolution, outcome } = pair;
  const payload = selection.payload as { questionId?: string; clauseId?: string | null };
  const questionId = typeof payload.questionId === 'string' ? payload.questionId : null;
  const ordinal = questionId ? questionOrdinal(questionId) : undefined;
  const requesterCountry = selection.actorId
    ? delegates.find((delegate) => delegate.id === selection.actorId)?.country ?? selection.actorId
    : null;
  const clause = clauseLabel(typeof payload.clauseId === 'string' ? payload.clauseId : null);
  const answererCountry = resolution.actorId
    ? delegates.find((delegate) => delegate.id === resolution.actorId)?.country ?? resolution.actorId
    : null;
  const cited = Array.isArray(resolution.payload?.citedClauseIds) ? (resolution.payload.citedClauseIds as string[]).length : 0;
  const title = [requesterCountry ?? 'A delegation', clause ? `asks about ${clause}` : 'asks a question'].join(' ');
  return (
    <article className="stream-public question-exchange-card" onClick={onSelect}>
      <EventTime value={selection.createdAt} />
      <span className="stream-public__icon" aria-hidden="true"><MessageSquareQuote size={13} /></span>
      <div className="stream-public__body">
        <span className="stream-public__label">QUESTION{ordinal !== undefined ? ` ${ordinal}` : ''} — {outcome === 'answered' ? 'ANSWERED' : 'UNANSWERED'}</span>
        <span className="stream-public__title">{title}</span>
        <span className="stream-public__text">{selection.content}</span>
        <span className="stream-public__facts">
          {requesterCountry ? <span>{requesterCountry}</span> : null}
          {clause ? <span>{clause}</span> : null}
        </span>
        <span className="question-exchange-card__answer">
          <span className="question-exchange-card__answer-label">ANSWER{answererCountry ? ` · ${answererCountry}` : ''}</span>
          <span className="question-exchange-card__answer-text">{resolution.content}</span>
          {cited > 0 ? <span className="stream-public__facts">{cited} cited clause{cited === 1 ? '' : 's'}</span> : null}
        </span>
      </div>
    </article>
  );
}
