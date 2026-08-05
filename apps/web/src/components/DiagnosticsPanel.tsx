import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle, ArrowRight, ChevronLeft, ChevronRight, Database, FileJson, Radio, ShieldCheck, X,
} from 'lucide-react';
import {
  CONTEXT_CEILING,
  contextPct,
  humanReason,
  phaseLabel,
  prettyJson,
  statusTone,
  title,
} from '../present.js';
import { compactId, formatTime, request } from '../lib.js';
import type {
  ContextReading,
  Delegate,
  DiagTab,
  ExportArtifact,
  IntegrityReport,
  Invocation,
  InvocationTrace,
  ProceduralState,
  ProviderMessage,
  ResolutionStep,
  Run,
  ToolCallRecord,
  TraceEvent,
} from '../types.js';
import {
  CloseButton,
  CodeViewer,
  DefinitionList,
  EmptyState,
  Metric,
  Section,
  SkeletonRows,
  StatusIndicator,
  Surface,
  Tabs,
  Toolbar,
  UtilizationBar,
  VirtualList,
  type DefItem,
} from './primitives.js';
import '../styles/diagnostics.css';

export type DiagnosticsPanelProps = {
  tab: DiagTab;
  onTab: (tab: DiagTab) => void;
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  context: ContextReading[];
  invocations: Invocation[];
  traces: InvocationTrace[];
  calls: ProviderMessage[];
  toolCalls: ToolCallRecord[];
  events: TraceEvent[];
  steps: ResolutionStep[];
  historicalStep?: number | undefined;
  selectedStep?: ResolutionStep | undefined;
  live: boolean;
  displayedStep: number;
  omniscient: boolean;
  onStep: (step: number) => void;
  onSelectDelegate: (id: string) => void;
};

type Viewer = { open: boolean; title: string; kind?: string; value: string };

const DIAG_TABS = [
  { id: 'state', label: 'State' },
  { id: 'context', label: 'Context' },
  { id: 'calls', label: 'Calls' },
  { id: 'integrity', label: 'Integrity' },
];

const PROVIDER_NOTE = 'Provider telemetry — not authoritative procedure';

const LEVEL_TONE: Record<string, 'warning' | 'danger' | 'neutral'> = {
  hard_stop: 'danger',
  compact: 'warning',
  warning: 'warning',
};

/** Human label for a delegate id, falling back to a compact internal id. */
function delegateName(id: string, delegates: Delegate[]): string {
  return delegates.find((delegate) => delegate.id === id)?.country ?? compactId(id);
}

