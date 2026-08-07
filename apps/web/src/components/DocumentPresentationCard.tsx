import { FileText } from 'lucide-react';
import type { Delegate, TraceEvent } from '../types.js';
import { EventTime } from './workspace/ProceedingsStream.js';

/**
 * §Phase-6 (§17.1): one committed presentation of the approved frozen draft
 * resolution (public record). The event payload carries the document id, the
 * presented revision, and the highlighted clause ids. When the stream can
 * pair it with the committed `session.draft_resolution_presentation_opened`
 * record (via `sponsorIds`), the presenting sponsors are shown — the lead
 * sponsor is the committed `document.presentation_committed` actorId. The
 * card stays compact: committed text + revision + highlighted clauses +
 * sponsors. Document titles need the documents query, which this card does
 * not own, so the committed text stands in for the title.
 */
export function DocumentPresentationCard({ event, delegates, sponsorIds, onSelect }: {
  event: TraceEvent;
  delegates: Delegate[];
  sponsorIds: string[];
  onSelect?: () => void;
}) {
  const payload = event.payload as { documentId?: string; revision?: number; highlightedClauseIds?: string[] };
  const revision = typeof payload.revision === 'number' ? payload.revision : null;
  const highlighted = Array.isArray(payload.highlightedClauseIds) ? (payload.highlightedClauseIds as string[]).length : 0;
  const leadId = event.actorId;
  const leadCountry = leadId ? delegates.find((delegate) => delegate.id === leadId)?.country ?? leadId : null;
  const sponsorCountries = sponsorIds.map((id) => delegates.find((delegate) => delegate.id === id)?.country ?? id);
  const sponsorsLine = sponsorCountries.length > 0
    ? `Sponsors: ${sponsorCountries.map((country) => (leadCountry !== null && country === leadCountry ? `${country} (lead)` : country)).join(', ')}`
    : leadCountry !== null
      ? `Lead sponsor: ${leadCountry}`
      : null;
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
          {sponsorsLine !== null ? <span className="document-presentation__sponsors">{sponsorsLine}</span> : null}
        </span>
      </div>
    </article>
  );
}
