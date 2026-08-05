import { useEffect, useMemo, useState } from 'react';
import { Copy, Database, Users } from 'lucide-react';
import type {
  ContextReading,
  Delegate,
  DelegateDebug,
  Invocation,
  Memory,
  ProceduralState,
  Run,
  TraceEvent,
} from '../types.js';
import {
  CONTEXT_CEILING,
  contextPct,
  delegateStatus,
  humanReason,
  pctLabel,
  renderMarkdown,
  statusTone,
  title,
} from '../present.js';
import { copyText, stepFromId } from '../lib.js';
import {
  CodeViewer,
  DefinitionList,
  EmptyState,
  InlineNotice,
  Metric,
  Section,
  SegmentedControl,
  SideSheet,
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
  /** Public transcript entries (visibility === 'public'), in chronological order. */
  events: TraceEvent[];
  omniscient: boolean;
  onInspectCalls: (delegateId: string) => void;
  onOpenTranscript?: ((step?: number) => void) | undefined;
};

/** Below 1200 px the roster becomes a 280px side-sheet overlay (directive §10.1). */
const NARROW_QUERY = '(max-width: 1199px)';
/** Context levels that surface a warning tone on context metrics. */
const WARNING_LEVELS: Record<string, true> = { warning: true, compact: true, hard_stop: true };

function latestReadingFor(delegateId: string, readings: ContextReading[]): ContextReading | undefined {
  let latest: ContextReading | undefined;
  for (const reading of readings) {
    if (reading.delegateId !== delegateId) continue;
    if (!latest || Date.parse(reading.createdAt) > Date.parse(latest.createdAt)) latest = reading;
  }
  return latest;
}

/** One roster row: seat, country, factual status, activity line (directive §10.2). */
function DelegateRow({
  delegate,
  status,
  calls,
  omniscient,
  selected,
  onSelect,
}: {
  delegate: Delegate;
  status: string;
  calls: number;
  omniscient: boolean;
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
        <span className="delegate-row__activity">
          {delegate.speakingCount} {delegate.speakingCount === 1 ? 'speech' : 'speeches'}
          {omniscient ? ` · ${calls} ${calls === 1 ? 'call' : 'calls'}` : ''}
        </span>
      </span>
    </button>
  );
}

/** Filter + delegate list, shared by the desktop pane and the narrow overlay. */
function RosterPane({
  rows,
  query,
  onQuery,
  selectedId,
  omniscient,
  onSelect,
}: {
  rows: Array<{ delegate: Delegate; status: string; calls: number }>;
  query: string;
  onQuery: (value: string) => void;
  selectedId: string | undefined;
  omniscient: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <>
      <div className="delegates__filter">
        <input
          type="search"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          placeholder="Filter by country or delegate"
          aria-label="Filter delegates"
        />
      </div>
      <div className="delegates__roster-list">
        {rows.length === 0 ? (
          <EmptyState title="No delegates match" text="Try a broader search, or pick a country from the roster." />
        ) : (
          rows.map(({ delegate, status, calls }) => (
            <DelegateRow
              key={delegate.id}
              delegate={delegate}
              status={status}
              calls={calls}
              omniscient={omniscient}
              selected={delegate.id === selectedId}
              onSelect={onSelect}
            />
          ))
        )}
      </div>
    </>
  );
}

