import { Check, Gavel, Mic, MicOff, Scissors } from 'lucide-react';

export type SpeechOutcome = 'delivered' | 'cutoff' | 'absent';

export type BoardDelegate = {
  id: string;
  country: string;
  rosterPosition: number;
  speakingCount: number;
  prepared: boolean;
};

export type OrderEntry = {
  delegateId: string;
  outcome: SpeechOutcome | 'pending';
};

type ActivityBoardProps = {
  delegates: BoardDelegate[];
  currentSpeakerId?: string | null | undefined;
  selectedDelegateId?: string | undefined;
  caucusTotalSeconds?: number | undefined;
  caucusRemainingSeconds?: number | undefined;
  speechOutcomes: Record<string, SpeechOutcome[]>;
  speakingOrder: OrderEntry[];
  onSelect: (delegateId: string) => void;
};

function formatClock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`;
}

const outcomeIcon = (outcome: SpeechOutcome | 'pending') => {
  if (outcome === 'delivered') return <Check size={11} />;
  if (outcome === 'cutoff') return <Scissors size={11} />;
  if (outcome === 'absent') return <MicOff size={11} />;
  return <Mic size={11} />;
};

export function ActivityBoard({ delegates, currentSpeakerId, selectedDelegateId, caucusTotalSeconds, caucusRemainingSeconds, speechOutcomes, speakingOrder, onSelect }: ActivityBoardProps) {
  const clock = caucusTotalSeconds !== undefined && caucusRemainingSeconds !== undefined && caucusTotalSeconds > 0
    ? { elapsed: Math.max(0, caucusTotalSeconds - caucusRemainingSeconds), total: caucusTotalSeconds, pct: Math.min(100, Math.max(0, ((caucusTotalSeconds - caucusRemainingSeconds) / caucusTotalSeconds) * 100)) }
    : undefined;
  return (
    <section className="activity-board" aria-label="Committee activity">
      {clock ? (
        <div className="caucus-clock">
          <span className="caucus-clock__label"><Gavel size={13} />Caucus clock</span>
          <div className="caucus-clock__bar" role="progressbar" aria-valuemin={0} aria-valuemax={clock.total} aria-valuenow={clock.elapsed} aria-label={`${formatClock(clock.elapsed)} of ${formatClock(clock.total)} elapsed`}><i style={{ width: `${clock.pct}%` }} /></div>
          <span className="caucus-clock__time">{formatClock(clock.elapsed)} / {formatClock(clock.total)}</span>
        </div>
      ) : null}
      <div className="delegate-cards">
        {delegates.map((delegate) => {
          const active = delegate.id === currentSpeakerId;
          const selected = delegate.id === selectedDelegateId;
          const outcomes = speechOutcomes[delegate.id] ?? [];
          return (
            <button
              type="button"
              className={`delegate-card${active ? ' is-speaking' : ''}${selected ? ' is-selected' : ''}`}
              aria-pressed={selected}
              aria-label={`${delegate.country}${active ? ', current speaker' : ''}, ${delegate.speakingCount} speech${delegate.speakingCount === 1 ? '' : 'es'}`}
              onClick={() => onSelect(delegate.id)}
              key={delegate.id}
            >
              <span className="delegate-card__seat">{String(delegate.rosterPosition + 1).padStart(2, '0')}</span>
              <span className="delegate-card__name">{delegate.country}</span>
              <span className={`delegate-card__status${delegate.prepared ? ' is-ready' : ''}`}>{delegate.prepared ? 'Prepared' : 'Preparing'}</span>
              {outcomes.length > 0 ? (
                <span className="delegate-card__bars" aria-hidden="true">
                  {outcomes.map((outcome, index) => <i key={index} className={`bar bar-${outcome}`} title={outcome} />)}
                </span>
              ) : null}
              <small className="delegate-card__count">{delegate.speakingCount} spoken</small>
              {active ? <span className="delegate-card__mic"><Mic size={13} />Speaking</span> : null}
            </button>
          );
        })}
      </div>
      {speakingOrder.length > 0 ? (
        <div className="speaking-order" aria-label="Recent speaking order">
          {speakingOrder.slice(-6).map((entry, index) => {
            const delegate = delegates.find((item) => item.id === entry.delegateId);
            const current = entry.delegateId === currentSpeakerId && entry.outcome === 'pending';
            return (
              <span key={`${entry.delegateId}-${index}`} className={`order-chip order-${entry.outcome}${current ? ' is-current' : ''}`}>
                {outcomeIcon(entry.outcome)}
                {delegate?.country ?? entry.delegateId.slice(0, 8)}
              </span>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
