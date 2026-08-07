import { FileText } from 'lucide-react';
import type { TraceEvent } from '../types.js';
import { EventTime } from './workspace/ProceedingsStream.js';

/**
 * §Phase-6: one committed presentation of the approved frozen draft
 * resolution (public record). The event payload carries the document id,
 * the presented revision, and the highlighted clause ids.
 */
export function DocumentPresentationCard({ event, onSelect }: { event: TraceEvent; onSelect?: () => void }) {
  const payload = event.payload as { documentId?: string; revision?: number; highlightedClauseIds?: string[] };
  const revision = typeof payload.revision === 'number' ? payload.revision : null;
  const highlighted = Array.isArray(payload.highlightedClauseIds) ? (payload.highlightedClauseIds as string[]).length : 0;
  return (
    <article className="stream-public" onClick={onSelect}>
      <EventTime value={event.createdAt} />
      <span className="stream-public__icon" aria-hidden="true"><FileText size={13} /></span>
      <div className="stream-public__body">
        <span className="stream-public__label">PRESENTATION</span>
        <span className="stream-public__title">Draft resolution presented</span>
        <span className="stream-public__text">{event.content}</span>
        <span className="stream-public__facts">
          {revision !== null ? <span>Frozen revision {revision}</span> : null}
          <span>{highlighted} highlighted clause{highlighted === 1 ? '' : 's'}</span>
        </span>
      </div>
    </article>
  );
}
