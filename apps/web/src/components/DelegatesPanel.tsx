import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronLeft, Copy, Database, EyeOff, Users } from 'lucide-react';
import type {
  ContextReading,
  Delegate,
  DelegateDebug,
  Invocation,
  Memory,
  ProceduralState,
  Run,
} from '../types.js';
import {
  CONTEXT_CEILING,
  contextPct,
  delegateStatus,
  humanReason,
  pctLabel,
  prettyJson,
  renderMarkdown,
  statusTone,
  title,
} from '../present.js';
import { copyText } from '../lib.js';
import {
  DefinitionList,
  EmptyState,
  Metric,
  Section,
  SegmentedControl,
  StatusIndicator,
  Surface,
  Tabs,
  UtilizationBar,
  type DefItem,
  type LocalTab,
} from './primitives.js';
import '../styles/delegates.css';

export type DelegatesPanelProps = {
  delegates: Delegate[];
  selectedId?: string | undefined;
  onSelect: (id: string) => void;
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  invocations: Invocation[];
  delegateDebug?: DelegateDebug | undefined;
  context: ContextReading[];
  omniscient: boolean;
  onInspectCalls: (delegateId: string) => void;
};

const NARROW_QUERY = '(max-width: 899px)';
/** Context levels that surface a roster warning icon. */
const WARNING_LEVELS: Record<string, true> = { warning: true, compact: true, hard_stop: true };

/** Step suffix when an id carries one (six trailing digits), else undefined. */
function stepFromInvocationId(id: string): number | undefined {
  const match = /(\d{6})$/.exec(id);
  if (!match?.[1]) return undefined;
  const value = Number(match[1]);
  return value > 0 ? value : undefined;
}

function latestReadingFor(delegateId: string, readings: ContextReading[]): ContextReading | undefined {
  let latest: ContextReading | undefined;
  for (const reading of readings) {
    if (reading.delegateId !== delegateId) continue;
    if (!latest || Date.parse(reading.createdAt) > Date.parse(latest.createdAt)) latest = reading;
  }
  return latest;
}

/** One roster row: seat, country, factual status, activity line, warning icon. */
function DelegateRow({
  delegate,
  status,
  calls,
  warning,
  selected,
  onSelect,
}: {
  delegate: Delegate;
  status: string;
  calls: number;
  warning: boolean;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <button
      type="button"
      className={`delegate-row${selected ? ' is-selected' : ''}`}
      aria-current={selected ? 'true' : undefined}
      onClick={() => onSelect(delegate.id)}
    >
      <span className="delegate-row__seat mono">{String(delegate.rosterPosition).padStart(2, '0')}</span>
      <span className="delegate-row__main">
        <span className="delegate-row__name">{delegate.country}</span>
        <StatusIndicator tone={statusTone(status)} label={status} />
      </span>
      <span className="delegate-row__activity">
        <span>{delegate.speakingCount} {delegate.speakingCount === 1 ? 'speech' : 'speeches'}</span>
        <span className="delegate-row__dot" aria-hidden="true" />
        <span>{calls} {calls === 1 ? 'call' : 'calls'}</span>
      </span>
      {warning ? (
        <AlertTriangle
          size={14}
          className="delegate-row__warn"
          aria-label="Context warning"
          aria-hidden="false"
          role="img"
        />
      ) : null}
    </button>
  );
}

