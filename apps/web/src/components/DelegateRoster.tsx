import { useEffect, useState } from 'react';
import { Mic } from 'lucide-react';
import type { Delegate, DelegateRosterItem, Invocation, ProceduralState, Run } from '../types.js';
import { statusTone, title } from '../present.js';
import { StatusIndicator } from './primitives.js';
import { FlagAvatar } from './workspace/ProceedingsStream.js';
import { selectActivityIsHistorical } from '../committeeWorkspace.selectors.js';
import '../styles/workspace.css';

export type DelegateRosterProps = {
  delegates: Delegate[];
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  invocations: Invocation[];
  selectedId: string | undefined;
  onSelect: (delegateId: string) => void;
};

/** Domain-specific verbs for the roster state line (spec §26.2). */
const ACTIVITY_VERBS: Record<string, string> = {
  preparation_research: 'Reviewing research',
  preparation_finalize: 'Finalizing preparation',
  motion_intent: 'Drafting motion',
  procedural_vote: 'Casting vote',
  floor_intent: 'Requesting the floor',
  recognized_speech: 'Drafting speech',
  listen_to_utterance: 'Writing conference notes',
  formal_point: 'Raising point',
  answer_directed_point: 'Drafting response',
};

function formatElapsed(startedAt: string, now: number): string {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return '';
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  return seconds < 60 ? `· ${seconds}s` : `· ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** One concise state line per delegate (spec §26.1, §72.5). */
export function rosterItemFor(
  delegate: Delegate,
  run: Run | undefined,
  state: ProceduralState | undefined,
  invocations: Invocation[],
): DelegateRosterItem {
  const terminal = run?.status === 'completed' || run?.status === 'failed';
  const mine = invocations.filter((item) => item.delegate_id === delegate.id);
  const latest = mine.at(-1);
  const running = latest?.status === 'running' ? latest : undefined;

  const base: DelegateRosterItem = {
    id: delegate.id,
    countryName: delegate.country,
    flagCode: delegate.country,
    lifecycle: 'active',
    speechCount: delegate.speakingCount,
    isCurrentSpeaker: false,
  };

  if (terminal) {
    base.lifecycle = latest?.status === 'failed' ? 'failed' : 'completed';
    base.activityLabel = latest?.status === 'failed' ? 'Failed' : `Completed · ${delegate.speakingCount} ${delegate.speakingCount === 1 ? 'speech' : 'speeches'}`;
    return base;
  }
  if (state?.activeSession?.currentSpeakerId === delegate.id) {
    base.lifecycle = 'active';
    base.activityLabel = state.activeSession.stage === 'speech' ? 'Speaking' : 'Recognized';
    if (running) {
      base.activityId = running.id;
      base.activityStartedAt = running.created_at;
    }
    base.isCurrentSpeaker = true;
    return base;
  }
  if (running) {
    base.lifecycle = 'active';
    base.activityLabel = ACTIVITY_VERBS[running.reason] ?? title(running.reason);
    base.activityId = running.id;
    base.activityStartedAt = running.created_at;
    return base;
  }
  base.activityLabel = state?.prepared?.includes(delegate.id) ? 'Waiting for recognition' : 'Preparing';
  return base;
}

/** Simple roster: 24px avatar, country, one concise state line (spec §26). */
export function DelegateRoster({ delegates, run, state, invocations, selectedId, onSelect }: DelegateRosterProps) {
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
          delegates.map((delegate) => <RosterRow key={delegate.id} delegate={delegate} run={run} state={state} invocations={invocations} selectedId={selectedId} onSelect={onSelect} />)
        )}
      </div>
    </section>
  );
}

/** One delegate row with a live elapsed ticker while an operation runs. */
function RosterRow({ delegate, run, state, invocations, selectedId, onSelect }: {
  delegate: Delegate;
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  invocations: Invocation[];
  selectedId: string | undefined;
  onSelect: (delegateId: string) => void;
}) {
  const item = rosterItemFor(delegate, run, state, invocations);
  const [now, setNow] = useState(() => Date.now());
  const ticking = item.activityStartedAt !== undefined && item.lifecycle === 'active';
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking, item.activityStartedAt]);
  const elapsed = item.activityStartedAt ? formatElapsed(item.activityStartedAt, now) : '';

  return (
    <button
      type="button"
      className={`delegate-row${selectedId === delegate.id ? ' is-selected' : ''}${item.isCurrentSpeaker ? ' is-speaking' : ''}`}
      aria-current={selectedId === delegate.id ? 'true' : undefined}
      onClick={() => onSelect(delegate.id)}
    >
      <FlagAvatar country={delegate.country} />
      <span className="delegate-row__main">
        <span className="delegate-row__name">{delegate.country}</span>
        <span className="delegate-row__meta">
          {item.lifecycle === 'completed' || item.lifecycle === 'failed' ? (
            <StatusIndicator tone={item.lifecycle === 'failed' ? 'danger' : 'success'} label={item.activityLabel ?? 'Completed'} />
          ) : (
            <span className="delegate-row__activity">
              {item.isCurrentSpeaker ? <Mic size={11} /> : <span className="delegate-row__dot" aria-hidden="true" />}
              {item.activityLabel ?? 'Active'}
              {elapsed ? <span className="delegate-row__elapsed mono">{elapsed}</span> : null}
            </span>
          )}
          {item.lifecycle === 'completed' || item.lifecycle === 'failed' ? null : (
            <span className="delegate-row__speeches">{item.speechCount} {item.speechCount === 1 ? 'speech' : 'speeches'}</span>
          )}
        </span>
      </span>
    </button>
  );
}
