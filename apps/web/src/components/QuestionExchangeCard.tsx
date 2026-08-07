import { MessageSquareQuote } from 'lucide-react';
import type { TraceEvent } from '../types.js';
import { EventTime } from './workspace/ProceedingsStream.js';

/**
 * §Phase-6: one question exchange on the presented draft resolution —
 * selection, the linked answer, or an unanswered close (public record).
 * Selection and answer for the same question are one linked exchange.
 */
export function QuestionExchangeCard({ event, onSelect }: { event: TraceEvent; onSelect?: () => void }) {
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
          {typeof payload.clauseId === 'string' ? <span>Clause {payload.clauseId.slice(-8)}</span> : null}
          {cited > 0 ? <span>{cited} cited clause{cited === 1 ? '' : 's'}</span> : null}
        </span>
      </div>
    </article>
  );
}