/** A research/notebook document; Raw opens the shared CodeViewer (directive §10.5). */
function MemoryDoc({ label, memory, emptyText }: { label: 'Research bank' | 'Conference notebook'; memory: Memory; emptyText: string }) {
  const [raw, setRaw] = useState<'rendered' | 'raw'>('rendered');
  const [viewerOpen, setViewerOpen] = useState(false);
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
          onChange={(mode) => {
            setRaw(mode);
            if (mode === 'raw' && !isEmpty) setViewerOpen(true);
          }}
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
          <div className="delegates__memory-raw-note">
            <span>Raw document content is shown in the code viewer.</span>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setViewerOpen(true)}>
              Open raw document
            </button>
          </div>
        ) : (
          <div className="delegates__readcol">{renderMarkdown(memory.content)}</div>
        )}
      </div>
      <CodeViewer
        open={viewerOpen}
        onClose={() => setViewerOpen(false)}
        title={label}
        kind="markdown"
        value={memory.content}
      />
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
  events,
  omniscient,
  onInspectCalls,
  onOpenTranscript,
}: DelegatesPanelProps) {
  const [query, setQuery] = useState('');
  const [narrow, setNarrow] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia(NARROW_QUERY).matches : false,
  );
  const [rosterOpen, setRosterOpen] = useState(false);

  // Track the responsive breakpoint so the roster moves into the overlay below 1200 px.
  useEffect(() => {
    const matchMedia = window.matchMedia(NARROW_QUERY);
    const onChange = (event: MediaQueryListEvent) => setNarrow(event.matches);
    matchMedia.addEventListener('change', onChange);
    setNarrow(matchMedia.matches);
    return () => matchMedia.removeEventListener('change', onChange);
  }, []);
  useEffect(() => {
    setRosterOpen(false);
  }, [narrow]);

  const selected = delegates.find((delegate) => delegate.id === selectedId);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q === '') return delegates;
    return delegates.filter(
      (delegate) =>
        delegate.country.toLowerCase().includes(q) || delegate.id.toLowerCase().includes(q),
    );
  }, [delegates, query]);

  const rosterRows = filtered.map((delegate) => ({
    delegate,
    status: delegateStatus(delegate, run, state, invocations),
    calls: invocations.filter((item) => item.delegate_id === delegate.id).length,
  }));

  // Selected-delegate detail data (computed once per selection when shown).
  const detail = useMemo(() => {
    if (!selected) return undefined;
    const mine = invocations.filter((item) => item.delegate_id === selected.id);
    const reading = latestReadingFor(selected.id, context);
    const status = delegateStatus(selected, run, state, invocations);
    const last = mine.at(-1);
    const own = events.filter((item) => item.actorId === selected.id);
    const lastEvent = own.at(-1);
    const step = lastEvent ? stepFromId(lastEvent.id) : undefined;
    const tokens = reading?.estimatedTokens ?? 0;
    return { mine, reading, status, last, step, tokens, publicActions: own.length };
  }, [selected, invocations, context, run, state, events]);

  const overviewItems: DefItem[] = (() => {
    if (!selected || !detail) return [];
    const items: DefItem[] = [
      { term: 'Delegate ID', detail: selected.id.length <= 18 ? selected.id : `${selected.id.slice(0, 11)}…${selected.id.slice(-5)}`, mono: true, copy: selected.id },
      { term: 'Seat', detail: String(selected.rosterPosition).padStart(2, '0'), mono: true },
      { term: 'Status', detail: detail.status },
      { term: 'Speaking count', detail: selected.speakingCount, mono: true },
    ];
    if (omniscient) {
      items.push({
        term: 'Context state',
        detail: detail.reading ? title(detail.reading.level) : '—',
      });
      if (detail.last) {
        items.push({
          term: 'Last committed action',
          detail: `${humanReason(detail.last.reason)} · ${title(detail.last.status)}`,
        });
      }
    }
    return items;
  })();

  const recentCalls = omniscient && detail ? detail.mine.slice(-2) : [];

  // Public View shows Overview only; private tabs are removed entirely (directive §10.4).
  const tabs: LocalTab[] = omniscient
    ? [
        { id: 'overview', label: 'Overview' },
        { id: 'memory', label: 'Memory' },
        { id: 'context', label: 'Context' },
        { id: 'calls', label: 'Calls', count: detail ? detail.mine.length : 0 },
      ]
    : [{ id: 'overview', label: 'Overview' }];
  const [tab, setTab] = useState('overview');

  // Keep tab in-range when visibility switches between Omniscient and Public.
  useEffect(() => {
    const valid = omniscient
      ? tab === 'overview' || tab === 'memory' || tab === 'context' || tab === 'calls'
      : tab === 'overview';
    if (!valid) setTab('overview');
  }, [omniscient, tab]);

  const selectDelegate = (id: string) => {
    setRosterOpen(false);
    onSelect(id);
  };

  const metrics =
    selected && detail ? (
      omniscient ? (
        <>
          <Metric label="Speeches" value={selected.speakingCount} />
          <Metric label="Calls" value={detail.mine.length} />
          <Metric
            label="Context tokens"
            value={detail.reading ? `${detail.tokens.toLocaleString()} / ${CONTEXT_CEILING.toLocaleString()}` : '—'}
            {...(detail.reading && WARNING_LEVELS[detail.reading.level] === true ? { tone: 'warning' as const } : {})}
          />
          <Metric
            label="Utilization"
            value={detail.reading ? pctLabel(contextPct(detail.tokens)) : '—'}
            {...(detail.reading && WARNING_LEVELS[detail.reading.level] === true ? { tone: 'warning' as const } : {})}
          />
        </>
      ) : (
        <>
          <Metric label="Speeches" value={selected.speakingCount} />
          <Metric label="Public actions" value={detail.publicActions} />
          <Metric label="Status" value={detail.status} />
        </>
      )
    ) : null;

  return (
    <section className="delegates" aria-label="Delegates">
      <div className="delegates-layout">
        {!narrow ? (
          <aside className="delegates__roster" aria-label="Delegate roster">
            <RosterPane
              rows={rosterRows}
              query={query}
              onQuery={setQuery}
              selectedId={selectedId}
              omniscient={omniscient}
              onSelect={onSelect}
            />
          </aside>
        ) : null}
        <div className="delegates__detail" aria-live="polite">
          {narrow ? (
            <div className="delegates__roster-bar">
              <button type="button" className="btn btn--sm" onClick={() => setRosterOpen(true)}>
                <Users size={14} />
                Delegates
              </button>
              {selected ? (
                <span className="delegates__roster-selection">
                  {selected.country} · Seat {String(selected.rosterPosition).padStart(2, '0')}
                </span>
              ) : null}
            </div>
          ) : null}
          {selected && detail ? (
            <>
              <header className="delegates__head">
                <div className="delegates__head-line">
                  <h2>{selected.country}</h2>
                  <StatusIndicator tone={statusTone(detail.status)} label={detail.status} />
                  <span className="delegates__seat mono">
                    Seat {String(selected.rosterPosition).padStart(2, '0')}
                  </span>
                </div>
                <div className="metric-strip">{metrics}</div>
              </header>

              {!omniscient ? (
                <InlineNotice title="Public View">
                  Private memory, context telemetry, and provider calls are not loaded in this mode.
                </InlineNotice>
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
                    {detail.step !== undefined && onOpenTranscript ? (
                      <p className="delegates__transcript-link">
                        <a
                          href="#transcript"
                          onClick={(event) => {
                            event.preventDefault();
                            onOpenTranscript(detail.step);
                          }}
                        >
                          View transcript entry
                        </a>{' '}
                        at Step {detail.step}.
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

                {omniscient && tab === 'calls' ? (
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
                text={
                  omniscient
                    ? 'Choose a delegate from the roster to inspect their activity, memory, and calls.'
                    : 'Choose a delegate from the roster to inspect their activity and public record.'
                }
              />
            </div>
          )}
        </div>
      </div>
      {narrow ? (
        <SideSheet open={rosterOpen} onClose={() => setRosterOpen(false)} title="Delegates" width={280} maxWidth={280}>
          <RosterPane
            rows={rosterRows}
            query={query}
            onQuery={setQuery}
            selectedId={selectedId}
            omniscient={omniscient}
            onSelect={selectDelegate}
          />
        </SideSheet>
      ) : null}
    </section>
  );
}