/** A research/notebook document with Rendered/Raw segmented read modes. */
function MemoryDoc({ label, memory, emptyText }: { label: 'Research bank' | 'Conference notebook'; memory: Memory; emptyText: string }) {
  const [raw, setRaw] = useState<'rendered' | 'raw'>('rendered');
  const isEmpty = memory.content.trim() === '';
  const emptyTitle = label === 'Conference notebook' ? 'Conference notebook is empty' : 'Research bank is empty';

  return (
    <Section
      title={label}
      trailing={
        <span className="delegates__memory-meta mono">
          {memory.codePoints.toLocaleString()} code points · revision {memory.revision}
        </span>
      }
    >
      <div className="delegates__memory-tools">
        <SegmentedControl
          ariaLabel={`${label} view mode`}
          options={[
            { value: 'rendered' as const, label: 'Rendered' },
            { value: 'raw' as const, label: 'Raw' },
          ]}
          value={raw}
          onChange={setRaw}
        />
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={() => void copyText(memory.content).catch(() => undefined)}
        >
          <Copy size={13} />
          Copy
        </button>
      </div>
      <div className="delegates__memory-body">
        {isEmpty ? (
          <EmptyState icon={<Database size={20} />} title={emptyTitle} text={emptyText} />
        ) : raw === 'raw' ? (
          <pre className="delegates__memory-raw mono">{prettyJson(memory.content)}</pre>
        ) : (
          <div className="delegates__readcol">{renderMarkdown(memory.content)}</div>
        )}
      </div>
    </Section>
  );
}