export function DiagnosticsPanel(props: DiagnosticsPanelProps) {
  const { tab, onTab } = props;
  const [viewer, setViewer] = useState<Viewer>({ open: false, title: '', value: '' });
  const openViewer = (title: string, kind: string | undefined, value: string) =>
    setViewer({ open: true, title, value, ...(kind !== undefined ? { kind } : {}) });

  return (
    <section className="dest-scroll diagnostics" aria-label="Diagnostics">
      <Tabs tabs={DIAG_TABS} active={tab} onChange={(id) => onTab(id as DiagTab)} ariaLabel="Diagnostics sections" />
      {tab === 'state' ? (
        <StateTab
          run={props.run}
          state={props.state}
          delegates={props.delegates}
          events={props.events}
          context={props.context}
          steps={props.steps}
          historicalStep={props.historicalStep}
          displayedStep={props.displayedStep}
          openViewer={openViewer}
        />
      ) : tab === 'context' ? (
        <ContextTab
          run={props.run}
          delegates={props.delegates}
          context={props.context}
          events={props.events}
          omniscient={props.omniscient}
          onSelectDelegate={props.onSelectDelegate}
          onInspectCalls={() => onTab('calls')}
        />
      ) : tab === 'calls' ? (
        <CallsTab
          delegates={props.delegates}
          traces={props.traces}
          calls={props.calls}
          toolCalls={props.toolCalls}
          omniscient={props.omniscient}
          onStep={props.onStep}
          openViewer={openViewer}
        />
      ) : (
        <IntegrityTab run={props.run} />
      )}

      <CodeViewer
        open={viewer.open}
        onClose={() => setViewer((v) => ({ ...v, open: false }))}
        title={viewer.title}
        {...(viewer.kind !== undefined ? { kind: viewer.kind } : {})}
        value={viewer.value}
      />
    </section>
  );
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

type DeltaField = { label: string; render: (s: ProceduralState, delegates: Delegate[]) => string };

const DELTA_FIELDS: DeltaField[] = [
  {
    label: 'Caucus topic',
    render: (s) => s.selectedMotion?.topic ?? '—',
  },
  {
    label: 'Current speaker',
    render: (s, delegates) => (s.currentSpeaker ? delegateName(s.currentSpeaker, delegates) : '—'),
  },
  {
    label: 'Caucus remaining (s)',
    render: (s) => (s.caucusRemaining === undefined ? '—' : String(s.caucusRemaining)),
  },
  {
    label: 'Motion cursor',
    render: (s) => (s.motionCursor === undefined ? '—' : String(s.motionCursor)),
  },
  {
    label: 'Prepared delegates',
    render: (s) => String(s.prepared?.length ?? 0),
  },
  {
    label: 'Ordered motions',
    render: (s) => String(s.orderedMotionIds?.length ?? 0),
  },
  {
    label: 'Selected motion id',
    render: (s) => (s.selectedMotion?.id ? compactId(s.selectedMotion.id) : '—'),
  },
  {
    label: 'Pending point',
    render: (s) => s.pendingPoint?.pointType ?? '—',
  },
];

function StateTab(props: {
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  events: TraceEvent[];
  context: ContextReading[];
  steps: ResolutionStep[];
  historicalStep?: number | undefined;
  displayedStep: number;
  openViewer: (title: string, kind: string | undefined, value: string) => void;
}) {
  const { run, state, delegates, events, context, historicalStep, displayedStep } = props;

  const runItems: DefItem[] = [
    {
      term: 'Status',
      detail: run ? <StatusIndicator tone={statusTone(run.status)} label={title(run.status)} /> : '—',
    },
    { term: 'Operational state', detail: run?.status ?? '—', mono: true },
    { term: 'Committed step', detail: run?.stepSeq ?? '—', mono: true },
    { term: 'Execution mode', detail: run?.mode ? title(run.mode) : '—', mono: true },
  ];

  const procedureItems: DefItem[] = [
    {
      term: 'Phase',
      detail: (
        <span className="diag-inline">
          <span>{phaseLabel(run?.phase) || '—'}</span>
          {run?.phase ? <span className="diag-sub mono">{run.phase}</span> : null}
        </span>
      ),
    },
  ];
  if (state?.selectedMotion) {
    procedureItems.push({ term: 'Caucus topic', detail: state.selectedMotion.topic || '—' });
    procedureItems.push({ term: 'Total duration', detail: `${state.selectedMotion.totalSeconds} s`, mono: true });
    procedureItems.push({ term: 'Speaker time', detail: `${state.selectedMotion.speakerSeconds} s`, mono: true });
  }
  if (state?.currentSpeaker) {
    procedureItems.push({
      term: 'Current speaker',
      detail: delegateName(state.currentSpeaker, delegates),
    });
  }

  const motionItems: DefItem[] = [];
  if (state?.selectedMotion) {
    motionItems.push({ term: 'Motion ID', detail: compactId(state.selectedMotion.id), mono: true, copy: state.selectedMotion.id });
    motionItems.push({ term: 'Topic', detail: state.selectedMotion.topic || '—' });
    motionItems.push({ term: 'Total time', detail: `${state.selectedMotion.totalSeconds} s`, mono: true });
    motionItems.push({ term: 'Speaker time', detail: `${state.selectedMotion.speakerSeconds} s`, mono: true });
    motionItems.push({ term: 'Chair fallback', detail: state.selectedMotion.fallback ? 'Yes (deterministic)' : 'No', mono: true });
  }
  if (state?.orderedMotionIds?.length || state?.motionIds?.length) {
    const ids = state.orderedMotionIds?.length ? state.orderedMotionIds : state.motionIds;
    motionItems.push({ term: 'Ordered motions', detail: `#${ids?.length ?? 0}`, mono: true });
    motionItems.push({
      term: 'Motion cursor',
      detail: state.motionCursor === undefined ? '—' : String(state.motionCursor),
      mono: true,
    });
  }

  const speakerItems: DefItem[] = [
    {
      term: 'Current speaker',
      detail: state?.currentSpeaker ? delegateName(state.currentSpeaker, delegates) : '—',
    },
    {
      term: 'Prior speaker',
      detail: state?.priorSpeaker ? delegateName(state.priorSpeaker, delegates) : '—',
    },
    {
      term: 'Caucus remaining',
      detail: state?.caucusRemaining === undefined ? '—' : `${state.caucusRemaining} s`,
      mono: true,
    },
  ];

  const selectionItems: DefItem[] = [
    {
      term: 'Prepared delegates',
      detail: `${state?.prepared?.length ?? 0} of ${delegates.length}`,
      mono: true,
    },
    {
      term: 'Selected motion',
      detail: state?.selectedMotion ? compactId(state.selectedMotion.id) : '—',
      mono: true,
      ...(state?.selectedMotion ? { copy: state.selectedMotion.id } : {}),
    },
    {
      term: 'Deterministic fallback',
      detail: state?.selectedMotion?.fallback ? 'Yes' : 'No',
      mono: true,
    },
  ];

  const warningItems: DefItem[] = [];
  const nearWarning = context.filter((reading) => reading.level !== 'normal').length;
  const compactions = context.filter((reading) => reading.level === 'compact' || reading.level === 'hard_stop').length;
  const proceduralWarnings = events.filter((event) =>
    /(rejected|absence|cutoff|failed|invalid)/i.test(`${event.type} ${event.content}`),
  ).length;
  warningItems.push({
    term: 'Sessions near warning',
    detail: <span className={nearWarning > 0 ? 'diag-warn-text' : undefined}>{nearWarning}</span>,
    mono: true,
  });
  warningItems.push({
    term: 'Compactions',
    detail: <span className={compactions > 0 ? 'diag-warn-text' : undefined}>{compactions}</span>,
    mono: true,
  });
  warningItems.push({
    term: 'Procedural warnings',
    detail: <span className={proceduralWarnings > 0 ? 'diag-danger-text' : undefined}>{proceduralWarnings}</span>,
    mono: true,
  });

  const pending = state?.pendingPoint;

  return (
    <div className="diag-state">
      <div className="diag-groups">
        <Surface className="diag-group">
          <h3 className="diag-group__title">Run</h3>
          <DefinitionList items={runItems} />
        </Surface>
        <Surface className="diag-group">
          <h3 className="diag-group__title">Procedure</h3>
          <DefinitionList items={procedureItems} />
        </Surface>
        {motionItems.length > 0 ? (
          <Surface className="diag-group">
            <h3 className="diag-group__title">Active motion / ballot</h3>
            <DefinitionList items={motionItems} />
          </Surface>
        ) : null}
        <Surface className="diag-group">
          <h3 className="diag-group__title">Speaker &amp; caucus</h3>
          <DefinitionList items={speakerItems} />
        </Surface>
        <Surface className="diag-group">
          <h3 className="diag-group__title">Deterministic selection</h3>
          <DefinitionList items={selectionItems} />
        </Surface>
        <Surface className="diag-group">
          <h3 className="diag-group__title">Warnings / failures</h3>
          <DefinitionList items={warningItems} />
          {pending ? <PendingPoint pending={pending} delegates={delegates} /> : null}
        </Surface>
      </div>

      <div className="diag-groups__raw">
        <Section
          title="Raw state"
          description="The exact committed procedural state for this view."
        >
          <button
            type="button"
            className="btn btn--sm diag-raw-btn"
            onClick={() => props.openViewer('Raw state', `Step ${displayedStep}`, JSON.stringify(state ?? {}, null, 2))}
          >
            Open raw state
          </button>
        </Section>
      </div>

      <HistoricalDelta
        run={run}
        state={state}
        delegates={delegates}
        historicalStep={historicalStep}
        openViewer={props.openViewer}
      />
    </div>
  );
}

function PendingPoint(props: { pending: { eventId: string; delegateId: string; target: string; pointType: string; content: string }; delegates: Delegate[] }) {
  const { pending, delegates } = props;
  return (
    <Section title="Pending point">
      <DefinitionList
        items={[
          { term: 'Point type', detail: title(pending.pointType) },
          { term: 'Delegate', detail: delegateName(pending.delegateId, delegates) },
          { term: 'Target', detail: pending.target || '—' },
          { term: 'Content', detail: pending.content || '—' },
        ]}
      />
    </Section>
  );
}

function HistoricalDelta(props: {
  run?: Run | undefined;
  state?: ProceduralState | undefined;
  delegates: Delegate[];
  historicalStep?: number | undefined;
  openViewer: (title: string, kind: string | undefined, value: string) => void;
}) {
  const { run, state, delegates, historicalStep } = props;

  // The "previous committed step" against which the displayed historical state
  // is compared.
  const prevStep = historicalStep !== undefined && historicalStep >= 2 ? historicalStep - 1 : null;
  const prevQuery = useQuery({
    queryKey: ['state', run?.id, prevStep],
    queryFn: () => request<ProceduralState>(`/api/v1/runs/${run?.id}/state?stepSeq=${prevStep}`),
    enabled: Boolean(run?.id && prevStep !== null),
  });

  const changed = useMemo(() => {
    if (!prevQuery.data || !state) return null;
    const rows: Array<{ label: string; before: string; after: string }> = [];
    for (const field of DELTA_FIELDS) {
      const before = field.render(prevQuery.data, delegates);
      const after = field.render(state, delegates);
      if (before !== after) rows.push({ label: field.label, before, after });
    }
    return rows;
  }, [prevQuery.data, state, delegates]);

  if (historicalStep === undefined) {
    return null;
  }

  const unavailable = prevStep === null ? 'first' : prevQuery.isError ? 'error' : !prevQuery.data ? 'missing' : null;

  return (
    <Section
      title="Delta from previous committed step"
      {...(prevStep !== null ? { description: `Comparing committed step ${prevStep} → step ${historicalStep}.` } : {})}
      {...(prevStep !== null && prevQuery.data
        ? {
            trailing: (
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => props.openViewer('Previous state', `Step ${prevStep}`, JSON.stringify(prevQuery.data, null, 2))}
              >
                View previous raw state
              </button>
            ),
          }
        : {})}
    >
      {unavailable === 'first' ? (
        <EmptyState
          icon={<AlertTriangle size={18} />}
          title="Delta unavailable"
          text="This is the first committed step; there is no prior state to diff against."
        />
      ) : unavailable !== null ? (
        <EmptyState
          icon={<AlertTriangle size={18} />}
          title="Delta unavailable"
          text="The backend does not provide enough information for a field-level delta at this step."
        />
      ) : !changed ? (
        <SkeletonRows rows={3} narrow />
      ) : changed.length === 0 ? (
        <EmptyState
          title="No field-level changes"
          text="The committed state is identical to the previous step across the curated fields."
        />
      ) : (
        <div className="diag-delta">
          {changed.map((row) => (
            <div className="diag-delta__row" key={row.label}>
              <span className="diag-delta__label">{row.label}</span>
              <span className="diag-delta__change">
                <span className="diag-delta__value--old">{row.before}</span>
                <ArrowRight size={13} className="diag-delta__arrow" aria-hidden="true" />
                <span>{row.after}</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

function ContextTab(props: {
  run?: Run | undefined;
  delegates: Delegate[];
  context: ContextReading[];
  events: TraceEvent[];
  omniscient: boolean;
  onSelectDelegate: (id: string) => void;
  onInspectCalls: () => void;
}) {
  const { run, delegates, context, events, omniscient, onSelectDelegate, onInspectCalls } = props;

  if (!omniscient) {
    return (
      <EmptyState
        icon={<Database size={18} />}
        title="Available in Omniscient Debug"
        text="Context utilization telemetry is private and appears once you switch to the Omniscient Debug view."
      />
    );
  }

  if (context.length === 0) {
    return <EmptyState icon={<Database size={18} />} title="No context readings." text="Context counts appear after the first provider call." />;
  }

  // Latest reading per delegate plus per-delegate compaction counts derived
  // from session.compacted events.
  const latestByDelegate = new Map<string, ContextReading>();
  for (const reading of context) latestByDelegate.set(reading.delegateId, reading);
  const compactionByDelegate = new Map<string, number>();
  const compactionEvents = events.filter((event) => event.type === 'session.compacted');
  for (const event of compactionEvents) {
    const id = event.actorId ?? '';
    compactionByDelegate.set(id, (compactionByDelegate.get(id) ?? 0) + 1);
  }

  const highest = [...latestByDelegate.values()].sort((a, b) => b.estimatedTokens - a.estimatedTokens)[0];
  const nearWarning = [...latestByDelegate.values()].filter((reading) => reading.level !== 'normal').length;
  const compactionTotal = context.filter((reading) => reading.level === 'compact' || reading.level === 'hard_stop').length;
  const estimatedCount = context.filter((reading) => Boolean(reading.estimated)).length;
  const highestPct = highest ? contextPct(highest.estimatedTokens) : 0;

  const rows = delegates.flatMap((delegate) => {
    const reading = latestByDelegate.get(delegate.id);
    return reading ? [{ delegate, reading }] : [];
  });
  rows.sort((a, b) => b.reading.estimatedTokens - a.reading.estimatedTokens);

  return (
    <div className="diag-context">
      <div className="diag-context__summary">
        <Metric
          label="Highest utilization"
          value={`${highestPct.toFixed(1)}%`}
          {...(highest ? { tone: LEVEL_TONE[highest.level] ?? 'neutral' } : {})}
        />
        <Metric label="Warnings" value={nearWarning} {...(nearWarning > 0 ? { tone: 'warning' } : {})} />
        <Metric label="Compactions" value={compactionTotal} {...(compactionTotal > 0 ? { tone: 'warning' } : {})} />
        <Metric label="Estimated" value={`${estimatedCount} of ${context.length} readings`} />
      </div>

      <div className="diag-context__table">
        <table className="data-table data-table--dense">
          <thead>
            <tr>
              <th>Delegate</th>
              <th>Tokens</th>
              <th>Utilization</th>
              <th>Threshold state</th>
              <th>Session generation</th>
              <th>Compactions</th>
              <th>Count quality</th>
              <th>Last updated</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ delegate, reading }) => {
              const pct = contextPct(reading.estimatedTokens);
              const compactions = compactionByDelegate.get(delegate.id) ?? 0;
              const warning = reading.level !== 'normal';
              return (
                <tr
                  key={delegate.id}
                  tabIndex={0}
                  className={warning ? 'diag-warn-row' : undefined}
                  onClick={() => onSelectDelegate(delegate.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      onSelectDelegate(delegate.id);
                    }
                  }}
                >
                  <td>{delegate.country}</td>
                  <td className="mono">{reading.estimatedTokens.toLocaleString()}</td>
                  <td>
                    <div className="diag-util-cell">
                      <div className="diag-util-cell__nums">
                        <span className="mono">{reading.estimatedTokens.toLocaleString()} / {CONTEXT_CEILING.toLocaleString()}</span>
                        <span className="diag-util-cell__pct">{pct.toFixed(1)}%</span>
                      </div>
                      <UtilizationBar pct={pct} level={reading.level} />
                    </div>
                  </td>
                  <td>
                    <span className="diag-tone-cell">
                      <StatusIndicator tone={LEVEL_TONE[reading.level] ?? 'neutral'} label={title(reading.level)} />
                    </span>
                  </td>
                  <td className="mono">{compactions + 1}</td>
                  <td className="mono">{compactions}</td>
                  <td>
                    <span className="diag-count-quality">
                      <StatusIndicator tone={reading.estimated ? 'warning' : 'success'} label={reading.estimated ? 'Estimated' : 'Exact'} />
                    </span>
                  </td>
                  <td>{formatTime(reading.createdAt)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="diag-hint">
        Counts are {estimatedCount === context.length ? 'all estimated' : estimatedCount > 0 ? 'partly estimated' : 'exact'}.
        Thresholds: 70% watch · 80% compact · 90% hard stop relative to a {CONTEXT_CEILING.toLocaleString()}-token ceiling.
        Click a row to open the delegate roster.
      </p>

      {compactionEvents.length > 0 ? (
        <Section
          title="Compaction history"
          description="Conference sessions rebuilt after their context reached compact / hard-stop utilization."
        >
          <div className="diag-compactions">
            {compactionEvents.map((event) => {
                const payload = event.payload as { fromGeneration?: string; briefLength?: number } | undefined;
                return (
                  <div className="diag-compaction" key={event.id}>
                    <span className="diag-compaction__id">
                      <b>{delegateName(event.actorId ?? '', delegates)}</b>
                      <span className="diag-sub mono"> · {compactId(event.id)}</span>
                    </span>
                    <span className="mono diag-sub" title={payload?.fromGeneration ?? undefined}>
                      gen {payload?.fromGeneration ? compactId(payload.fromGeneration) : '—'}
                    </span>
                    <span className="diag-sub">{payload?.briefLength !== undefined ? `${payload.briefLength} cp brief` : '—'}</span>
                    <span className="diag-sub">{formatTime(event.createdAt)}</span>
                    <StatusIndicator tone="success" label="completed" />
                    <button
                      type="button"
                      className="btn btn--sm"
                      onClick={() => onInspectCalls()}
                      title={`Show calls for ${delegateName(event.actorId ?? '', delegates)}`}
                      disabled={!run}
                    >
                      View calls
                    </button>
                  </div>
                );
              })}
          </div>
        </Section>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Calls (master-detail)
// ---------------------------------------------------------------------------

function CallsTab(props: {
  delegates: Delegate[];
  traces: InvocationTrace[];
  calls: ProviderMessage[];
  toolCalls: ToolCallRecord[];
  omniscient: boolean;
  onStep: (step: number) => void;
  openViewer: (title: string, kind: string | undefined, value: string) => void;
}) {
  const { delegates, traces, calls, toolCalls, omniscient, onStep, openViewer } = props;
  const [delegateFilter, setDelegateFilter] = useState('');
  const [reasonFilter, setReasonFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [hasTools, setHasTools] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);

  const reasons = useMemo(
    () => Array.from(new Set(traces.map((trace) => trace.reason))).sort(),
    [traces],
  );
  const statuses = useMemo(
    () => Array.from(new Set(traces.map((trace) => trace.status))).sort(),
    [traces],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return traces
      .filter((trace) => {
        if (delegateFilter && trace.delegateId !== delegateFilter) return false;
        if (reasonFilter && trace.reason !== reasonFilter) return false;
        if (statusFilter && trace.status !== statusFilter) return false;
        if (hasTools && trace.toolCalls.length === 0) return false;
        if (needle) {
          const haystack = `${delegateName(trace.delegateId, delegates)} ${humanReason(trace.reason)} ${trace.stage} ${trace.invocationId} ${trace.status}`.toLowerCase();
          if (!haystack.includes(needle)) return false;
        }
        return true;
      })
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  }, [traces, delegateFilter, reasonFilter, statusFilter, hasTools, query, delegates]);

  const selected = selectedId ? traces.find((trace) => trace.invocationId === selectedId) : undefined;
  const activeFilterCount =
    (delegateFilter ? 1 : 0) + (reasonFilter ? 1 : 0) + (statusFilter ? 1 : 0) + (hasTools ? 1 : 0) + (query.trim() ? 1 : 0);

  const chips: Array<{ label: string; onClear: () => void }> = [];
  if (delegateFilter) chips.push({ label: delegateName(delegateFilter, delegates), onClear: () => setDelegateFilter('') });
  if (reasonFilter) chips.push({ label: humanReason(reasonFilter), onClear: () => setReasonFilter('') });
  if (statusFilter) chips.push({ label: title(statusFilter), onClear: () => setStatusFilter('') });
  if (hasTools) chips.push({ label: 'Has tools', onClear: () => setHasTools(false) });
  if (query.trim()) chips.push({ label: `"${query.trim()}"`, onClear: () => setQuery('') });

  if (!omniscient) {
    return (
      <EmptyState
        icon={<Radio size={18} />}
        title="Available in Omniscient Debug"
        text="Provider invocation detail and reasoning are private and appear once you switch to the Omniscient Debug view."
      />
    );
  }

  return (
    <div className={`diag-calls${selected ? ' has-selection' : ''}`}>
      <div className="diag-calls__list">
        <Toolbar>
          <div className="diag-calls__filters">
            <label>
              Delegate
              <select value={delegateFilter} onChange={(event) => setDelegateFilter(event.target.value)} aria-label="Filter by delegate">
                <option value="">All</option>
                {delegates.map((delegate) => (
                  <option key={delegate.id} value={delegate.id}>{delegate.country}</option>
                ))}
              </select>
            </label>
            <label>
              Reason
              <select value={reasonFilter} onChange={(event) => setReasonFilter(event.target.value)} aria-label="Filter by reason">
                <option value="">All</option>
                {reasons.map((reason) => (
                  <option key={reason} value={reason}>{humanReason(reason)}</option>
                ))}
              </select>
            </label>
            <label>
              Status
              <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} aria-label="Filter by status">
                <option value="">All</option>
                {statuses.map((status) => (
                  <option key={status} value={status}>{title(status)}</option>
                ))}
              </select>
            </label>
            <label className="diag-check">
              <input type="checkbox" checked={hasTools} onChange={(event) => setHasTools(event.target.checked)} />
              Has tools
            </label>
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search calls…"
              aria-label="Search calls"
            />
          </div>
        </Toolbar>
        {chips.length > 0 ? (
          <div className="diag-chips">
            {chips.map((chip) => (
              <span className="diag-chip" key={chip.label}>
                {chip.label}
                <button type="button" aria-label={`Clear filter ${chip.label}`} onClick={chip.onClear}><X size={12} /></button>
              </span>
            ))}
            {activeFilterCount > 1 ? (
              <button
                type="button"
                className="btn btn--sm diag-chip"
                onClick={() => {
                  setDelegateFilter(''); setReasonFilter(''); setStatusFilter(''); setHasTools(false); setQuery('');
                }}
              >
                Clear all
              </button>
            ) : null}
          </div>
        ) : null}
        {filtered.length === 0 ? (
          <EmptyState
            icon={<Radio size={18} />}
            title={traces.length === 0 ? 'No provider invocations are committed.' : 'No calls match the filters.'}
            text={
              traces.length === 0
                ? 'Calls appear once the run executes.'
                : 'Adjust or clear the filters to show more provider calls.'
            }
          />
        ) : (
          <VirtualList
            rows={filtered}
            rowHeight={52}
            renderRow={(trace) => {
              const usage = trace.messages
                .map((message) => message.usage)
                .find((item) => item.inputTokens !== null || item.outputTokens !== null) ?? null;
              return (
                <button
                  type="button"
                  className={`diag-call-row${trace.invocationId === selectedId ? ' is-selected' : ''}`}
                  onClick={() => setSelectedId(trace.invocationId)}
                >
                  <StatusIndicator tone={statusTone(trace.status)} label={title(trace.status)} />
                  <span className="diag-call-row__who">
                    <span className="diag-call-row__country">{delegateName(trace.delegateId, delegates)}</span>
                    <span className="diag-call-row__why">{humanReason(trace.reason)}</span>
                  </span>
                  <span className="diag-call-row__meta">
                    {trace.stepSeq !== null ? <span className="mono">Step {trace.stepSeq}</span> : null}
                    <span>{formatTime(trace.createdAt)}</span>
                    <span>{trace.summary.messageCount} msg · {trace.summary.toolCallCount} tools</span>
                    {usage
                      ? (
                        <span className="diag-call-row__tokens mono">
                          {usage.inputTokens ?? '?'}/{usage.outputTokens ?? '?'} tok
                          {usage.cachedTokens !== null ? ` · ${usage.cachedTokens} cached` : ''}
                        </span>
                      )
                      : null}
                  </span>
                </button>
              );
            }}
          />
        )}
      </div>

      {selected ? (
        <CallDetail
          key={selected.invocationId}
          trace={selected}
          delegates={delegates}
          calls={calls}
          onStep={onStep}
          openViewer={openViewer}
          onClose={() => setSelectedId(undefined)}
        />
      ) : (
        <div className="diag-calls__detail">
          <EmptyState
            icon={<FileJson size={18} />}
            title="Select a call"
            text="Choose a provider invocation to inspect its summary, messages, tools, and raw payload."
          />
        </div>
      )}
    </div>
  );
}

type CallTab = 'summary' | 'messages' | 'tools' | 'raw';

function CallDetail(props: {
  trace: InvocationTrace;
  delegates: Delegate[];
  calls: ProviderMessage[];
  onStep: (step: number) => void;
  openViewer: (title: string, kind: string | undefined, value: string) => void;
  onClose: () => void;
}) {
  const { trace, delegates, calls, onStep, openViewer, onClose } = props;
  const [tab, setTab] = useState<CallTab>('summary');
  const country = delegateName(trace.delegateId, delegates);

  const firstAssistant = trace.messages.find((message) => message.role === 'assistant');
  const usage = trace.messages
    .map((message) => message.usage)
    .find((item) => item.inputTokens !== null || item.outputTokens !== null) ?? null;
  const provMessages = useMemo(
    () => calls.filter((message) => message.invocation_id === trace.invocationId).sort((a, b) => (a.created_at < b.created_at ? -1 : 1)),
    [calls, trace.invocationId],
  );
  const tools = trace.toolCalls;

  // Pair each parsed message with its raw provider counterpart by role ordinal.
  const paired = useMemo(() => {
    const byRole = new Map<string, ProviderMessage[]>();
    for (const message of provMessages) {
      const list = byRole.get(message.role) ?? [];
      list.push(message);
      byRole.set(message.role, list);
    }
    const counts = new Map<string, number>();
    return trace.messages.map((message) => {
      const ordinal = (counts.get(message.role) ?? 0) + 1;
      counts.set(message.role, ordinal);
      const raw = (byRole.get(message.role) ?? [])[ordinal - 1];
      return { message, raw };
    });
  }, [trace.messages, provMessages]);

  const summaryItems: DefItem[] = [
    { term: 'Invocation', detail: compactId(trace.invocationId), mono: true, copy: trace.invocationId },
    { term: 'Status', detail: <StatusIndicator tone={statusTone(trace.status)} label={title(trace.status)} /> },
    { term: 'Reason', detail: humanReason(trace.reason) },
    { term: 'Stage', detail: title(trace.stage) },
    ...(trace.phase ? [{ term: 'Phase', detail: title(trace.phase), mono: true }] : []),
    ...(firstAssistant?.model ? [{ term: 'Model', detail: firstAssistant.model, mono: true }] : []),
    ...(firstAssistant?.finishReason ? [{ term: 'Finish reason', detail: firstAssistant.finishReason }] : []),
    { term: 'Created', detail: formatTime(trace.createdAt), mono: true },
    ...(usage
      ? [{ term: 'Tokens', detail: `${usage.inputTokens ?? '?'} in · ${usage.outputTokens ?? '?'} out${usage.cachedTokens !== null ? ` · ${usage.cachedTokens} cached` : ''}`, mono: true }]
      : []),
    ...(trace.context
      ? [{ term: 'Context estimate', detail: `${trace.context.estimatedTokens.toLocaleString()} tokens · ${trace.context.level}`, mono: true }]
      : []),
    ...(trace.stepSeq !== null
      ? [{
          term: 'Related step',
          detail: (
            <button type="button" className="btn btn--sm" onClick={() => onStep(trace.stepSeq as number)}>
              Step {trace.stepSeq} <ChevronRight size={13} />
            </button>
          ),
        }]
      : []),
    {
      term: 'Validation',
      detail: trace.summary.validated ? (
        <StatusIndicator tone="success" label="Validated" />
      ) : trace.summary.failed ? (
        <StatusIndicator tone="danger" label="Failed" />
      ) : trace.summary.messageCount > 0 ? (
        'Pending'
      ) : (
        '—'
      ),
    },
    { term: 'Messages', detail: String(trace.summary.messageCount), mono: true },
    { term: 'Tools', detail: String(trace.summary.toolCallCount), mono: true },
  ];

  const metaItems: DefItem[] = [
    { term: 'Invocation', detail: compactId(trace.invocationId), mono: true, copy: trace.invocationId },
    ...(firstAssistant?.model ? [{ term: 'Model', detail: firstAssistant.model, mono: true }] : []),
    ...(firstAssistant?.adapter ? [{ term: 'Adapter', detail: firstAssistant.adapter, mono: true }] : []),
    ...(firstAssistant?.providerRequestId ? [{ term: 'Provider request', detail: compactId(firstAssistant.providerRequestId), mono: true, copy: firstAssistant.providerRequestId }] : []),
    ...(firstAssistant?.finishReason ? [{ term: 'Finish reason', detail: firstAssistant.finishReason }] : []),
    ...(trace.promptTemplateVersion ? [{ term: 'Prompt template', detail: trace.promptTemplateVersion, mono: true }] : []),
    ...(trace.continuation !== null ? [{ term: 'Continuation', detail: `#${trace.continuation}`, mono: true }] : []),
    ...(trace.opportunityId ? [{ term: 'Opportunity', detail: compactId(trace.opportunityId), mono: true, copy: trace.opportunityId }] : []),
    ...(trace.allowedToolNames ? [{ term: 'Allowed tools', detail: trace.allowedToolNames.join(', ') }] : []),
  ];

  return (
    <div className="diag-calls__detail">
      <div className="diag-call-detail__head">
        <button type="button" className="btn btn--sm diag-call-detail__back" onClick={onClose}>
          <ChevronLeft size={14} /> Back
        </button>
        <h3>{country}</h3>
        <span className="diag-sub">{humanReason(trace.reason)}</span>
        {trace.stepSeq !== null ? <span className="diag-sub mono">Step {trace.stepSeq}</span> : null}
        <span className="diag-call-detail__close"><CloseButton onClick={onClose} label="Close call detail" /></span>
      </div>
      <div className="diag-call-detail__tabs">
        <Tabs
          tabs={[
            { id: 'summary', label: 'Summary' },
            { id: 'messages', label: 'Messages' },
            { id: 'tools', label: 'Tools' },
            { id: 'raw', label: 'Raw' },
          ]}
          active={tab}
          onChange={(id) => setTab(id as CallTab)}
          ariaLabel="Call detail sections"
        />
      </div>
      <div className="diag-call-detail__body">
        {tab === 'summary' ? (
          <div className="diag-call-detail__section">
            <DefinitionList items={summaryItems} />
          </div>
        ) : tab === 'messages' ? (
          <div className="diag-call-detail__section">
            {paired.length === 0 ? (
              <EmptyState
                icon={<FileJson size={18} />}
                title="No messages were recorded."
                text="This invocation produced no provider message content."
              />
            ) : (
              paired.map(({ message, raw }, index) => (
                <MessageCard
                  key={`${message.role}-${index}`}
                  message={message}
                  raw={raw}
                  openViewer={openViewer}
                />
              ))
            )}
          </div>
        ) : tab === 'tools' ? (
          <div className="diag-call-detail__section">
            {tools.length === 0 ? (
              <EmptyState
                icon={<Radio size={18} />}
                title="No tool calls were made."
                text="This invocation ran without invoking any tools."
              />
            ) : (
              tools.map((tool, index) => (
                <ToolCard key={tool.providerCallId || `tool-${index}`} tool={tool} openViewer={openViewer} />
              ))
            )}
          </div>
        ) : (
          <div className="diag-call-detail__section">
            <DefinitionList items={metaItems} columns={1} />
            <Section title="Raw payloads">
              {provMessages.length === 0 ? (
                <p className="diag-hint">No raw provider payloads were recorded for this invocation.</p>
              ) : (
                provMessages.map((message) => (
                  <div className="diag-msg" key={message.id}>
                    <div className="diag-msg__raw">
                      <button
                        type="button"
                        className="btn btn--sm"
                        disabled={!message.raw_request_json}
                        onClick={() => message.raw_request_json && openViewer('Provider request', compactId(message.id), prettyJson(message.raw_request_json))}
                      >
                        Raw request
                      </button>
                      <button
                        type="button"
                        className="btn btn--sm"
                        disabled={!message.raw_response_json}
                        onClick={() => message.raw_response_json && openViewer('Provider response', compactId(message.id), prettyJson(message.raw_response_json))}
                      >
                        Raw response
                      </button>
                    </div>
                  </div>
                ))
              )}
            </Section>
          </div>
        )}
      </div>
    </div>
  );
}

function MessageCard(props: {
  message: InvocationTrace['messages'][number];
  raw: ProviderMessage | undefined;
  openViewer: (title: string, kind: string | undefined, value: string) => void;
}) {
  const { message, raw, openViewer } = props;
  const [showReasoning, setShowReasoning] = useState(false);
  const content = message.content || message.reasoning || '';
  const empty = message.content === '';
  return (
    <div className="diag-msg">
      <div className="diag-msg__head">
        <span className="diag-role">{message.role}</span>
        <span className="diag-msg__order">#{message.messageOrder}</span>
        {message.model ? <span className="diag-sub mono">{message.model}</span> : null}
        {message.finishReason ? <span className="diag-sub">{title(message.finishReason)}</span> : null}
        <span className="diag-sub">{formatTime(message.createdAt)}</span>
      </div>
      {(message.content || message.content === '') ? (
        <div className={`diag-msg__content${empty ? ' diag-msg__content--empty' : ''}`}>
          {empty ? '(empty content)' : message.content}
        </div>
      ) : null}
      {message.reasoning ? (
        <div className="diag-reasoning">
          <button type="button" className="btn btn--sm" onClick={() => setShowReasoning((value) => !value)}>
            {showReasoning ? 'Hide' : 'Show'} reasoning
          </button>
          {showReasoning ? <div className="diag-reasoning__body">{message.reasoning}</div> : null}
          <p className="diag-reasoning__note">{PROVIDER_NOTE}</p>
        </div>
      ) : null}
      {raw && (raw.raw_request_json || raw.raw_response_json) ? (
        <div className="diag-msg__raw">
          <button
            type="button"
            className="btn btn--sm"
            disabled={!raw.raw_request_json}
            onClick={() => raw.raw_request_json && openViewer('Provider request', compactId(raw.id), prettyJson(raw.raw_request_json))}
          >
            Raw request
          </button>
          <button
            type="button"
            className="btn btn--sm"
            disabled={!raw.raw_response_json}
            onClick={() => raw.raw_response_json && openViewer('Provider response', compactId(raw.id), prettyJson(raw.raw_response_json))}
          >
            Raw response
          </button>
        </div>
      ) : null}
    </div>
  );
}

function ToolCard(props: {
  tool: InvocationTrace['toolCalls'][number];
  openViewer: (title: string, kind: string | undefined, value: string) => void;
}) {
  const { tool, openViewer } = props;
  const tone = tool.status === 'ok' ? 'success' : tool.status === 'running' ? 'active' : 'danger';
  const argsText = prettyJson(tool.arguments);
  const argsSnippet = argsText.length > 120 ? `${argsText.slice(0, 120)}…` : argsText;
  const resultText = tool.result !== undefined ? prettyJson(tool.result) : null;
  const resultSnippet = resultText !== null && resultText.length > 120 ? `${resultText.slice(0, 120)}…` : resultText;
  return (
    <div className="diag-tool">
      <div className="diag-tool__head">
        <StatusIndicator tone={tone} label={title(tool.status)} />
        <span className="diag-tool__name">{tool.name}</span>
        <span className="diag-sub">{formatTime(tool.createdAt)}</span>
      </div>
      <div className="diag-tool__summary">
        <strong>Arguments:</strong> {argsSnippet}
      </div>
      {resultText !== null ? (
        <div className="diag-tool__summary">
          <strong>Result:</strong> {resultSnippet}
        </div>
      ) : null}
      <div className="diag-tool__actions">
        <button
          type="button"
          className="btn btn--sm"
          onClick={() => openViewer('Tool arguments', tool.name, prettyJson(tool.arguments))}
        >
          Arguments
        </button>
        <button
          type="button"
          className="btn btn--sm"
          disabled={tool.result === undefined}
          onClick={() => tool.result !== undefined && openViewer('Tool result', tool.name, prettyJson(tool.result))}
        >
          Result
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Integrity
// ---------------------------------------------------------------------------

const CHECK_LABELS: Record<string, string> = {
  foreignKeys: 'Foreign key integrity',
  quickCheck: 'Database quick check',
  continuousSteps: 'Steps continuous (1..n)',
  continuousEvents: 'Events continuous (1..n)',
  continuousPublicEvents: 'Public events continuous',
  eventsHaveCommittedStep: 'Events reference committed steps',
  cursorsWithinTranscript: 'Session cursors within transcript',
  snapshotHashes: 'Snapshot hashes verified',
  sourceHashes: 'Source hashes verified',
  memoryRevisionHashes: 'Memory revision hashes verified',
  exportHashes: 'Export hashes verified',
};

function IntegrityTab(props: { run?: Run | undefined }) {
  const runId = props.run?.id;
  const report = useQuery({
    queryKey: ['integrity', runId],
    queryFn: () => request<IntegrityReport>(`/api/v1/runs/${runId}/integrity`),
    enabled: Boolean(runId),
  });
  const exports = useQuery({
    queryKey: ['exports', runId],
    queryFn: () => request<ExportArtifact[]>(`/api/v1/runs/${runId}/exports`),
    enabled: Boolean(runId),
  });

  if (!runId) {
    return <EmptyState icon={<ShieldCheck size={18} />} title="Open a run" text="Run integrity checks appear once a run is selected." />;
  }

  if (report.isLoading || exports.isLoading) return <SkeletonRows rows={6} />;
  if (report.isError || exports.isError) {
    return <EmptyState icon={<AlertTriangle size={18} />} title="Integrity report unavailable" text="The backend could not produce an integrity report for this run." />;
  }

  const result = report.data;
  const artifacts = exports.data ?? [];
  const checkEntries = result ? Object.entries(result.checks) : [];
  const lastAudit = props.run?.updatedAt;

  return (
    <div className="diag-integrity">
      <div className="diag-integrity__status">
        <StatusIndicator
          tone={result?.ok ? 'success' : 'danger'}
          label={result?.ok ? 'Healthy' : 'Issues found'}
          detail={`${checkEntries.filter(([, value]) => value).length} of ${checkEntries.length} checks passing`}
        />
      </div>

      <Surface>
        <Section title="Checks">
          {checkEntries.length === 0 ? (
            <EmptyState title="No checks were reported." text="The integrity report contains no per-check detail." />
          ) : (
            <div className="diag-check-list">
              {checkEntries.map(([key, value]) => (
                <div className="diag-check-row" key={key}>
                  <StatusIndicator tone={value ? 'success' : 'danger'} label={CHECK_LABELS[key] ?? title(key)} />
                  <span className="diag-check-row__detail mono">{value ? 'pass' : 'fail'}</span>
                </div>
              ))}
            </div>
          )}
        </Section>
      </Surface>

      <Surface>
        <DefinitionList
          items={[
            { term: 'Export artifacts', detail: String(artifacts.length), mono: true },
            { term: 'Last audit', detail: lastAudit ? formatTime(lastAudit) : '—' },
          ]}
        />
        {artifacts.length > 0 ? (
          <div className="diag-export-list">
            {artifacts.map((artifact) => (
              <div className="diag-export" key={artifact.id}>
                <span className="diag-export__path">{artifact.path}</span>
                <span className="diag-export__meta">
                  <span>{formatTime(artifact.createdAt)}</span>
                  <span className="mono">{compactId(artifact.contentHash)}</span>
                </span>
              </div>
            ))}
          </div>
        ) : null}
        <p className="diag-hint">
          Use the More menu → Export run to generate a new export archive. Exports are listed here after they are produced.
        </p>
      </Surface>
    </div>
  );
}
