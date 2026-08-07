import { Inbox } from 'lucide-react';
import type { ParticipationItemVm } from '../../view-models/participation.js';
import { isParticipationOutstanding, participationStatusLabel } from '../../view-models/participation.js';

export type ParticipationSummaryProps = {
  items: ParticipationItemVm[];
  loading: boolean;
  onOpenItem: (windowId: string, delegateId: string) => void;
};

/** Rail participation summary (ui-revamp §8.4, §18.6; corrective revision
 * §5): outstanding HUMAN/assisted responses only — never the whole backend
 * responder set. Rows are distinguishable per delegate; delegates who
 * already responded while the window stays open for someone else are shown
 * in a non-actionable "Submitted" state below the waiting list (or omitted
 * when nothing is outstanding). */
export function ParticipationSummary({ items, loading, onOpenItem }: ParticipationSummaryProps) {
  const outstanding = items.filter((item) => isParticipationOutstanding(item));
  const submitted = items.filter((item) => !isParticipationOutstanding(item) && item.windowStatus === 'open');
  const settled = items.filter((item) => item.windowStatus !== 'open');

  return (
    <section className="ws-participation" aria-label="Participation">
      <div className="ws-section__label">Participation</div>
      {loading ? (
        <p className="ws-participation__muted">Reading participation…</p>
      ) : items.length === 0 ? (
        <p className="ws-participation__muted">No delegate input required</p>
      ) : (
        <>
          {outstanding.length > 0 ? (
            <>
              <p className="ws-participation__waiting">
                <Inbox size={13} aria-hidden="true" />
                Waiting for delegate input
                <span className="ws-participation__count">{outstanding.length} outstanding response{outstanding.length === 1 ? '' : 's'}</span>
              </p>
              <ul className="ws-participation__list">
                {outstanding.map((item) => (
                  <li key={item.id}>
                    <button type="button" className="ws-participation__item" onClick={() => onOpenItem(item.windowId, item.delegateId)}>
                      <span className="ws-participation__item-label">{item.delegateCountry}</span>
                      <span className="ws-participation__item-action">{item.actionKind.replaceAll('_', ' ')}</span>
                      <span className="ws-participation__item-meta">{participationStatusLabel(item.windowStatus)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          {submitted.length > 0 ? (
            <ul className="ws-participation__list ws-participation__list--submitted" aria-label="Submitted responses">
              {submitted.map((item) => (
                <li key={item.id}>
                  <span className="ws-participation__item ws-participation__item--submitted">
                    <span className="ws-participation__item-label">{item.delegateCountry}</span>
                    <span className="ws-participation__item-action">{item.actionKind.replaceAll('_', ' ')}</span>
                    <span className="ws-participation__item-meta">Submitted</span>
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {settled.length > 0 && outstanding.length === 0 && submitted.length === 0 ? (
            <p className="ws-participation__muted">All opportunities settled</p>
          ) : null}
        </>
      )}
    </section>
  );
}