export function DelegatesPanel({
  delegates,
  selectedId,
  onSelect,
  run,
  state,
  invocations,
  delegateDebug,
  context,
  omniscient,
  onInspectCalls,
}: DelegatesPanelProps) {
  const [query, setQuery] = useState('');
  const [narrow, setNarrow] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia(NARROW_QUERY).matches : false,
  );
  const [driveIn, setDriveIn] = useState(false);

  // Track the responsive breakpoint so narrow mode can drill in full-width.
  useEffect(() => {
    const matchMedia = window.matchMedia(NARROW_QUERY);
    const onChange = (event: MediaQueryListEvent) => setNarrow(event.matches);
    matchMedia.addEventListener('change', onChange);
    setNarrow(matchMedia.matches);
    return () => matchMedia.removeEventListener('change', onChange);
  }, []);
  useEffect(() => {
    setDriveIn(false);
  }, [narrow]);

  const selected = delegates.find((delegate) => delegate.id === selectedId);
  const showDetail = !narrow || (selected !== undefined && driveIn);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q === '') return delegates;
    return delegates.filter(
      (delegate) =>
        delegate.country.toLowerCase().includes(q) || delegate.id.toLowerCase().includes(q),
    );
  }, [delegates, query]);

  const rosterRows = filtered.map((delegate) => {
    const reading = latestReadingFor(delegate.id, context);
    return {
      delegate,
      status: delegateStatus(delegate, run, state, invocations),
      calls: invocations.filter((item) => item.delegate_id === delegate.id).length,
      warning: reading ? WARNING_LEVELS[reading.level] === true : false,
    };
  });

  // Selected-delegate detail data (computed once per selection when shown).
  const detail = useMemo(() => {
    if (!selected) return undefined;
    const mine = invocations.filter((item) => item.delegate_id === selected.id);
    const reading = latestReadingFor(selected.id, context);
    const status = delegateStatus(selected, run, state, invocations);
    const last = mine.at(-1);
    const step = last ? stepFromInvocationId(last.id) : undefined;
    const tokens = reading?.estimatedTokens ?? 0;
    return { mine, reading, status, last, step, tokens };
  }, [selected, invocations, context, run, state]);

  const overviewItems: DefItem[] = (() => {
    if (!selected || !detail) return [];
    const items: DefItem[] = [
      { term: 'Delegate ID', detail: selected.id.length <= 18 ? selected.id : `${selected.id.slice(0, 11)}…${selected.id.slice(-5)}`, mono: true, copy: selected.id },
      { term: 'Seat', detail: String(selected.rosterPosition).padStart(2, '0'), mono: true },
      { term: 'Status', detail: detail.status },
      { term: 'Speaking count', detail: selected.speakingCount, mono: true },
      { term: 'Context state', detail: detail.reading ? title(detail.reading.level) : '—' },
    ];
    if (detail.last) {
      items.push({
        term: 'Last committed action',
        detail: `${humanReason(detail.last.reason)} · ${title(detail.last.status)}`,
      });
    }
    return items;
  })();

  const recentCalls = detail ? detail.mine.slice(-2) : [];

  const baseTabs: LocalTab[] = omniscient
    ? [
        { id: 'overview', label: 'Overview' },
        { id: 'memory', label: 'Memory' },
        { id: 'context', label: 'Context' },
      ]
    : [{ id: 'overview', label: 'Overview' }];
  const tabs: LocalTab[] = detail
    ? [...baseTabs, { id: 'calls', label: 'Calls', count: detail.mine.length }]
    : baseTabs;
  const [tab, setTab] = useState('overview');

  // Keep tab in-range when visibility switches tabs between Omniscient and Public.
  useEffect(() => {
    const valid = omniscient
      ? tab === 'overview' || tab === 'memory' || tab === 'context' || tab === 'calls'
      : tab === 'overview' || tab === 'calls';
    if (!valid) setTab('overview');
  }, [omniscient, tab]);

  return (
    <section className="dest-scroll delegates" aria-label="Delegates">
      <div className="delegates__body">
        <aside
          className={`delegates__roster${!showDetail ? '' : ' is-collapsed'}`}
          aria-label="Delegate roster"
        >
          <div className="delegates__filter">
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter by country or delegate"
              aria-label="Filter delegates"
            />
          </div>
          <div className="delegates__roster-list">
            {rosterRows.length === 0 ? (
              <EmptyState title="No delegates match" text="Try a broader search, or pick a country from the roster." />
            ) : (
              rosterRows.map(({ delegate, status, calls, warning }) => (
                <DelegateRow
                  key={delegate.id}
                  delegate={delegate}
                  status={status}
                  calls={calls}
                  warning={warning}
                  selected={delegate.id === selectedId}
                  onSelect={(id) => {
                    if (narrow) setDriveIn(true);
                    onSelect(id);
                  }}
                />
              ))
            )}
          </div>
        </aside>

        <div className={`delegates__detail${showDetail ? '' : ' is-collapsed'}`} aria-live="polite">
          {selected && detail ? (
            <>
              {narrow ? (
                <button
                  type="button"
                  className="btn btn--ghost delegates__back"
                  onClick={() => setDriveIn(false)}
                >
                  <ChevronLeft size={15} />
                  Back to delegates
                </button>
              ) : null}
              <header className="delegates__head">
                <div className="delegates__head-title">
                  <h2>{selected.country}</h2>
                  <StatusIndicator tone={statusTone(detail.status)} label={detail.status} />
                </div>
                <p className="delegates__support">
                  Seat {String(selected.rosterPosition).padStart(2, '0')} · {detail.status}
                  {detail.step !== undefined ? ` · last active at Step ${detail.step}` : ''}
                </p>
              </header>

              <div className="delegates__metrics">
                <Metric label="Speeches" value={selected.speakingCount} />
                <Metric label="Calls" value={detail.mine.length} />
                <Metric
                  label="Context"
                  value={detail.reading ? `${detail.tokens.toLocaleString()} / ${CONTEXT_CEILING.toLocaleString()}` : '—'}
                  {...(detail.reading && WARNING_LEVELS[detail.reading.level] === true ? { tone: 'warning' as const } : {})}
                />
                <Metric
                  label="Utilization"
                  value={detail.reading ? pctLabel(contextPct(detail.tokens)) : '—'}
                  {...(detail.reading && WARNING_LEVELS[detail.reading.level] === true ? { tone: 'warning' as const } : {})}
                />
              </div>

              {!omniscient ? (
                <Surface className="delegates__privacy">
                  <EmptyState
                    icon={<EyeOff size={20} />}
                    title="Private delegate data is hidden in Public View"
                    text="Research bank, conference notebook, and context telemetry are available in Omniscient Debug."
                  />
                </Surface>
              ) : null}

              <Tabs tabs={tabs} active={tab} onChange={setTab} ariaLabel="Delegate sections" />

              <div className="delegates__tabbody">
                {tab === 'overview' ? (
                  <Section description="Identity and activity for this delegate.">
                    <DefinitionList items={overviewItems} variant="compact" columns={1} />
                    {recentCalls.length > 0 ? (
                      <Section title="Recent call outcomes">
                        <ul className="delegates__outcomes">
                          {recentCalls.map((invocation) => (
                            <li key={invocation.id} className="delegates__outcome">
                              <span>{humanReason(invocation.reason)}</span>
                              <StatusIndicator tone={statusTone(invocation.status)} label={title(invocation.status)} />
                            </li>
                          ))}
                        </ul>
                      </Section>
                    ) : null}
                    {detail.step !== undefined ? (
                      <p className="delegates__transcript-link">
                        Related transcript entry at Step {detail.step}.
                      </p>
                    ) : null}
                  </Section>
                ) : null}

                {omniscient && tab === 'memory' && delegateDebug ? (
                  <Section title="Memory">
                    <div className="delegates__memories">
                      <MemoryDoc
                        label="Research bank"
                        memory={delegateDebug.research}
                        emptyText="This delegate has no stored research in the selected snapshot."
                      />
                      <MemoryDoc
                        label="Conference notebook"
                        memory={delegateDebug.notebook}
                        emptyText="This delegate did not write conference notes in the selected snapshot."
                      />
                    </div>
                  </Section>
                ) : null}

                {omniscient && tab === 'context' ? (
                  <Surface>
                    {detail.reading ? (
                      <div className="delegates__context">
                        <UtilizationBar
                          pct={contextPct(detail.tokens)}
                          level={detail.reading.level}
                          ceilingLabel={`${detail.tokens.toLocaleString()} / ${CONTEXT_CEILING.toLocaleString()}`}
                        />
                        <div className="delegates__context-line">
                          <StatusIndicator tone={statusTone(detail.reading.level)} label={title(detail.reading.level)} />
                          <span className="delegates__context-est">
                            {pctLabel(contextPct(detail.tokens))}
                          </span>
                          <span className="delegates__context-updated">
                            Last updated {new Date(detail.reading.createdAt).toLocaleTimeString()}
                          </span>
                        </div>
                        <p className="delegates__context-note">
                          Open Diagnostics → Context for cross-delegate comparison.
                        </p>
                      </div>
                    ) : (
                      <EmptyState
                        icon={<Database size={20} />}
                        title="No context reading recorded"
                        text="Context counts appear for this delegate after the first provider call."
                      />
                    )}
                  </Surface>
                ) : null}

                {tab === 'calls' ? (
                  <Section
                    title="Calls"
                    description="Provider invocations for this delegate."
                    trailing={
                      <button type="button" className="btn btn--primary btn--sm" onClick={() => onInspectCalls(selected.id)}>
                        Open in Diagnostics
                      </button>
                    }
                  >
                    {detail.mine.length === 0 ? (
                      <EmptyState
                        icon={<Users size={20} />}
                        title="No calls for this delegate"
                        text="Provider invocations appear once this delegate is asked to act."
                      />
                    ) : (
                      <ul className="delegates__calls">
                        {detail.mine
                          .slice()
                          .reverse()
                          .map((invocation) => (
                            <li key={invocation.id} className="delegates__call">
                              <span className="delegates__call-reason">{humanReason(invocation.reason)}</span>
                              <StatusIndicator
                                tone={statusTone(invocation.status)}
                                label={title(invocation.status)}
                              />
                              {invocation.stage ? <span className="mono delegates__call-stage">{invocation.stage}</span> : null}
                            </li>
                          ))}
                      </ul>
                    )}
                  </Section>
                ) : null}
              </div>
            </>
          ) : (
            <div className="delegates__empty">
              <EmptyState
                icon={<Users size={24} />}
                title="Select a delegate"
                text="Choose a delegate from the roster to inspect their activity, memory, and calls."
              />
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
