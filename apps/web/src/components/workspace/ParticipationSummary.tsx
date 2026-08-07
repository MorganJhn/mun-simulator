import { Inbox } from 'lucide-react';
import type { ParticipationItemVm } from '../../view-models/participation.js';
import { participationStatusLabel } from '../../view-models/participation.js';

export type ParticipationSummaryProps = {
  items: ParticipationItemVm[];
  loading: boolean;
  onOpenItem: (opportunityId: string) => void;
};

/** Rail participation summary (ui-revamp §8.4, §18.6): open required human
 * actions. Shows the waiting state explicitly — never an indefinite spinner
 * — and never renders private suggestions in Public View (caller gates). */
export function ParticipationSummary({ items, loading, onOpenItem }: ParticipationSummaryProps) {
  const open = items.filter((item) => item.status === 'open' && item.required);
  const settled = items.filter((item) => item.status === 'settled' || item.status === 'cancelled' || item.status === 'expired');

  return (
    <section className="ws-participation" aria-label="Participation">
      <div className="ws-section__label">Participation</div>
      {loading ? (
        <p className="ws-participation__muted">Reading participation…</p>
      ) : open.length === 0 && settled.length === 0 ? (
        <p className="ws-participation__muted">No delegate input required</p>
      ) : open.length > 0 ? (
        <>
          <p className="ws-participation__waiting">
            <Inbox size={13} aria-hidden="true" />
            Waiting for delegate input
            <span className="ws-participation__count">{open.length} required response{open.length === 1 ? '' : 's'} remaining</span>
          </p>
          <ul className="ws-participation__list">
            {open.map((item) => (
              <li key={item.id}>
                <button type="button" className="ws-participation__item" onClick={() => onOpenItem(item.id)}>
                  <span className="ws-participation__item-label">{item.actionKind.replaceAll('_', ' ')}</span>
                  <span className="ws-participation__item-meta">{participationStatusLabel(item.status)}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="ws-participation__muted">All opportunities settled</p>
      )}
    </section>
  );
}
