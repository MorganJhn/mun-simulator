import type { CSSProperties } from 'react';

type CommitteeDelegate = {
  id: string;
  country: string;
  rosterPosition: number;
  speakingCount: number;
};

type CommitteeFloorProps = {
  delegates: CommitteeDelegate[];
  currentSpeakerId?: string | null | undefined;
  phase: string;
  selectedDelegateId?: string | undefined;
  onSelect: (delegateId: string) => void;
};

type SeatStyle = CSSProperties & { '--seat-x': string; '--seat-y': string };

function seatPosition(index: number, count: number): SeatStyle {
  const angle = count <= 1 ? Math.PI / 2 : Math.PI - (index / (count - 1)) * Math.PI;
  const x = 50 + Math.cos(angle) * 39;
  const y = 77 - Math.sin(angle) * 56;
  return { '--seat-x': `${x}%`, '--seat-y': `${y}%` };
}

export function CommitteeFloor({ delegates, currentSpeakerId, phase, selectedDelegateId, onSelect }: CommitteeFloorProps) {
  return (
    <section className="committee-floor" aria-label="Committee floor">
      <div className="committee-floor__arc" aria-hidden="true" />
      <div className="committee-floor__chair" aria-hidden="true">
        <span>CHAIR</span>
        <strong>{phase.replaceAll('_', ' ')}</strong>
      </div>
      <div className="committee-floor__seats">
        {delegates.map((delegate, index) => {
          const active = delegate.id === currentSpeakerId;
          const selected = delegate.id === selectedDelegateId;
          return (
            <button
              type="button"
              className={`committee-seat${active ? ' is-speaking' : ''}${selected ? ' is-selected' : ''}`}
              style={seatPosition(index, delegates.length)}
              key={delegate.id}
              aria-pressed={selected}
              aria-label={`${delegate.country}, ${delegate.speakingCount} ${delegate.speakingCount === 1 ? 'speech' : 'speeches'}${active ? ', current speaker' : ''}`}
              onClick={() => onSelect(delegate.id)}
            >
              <span className="committee-seat__marker">{String(delegate.rosterPosition + 1).padStart(2, '0')}</span>
              <span className="committee-seat__label">{delegate.country}</span>
              <small>{delegate.speakingCount} spoken</small>
            </button>
          );
        })}
      </div>
      <p className="committee-floor__legend"><i /> Current speaker <span /> Selected delegate</p>
    </section>
  );
}
