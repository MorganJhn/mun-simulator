import { Mic } from 'lucide-react';
import type { Delegate, Invocation, ProceduralState, Run } from '../types.js';
import { delegateStatus, statusTone, title } from '../present.js';
import { StatusIndicator } from './primitives.js';
import { FlagAvatar } from './CommitteeStream.js';
import '../styles/workspace.css';

export type DelegateRosterProps = {
  delegates: Delegate[];
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  invocations: Invocation[];
  omniscient: boolean;
  selectedId: string | undefined;
  onSelect: (delegateId: string) => void;
};

/** Simple roster: 24px avatar, country, live/speaking state, speeches (§14). */
export function DelegateRoster({ delegates, run, state, invocations, omniscient, selectedId, onSelect }: DelegateRosterProps) {
  return (
    <section className="roster" aria-label="Delegate roster">
      <header className="roster__header">
        <h2>Delegates</h2>
        <span className="roster__count">{delegates.length} in session</span>
      </header>
      <div className="roster__list">
        {delegates.length === 0 ? (
          <p className="roster__empty">No delegations loaded.</p>
        ) : (
          delegates.map((delegate) => {
            const status = delegateStatus(delegate, run, state, invocations);
            const speaking = state?.currentSpeaker === delegate.id;
            const active = run?.status === 'running' || speaking;
            return (
              <button
                type="button"
                key={delegate.id}
                className={`delegate-row${selectedId === delegate.id ? ' is-selected' : ''}${speaking ? ' is-speaking' : ''}`}
                aria-current={selectedId === delegate.id ? 'true' : undefined}
                onClick={() => onSelect(delegate.id)}
              >
                <FlagAvatar country={delegate.country} />
                <span className="delegate-row__main">
                  <span className="delegate-row__name">{delegate.country}</span>
                  <span className="delegate-row__meta">
                    {speaking ? <span className="delegate-row__live"><Mic size={11} />Speaking</span> : null}
                    {!speaking && active ? <span className="delegate-row__live">Live</span> : null}
                    {!speaking && !active && omniscient ? <StatusIndicator tone={statusTone(status)} label={title(status)} /> : null}
                    <span className="delegate-row__speeches">{delegate.speakingCount} {delegate.speakingCount === 1 ? 'speech' : 'speeches'}</span>
                  </span>
                </span>
              </button>
            );
          })
        )}
      </div>
    </section>
  );
}
