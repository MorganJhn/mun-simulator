import { useMemo } from 'react';
import { Wrench, X } from 'lucide-react';
import type { ContextReading, Delegate, DelegateDebug, Invocation, ProceduralState, Run, ToolCallRecord, TraceEvent } from '../types.js';
import { formatTime } from '../lib.js';
import { ambientLabel, contextPct, delegateStatus, humanReason, pctLabel, statusTone, title } from '../present.js';
import { DefinitionList, Section, StatusIndicator, UtilizationBar } from './primitives.js';
import { FlagAvatar } from './CommitteeStream.js';
import type { DefItem } from './primitives.js';
import '../styles/workspace.css';

export type DelegateInspectorProps = {
  delegate: Delegate;
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  invocations: Invocation[];
  toolCalls: ToolCallRecord[];
  context: ContextReading[];
  delegateDebug?: DelegateDebug | undefined;
  /** Public floor events, chronological. */
  events: TraceEvent[];
  omniscient: boolean;
  onSelectActivity: (activityId: string) => void;
  onClose: () => void;
  overlay?: boolean;
};

/** Delegate mode: identity + state, operation, actions, notes, utilization (§21). */
export function DelegateInspector({ delegate, run, state, invocations, toolCalls, context, delegateDebug, events, omniscient, onSelectActivity, onClose, overlay = false }: DelegateInspectorProps) {
  const status = delegateStatus(delegate, run, state, invocations);
  const terminal = run?.status === 'completed' || run?.status === 'failed';

  const mine = useMemo(() => invocations.filter((item) => item.delegate_id === delegate.id), [invocations, delegate.id]);
  const latest = mine.at(-1);
  const ownEvents = useMemo(() => events.filter((item) => item.actorId === delegate.id).slice(-6).reverse(), [events, delegate.id]);
  const ownToolCalls = useMemo(() => {
    const ids = new Set(mine.map((item) => item.id));
    return toolCalls.filter((item) => ids.has(item.invocationId)).slice(-6).reverse();
  }, [toolCalls, mine]);
  const readings = useMemo(() => context.filter((item) => item.delegateId === delegate.id), [context, delegate.id]);
  const latestReading = readings.at(-1);

  const items: DefItem[] = [
    { term: 'Seat', detail: String(delegate.rosterPosition).padStart(2, '0'), mono: true },
    { term: 'Status', detail: title(status) },
    { term: 'Speeches', detail: String(delegate.speakingCount), mono: true },
  ];
  if (omniscient && latestReading) {
    items.push({ term: 'Context state', detail: title(latestReading.level) });
  }

  return (
    <section className="inspector" aria-label="Delegate inspector">
      {!overlay ? (
        <header className="inspector__header">
          <span className="inspector__eyebrow">SELECTED DELEGATE</span>
          <button type="button" className="btn btn--icon" aria-label="Close inspector" onClick={onClose}><X size={16} /></button>
        </header>
      ) : null}

      <div className="inspector__summary">
        <FlagAvatar country={delegate.country} size={28} />
        <div className="inspector__summary-main">
          <span className="inspector__country">{delegate.country}</span>
          <span className="inspector__title">Delegate {delegate.rosterPosition}</span>
        </div>
        <StatusIndicator tone={statusTone(status)} label={title(status)} />
      </div>

      <div className="inspector__body">
        <Section title="Identity and state">
          <DefinitionList items={items} variant="compact" />
        </Section>

        {!terminal && latest ? (
          <Section title="Current operation">
            <button
              type="button"
              className="delegate-op"
              onClick={() => onSelectActivity(latest.id)}
            >
              <span className="delegate-op__label">{humanReason(latest.reason)}</span>
              <span className="delegate-op__meta">
                <StatusIndicator tone={statusTone(latest.status)} label={title(latest.status)} />
                <span className="mono">{formatTime(latest.created_at)}</span>
              </span>
            </button>
          </Section>
        ) : null}
        {terminal && mine.length > 0 ? (
          <p className="inspector__muted">Delegate final state: {title(status)}. All activities are historical.</p>
        ) : null}

        {ownEvents.length > 0 ? (
          <Section title="Recent public floor actions">
            <ul className="delegate-events">
              {ownEvents.map((event) => (
                <li key={event.id}>
                  <span className="mono">{formatTime(event.createdAt)}</span>
                  <span className="delegate-events__text">{event.content}</span>
                </li>
              ))}
            </ul>
          </Section>
        ) : null}

        {omniscient ? (
          <>
            {mine.length > 0 ? (
              <Section title="Recent activities">
                <ul className="delegate-activities">
                  {mine.slice(-5).reverse().map((item) => (
                    <li key={item.id}>
                      <button type="button" className="delegate-activity" onClick={() => onSelectActivity(item.id)}>
                        <span className="delegate-activity__label">{ambientLabel(item.reason)}</span>
                        <StatusIndicator tone={statusTone(item.status)} label={title(item.status)} />
                      </button>
                    </li>
                  ))}
                </ul>
              </Section>
            ) : null}

            <Section title="Current notes / scratchpad">
              {delegateDebug?.notebook?.content.trim() ? (
                <div className="delegate-notes">{delegateDebug.notebook.content.split('\n').slice(0, 6).join('\n')}</div>
              ) : (
                <p className="inspector__muted">No conference notes recorded yet.</p>
              )}
            </Section>

            {latestReading ? (
              <Section title="Context utilization">
                <UtilizationBar
                  pct={contextPct(latestReading.estimatedTokens)}
                  level={latestReading.level}
                  ceilingLabel={`${pctLabel(contextPct(latestReading.estimatedTokens))} · ${latestReading.estimatedTokens.toLocaleString()} estimated tokens`}
                />
              </Section>
            ) : null}

            {ownToolCalls.length > 0 ? (
              <Section title="Recent tool activity">
                <ul className="delegate-tools">
                  {ownToolCalls.map((call) => (
                    <li key={call.id}>
                      <Wrench size={12} />
                      <code>{call.name}</code>
                      <StatusIndicator tone={statusTone(call.status)} label={title(call.status)} />
                    </li>
                  ))}
                </ul>
              </Section>
            ) : null}
          </>
        ) : (
          <p className="inspector__private-note">Private memory, context telemetry, and provider calls are not loaded in this mode.</p>
        )}
      </div>
    </section>
  );
}
