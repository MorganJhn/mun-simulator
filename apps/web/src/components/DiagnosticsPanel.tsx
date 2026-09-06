import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AlertTriangle, ArrowRight, ChevronRight, Copy, Database, FileJson, Radio, ShieldCheck } from 'lucide-react';
import {
  CONTEXT_CEILING,
  contextPct,
  humanReason,
  phaseLabel,
  prettyJson,
  statusTone,
  title,
} from '../present.js';
import { compactId, copyText, formatTime } from '../lib.js';
import {
  antiEntropyPollInterval,
  usePrivateCalls,
  usePrivateContext,
  usePrivateTraces,
  useWorkspaceDelegates,
  useWorkspaceEvents,
  useWorkspaceState,
  useWorkspaceSteps,
} from '../api/workspace-queries.js';
import { useRunExports, useRunIntegrityReport } from '../api/runs-queries.js';
import type {
  ContextReading,
  Delegate,
  DiagTab,
  ExportArtifact,
  InvocationTrace,
  ProceduralState,
  ProviderMessage,
  ResolutionStep,
  Run,
  TraceEvent,
} from '../types.js';
import {
  CloseButton,
  CodeViewer,
  DataTable,
  DefinitionList,
  EmptyState,
  Metric,
  Section,
  SectionHeader,
  SideSheet,
  SkeletonRows,
  StatusIndicator,
  Surface,
  Tabs,
  UtilizationBar,
  VirtualList,
  type DefItem,
  type TableColumn,
} from './primitives.js';
import '../styles/diagnostics.css';

export type DiagnosticsPanelProps = {
  tab: DiagTab;
  onTab: (tab: DiagTab) => void;
  run?: Run | undefined;
  historicalStep?: number | undefined;
  displayedStep: number;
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

/** §perf: call-detail message virtualization — same useVirtualizer pattern
 * as the proceedings stream. Short message lists mount fully; long ones
 * mount viewport + overscan only. */
const DIAG_MSGS_FULL_MOUNT = 50;
const DIAG_MSGS_ESTIMATE_HEIGHT = 120;
const DIAG_MSGS_OVERSCAN = 8;

/** Matches a CSS media query and re-renders on changes. */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setMatches(media.matches);
    // Sync on attach: a viewport change during mount can land before the
    // listener is registered, and then no change event ever fires. Listen
    // to window resize as well: Chromium's emulated viewport commits can
    // drop the matchMedia change event while resize always fires.
    onChange();
    media.addEventListener('change', onChange);
    window.addEventListener('resize', onChange);
    return () => {
      media.removeEventListener('change', onChange);
      window.removeEventListener('resize', onChange);
    };
  }, [query]);
  return matches;
}

/** Human label for a delegate id, falling back to a compact internal id. */
function delegateName(id: string, delegates: Delegate[]): string {
  return delegates.find((delegate) => delegate.id === id)?.country ?? compactId(id);
}

export function DiagnosticsPanel(props: DiagnosticsPanelProps) {
  const { tab, onTab, run, historicalStep, displayedStep, onStep, onSelectDelegate } = props;
  const [viewer, setViewer] = useState<Viewer>({ open: false, title: '', value: '' });
  // §perf: stable identity so memoized MessageCard/ToolCard rows skip
  // re-renders when the panel re-renders for unrelated tab/filter state.
  const openViewer = useCallback((title: string, kind: string | undefined, value: string) =>
    setViewer({ open: true, title, value, ...(kind !== undefined ? { kind } : {}) }), []);

  // §audit PERF-13: audit datasets load per active diagnostics tab — the
  // default screen never fires them, and the deep integrity call stays
  // on-demand inside IntegrityTab. Every hook shares the workspace cache
  // (one key per family in api/query-keys.ts), so switching back to a tab is
  // instant.
  const runId = run?.id;
  const showState = tab === 'state';
  const showContext = tab === 'state' || tab === 'context';
  const showCalls = tab === 'calls';
  const stateQ = useWorkspaceState(showState ? runId : undefined, historicalStep, {
    // §15.5: live state polls by run status (10s running / 30s paused);
    // a historical step snapshot is immutable — never poll it.
    refetchInterval: historicalStep === undefined ? antiEntropyPollInterval(run?.status) : false,
  });
  const delegatesQ = useWorkspaceDelegates(runId);
  const eventsQ = useWorkspaceEvents(showState || showContext ? runId : undefined);
  const stepsQ = useWorkspaceSteps(showState ? runId : undefined);
  const contextQ = usePrivateContext(showContext ? runId : undefined);
  // §40: run-wide traces are confined to Diagnostics, which opts into the
  // 2s cadence explicitly (the default for usePrivateTraces is no polling).
  const tracesQ = usePrivateTraces(showCalls ? runId : undefined, { refetchInterval: 2_000 });
  const callsQ = usePrivateCalls(showCalls ? runId : undefined);

  const delegates = delegatesQ.data ?? [];
  const events = eventsQ.data ?? [];
  const steps = stepsQ.data ?? [];

  return (
    <section className={`dest-scroll diagnostics${tab === 'calls' ? ' diagnostics--calls' : ''}`} aria-label="Diagnostics">
      <Tabs tabs={DIAG_TABS} active={tab} onChange={(id) => onTab(id as DiagTab)} ariaLabel="Diagnostics sections" />
      {tab === 'state' ? (
        <StateTab
          run={run}
          state={stateQ.data}
          delegates={delegates}
          events={events}
          context={contextQ.data ?? []}
          steps={steps}
          historicalStep={historicalStep}
          displayedStep={displayedStep}
          openViewer={openViewer}
        />
      ) : tab === 'context' ? (
        <ContextTab
          run={run}
          delegates={delegates}
          context={contextQ.data ?? []}
          events={events}
          onSelectDelegate={onSelectDelegate}
          onInspectCalls={() => onTab('calls')}
        />
      ) : tab === 'calls' ? (
        <CallsTab
          delegates={delegates}
          traces={tracesQ.data ?? []}
          calls={callsQ.data ?? []}
          onStep={onStep}
          openViewer={openViewer}
        />
      ) : (
        <IntegrityTab run={run} />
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
    label: 'Session topic',
    render: (s) => s.activeSession?.topic ?? '—',
  },
  {
    label: 'Session stage',
    render: (s) => s.activeSession?.stage ?? '—',
  },
  {
    label: 'Current speaker',
    render: (s, delegates) => (s.activeSession?.currentSpeakerId ? delegateName(s.activeSession.currentSpeakerId, delegates) : '—'),
  },
  {
    label: 'Caucus remaining (s)',
    render: (s) => (s.activeSession?.remainingSeconds === undefined ? '—' : String(s.activeSession.remainingSeconds)),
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
    render: (s) => (s.selectedMotionId ? compactId(s.selectedMotionId) : '—'),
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

  const latestByDelegate = useMemo(() => {
    const map = new Map<string, ContextReading>();
    for (const reading of context) map.set(reading.delegateId, reading);
    return map;
  }, [context]);
  const latestReadings = [...latestByDelegate.values()];
  const nearWarning = latestReadings.filter((reading) => reading.level !== 'normal').length;
  const compactions = latestReadings.filter(
    (reading) => reading.level === 'compact' || reading.level === 'hard_stop',
  ).length;
  const proceduralWarnings = events.filter((event) =>
    /(rejected|absence|cutoff|failed|invalid)/i.test(`${event.type} ${event.content}`),
  ).length;
  const totalWarnings = nearWarning + proceduralWarnings;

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
  if (state?.activeSession) {
    procedureItems.push({ term: 'Session topic', detail: state.activeSession.topic || '—' });
    procedureItems.push({ term: 'Total duration', detail: `${state.activeSession.totalSeconds} s`, mono: true });
    procedureItems.push({ term: 'Remaining', detail: `${state.activeSession.remainingSeconds} s`, mono: true });
    if (state.activeSession.speakerSeconds !== undefined) {
      procedureItems.push({ term: 'Speaker time', detail: `${state.activeSession.speakerSeconds} s`, mono: true });
    }
    procedureItems.push({
      term: 'Session stage',
      detail: <span className="mono">{state.activeSession.stage}</span>,
      mono: true,
    });
  }
  if (state?.activeSession?.currentSpeakerId) {
    procedureItems.push({
      term: 'Current speaker',
      detail: delegateName(state.activeSession.currentSpeakerId, delegates),
    });
  }

  const motionItems: DefItem[] = [];
  if (state?.selectedMotionId) {
    motionItems.push({
      term: 'Motion ID',
      detail: compactId(state.selectedMotionId),
      mono: true,
      copy: state.selectedMotionId,
    });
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
      detail: state?.activeSession?.currentSpeakerId ? delegateName(state.activeSession.currentSpeakerId, delegates) : '—',
    },
    {
      term: 'Prior speaker',
      detail: state?.activeSession?.priorSpeakerId ? delegateName(state.activeSession.priorSpeakerId, delegates) : '—',
    },
  ];

  const selectionItems: DefItem[] = [
    {
      term: 'Prepared delegates',
      detail: `${state?.prepared?.length ?? 0} of ${delegates.length}`,
      mono: true,
    },
    {
      term: 'Selected motion ID',
      detail: state?.selectedMotionId ? compactId(state.selectedMotionId) : '—',
      mono: true,
      ...(state?.selectedMotionId ? { copy: state.selectedMotionId } : {}),
    },
    {
      term: 'Session count',
      detail: String(state?.sessionCount ?? 0),
      mono: true,
    },
  ];

  const warningItems: DefItem[] = [
    {
      term: 'Sessions near warning',
      detail: <span className={nearWarning > 0 ? 'diag-warn-text' : undefined}>{nearWarning}</span>,
      mono: true,
    },
    {
      term: 'Compactions',
      detail: <span className={compactions > 0 ? 'diag-warn-text' : undefined}>{compactions}</span>,
      mono: true,
    },
    {
      term: 'Procedural warnings',
      detail: <span className={proceduralWarnings > 0 ? 'diag-danger-text' : undefined}>{proceduralWarnings}</span>,
      mono: true,
    },
  ];

  const pending = state?.pendingPoint;

  return (
    <div className="diag-state">
      <div className="metric-strip diag-status-strip">
        <Metric
          label="Status"
          value={run ? <StatusIndicator tone={statusTone(run.status)} label={title(run.status)} /> : '—'}
        />
        <Metric label="Operational state" value={run?.status ?? '—'} />
        <Metric label="Committed step" value={run?.stepSeq ?? '—'} />
        <Metric label="Execution mode" value={run?.mode ? title(run.mode) : '—'} />
        <Metric label="Warnings" value={totalWarnings} {...(totalWarnings > 0 ? { tone: 'warning' } : {})} />
      </div>

      <div className="diag-state__grid">
        <Surface className="diag-panel">
          <SectionHeader title="Run state" />
          <DefinitionList items={runItems} />
        </Surface>
        <Surface className="diag-panel">
          <SectionHeader title="Procedure" />
          <DefinitionList items={procedureItems} />
        </Surface>
        {motionItems.length > 0 ? (
          <Surface className="diag-panel diag-panel--wide">
            <SectionHeader title="Active motion / ballot" />
            <DefinitionList items={motionItems} columns={2} />
          </Surface>
        ) : null}
        <Surface className="diag-panel">
          <SectionHeader title="Speaker &amp; caucus" />
          <DefinitionList items={speakerItems} />
        </Surface>
        {state ? (
          <Surface className="diag-panel">
            <SectionHeader title="Deterministic selection" />
            <DefinitionList items={selectionItems} />
          </Surface>
        ) : null}
        {totalWarnings > 0 || pending ? (
          <Surface className="diag-panel diag-panel--wide">
            <SectionHeader title="Warnings &amp; failures" />
            <DefinitionList items={warningItems} />
            {pending ? <PendingPoint pending={pending} delegates={delegates} /> : null}
          </Surface>
        ) : null}
      </div>

      <div>
        <Section title="Raw state" description="The exact committed procedural state for this view.">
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

function PendingPoint(props: {
  pending: { eventId: string; delegateId: string; target: string; pointType: string; content: string };
  delegates: Delegate[];
}) {
  const { pending, delegates } = props;
  return (
    <div className="diag-pending">
      <SectionHeader title="Pending point" />
      <DefinitionList
        items={[
          { term: 'Point type', detail: title(pending.pointType) },
          { term: 'Delegate', detail: delegateName(pending.delegateId, delegates) },
          { term: 'Target', detail: pending.target || '—' },
          { term: 'Content', detail: pending.content || '—' },
        ]}
      />
    </div>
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
  // is compared. Shared cache with the workspace state query; immutable
  // historical states never poll. Disabled entirely for the first step.
  const prevStep = historicalStep !== undefined && historicalStep >= 2 ? historicalStep - 1 : null;
  const prevQuery = useWorkspaceState(prevStep !== null ? run?.id : undefined, prevStep ?? undefined, { refetchInterval: false });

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

type ContextRow = { delegate: Delegate; reading: ContextReading };

function ContextTab(props: {
  run?: Run | undefined;
  delegates: Delegate[];
  context: ContextReading[];
  events: TraceEvent[];
  onSelectDelegate: (id: string) => void;
  onInspectCalls: () => void;
}) {
  const { run, delegates, context, events, onSelectDelegate, onInspectCalls } = props;

  if (context.length === 0) {
    return (
      <EmptyState icon={<Database size={18} />} title="No context readings." text="Context counts appear after the first provider call." />
    );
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

  const latestReadings = [...latestByDelegate.values()];
  const highest = [...latestReadings].sort((a, b) => b.estimatedTokens - a.estimatedTokens)[0];
  const nearWarning = latestReadings.filter((reading) => reading.level !== 'normal').length;
  const compactionTotal = context.filter((reading) => reading.level === 'compact' || reading.level === 'hard_stop').length;
  const estimatedCount = context.filter((reading) => Boolean(reading.estimated)).length;
  const highestPct = highest ? contextPct(highest.estimatedTokens) : 0;

  const rows: ContextRow[] = delegates.flatMap((delegate) => {
    const reading = latestByDelegate.get(delegate.id);
    return reading ? [{ delegate, reading }] : [];
  });
  rows.sort((a, b) => b.reading.estimatedTokens - a.reading.estimatedTokens);

  const columns: TableColumn<ContextRow>[] = [
    { key: 'delegate', header: 'Delegate', width: 'minmax(160px, 1fr)', render: (row) => row.delegate.country },
    {
      key: 'tokens',
      header: 'Tokens',
      width: '110px',
      align: 'right',
      render: (row) => <span className="mono">{row.reading.estimatedTokens.toLocaleString()}</span>,
    },
    {
      key: 'utilization',
      header: 'Utilization',
      width: 'minmax(210px, 1.2fr)',
      className: ' diag-util-col',
      render: (row) => {
        const pct = contextPct(row.reading.estimatedTokens);
        return (
          <div className="diag-util-cell">
            <div className="diag-util-cell__nums">
              <span className="mono">
                {row.reading.estimatedTokens.toLocaleString()} / {CONTEXT_CEILING.toLocaleString()}
              </span>
              <span className="diag-util-cell__sep" aria-hidden="true">·</span>
              <span className="diag-util-cell__pct">{pct.toFixed(1)}%</span>
            </div>
            <UtilizationBar pct={pct} level={row.reading.level} />
          </div>
        );
      },
    },
    {
      key: 'threshold',
      header: 'Threshold state',
      width: '120px',
      render: (row) => (
        <span className="diag-tone-cell">
          <StatusIndicator tone={LEVEL_TONE[row.reading.level] ?? 'neutral'} label={title(row.reading.level)} />
        </span>
      ),
    },
    {
      key: 'generation',
      header: 'Session generation',
      width: '110px',
      render: (row) => <span className="mono">{(compactionByDelegate.get(row.delegate.id) ?? 0) + 1}</span>,
    },
    {
      key: 'compactions',
      header: 'Compactions',
      width: '90px',
      render: (row) => <span className="mono">{compactionByDelegate.get(row.delegate.id) ?? 0}</span>,
    },
    {
      key: 'quality',
      header: 'Count quality',
      width: '112px',
      render: (row) => (
        <span className="diag-count-quality">
          <StatusIndicator
            tone={row.reading.estimated ? 'warning' : 'success'}
            label={row.reading.estimated ? 'Estimated' : 'Exact'}
          />
        </span>
      ),
    },
    {
      key: 'updated',
      header: 'Last updated',
      width: '116px',
      render: (row) => formatTime(row.reading.createdAt),
    },
  ];

  return (
    <div className="diag-context">
      <div className="metric-strip diag-context__summary">
        <Metric
          label="Highest utilization"
          value={`${highestPct.toFixed(1)}%`}
          {...(highest ? { tone: LEVEL_TONE[highest.level] ?? 'neutral' } : {})}
        />
        <Metric label="Warnings" value={nearWarning} {...(nearWarning > 0 ? { tone: 'warning' } : {})} />
        <Metric label="Compactions" value={compactionTotal} {...(compactionTotal > 0 ? { tone: 'warning' } : {})} />
        <Metric label="Reading coverage" value={`${estimatedCount} / ${context.length} readings`} />
      </div>

      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.delegate.id}
        onRowClick={(row) => onSelectDelegate(row.delegate.id)}
        rowClassName={(row) => (row.reading.level !== 'normal' ? ' diag-warn-row' : undefined)}
        empty={<EmptyState title="No delegates have context readings." text="Context counts appear after the first provider call." />}
      />

      <div className="diag-hint-block">
        <p className="diag-hint">
          Thresholds: 70% watch · 80% compact · 90% hard stop against a {CONTEXT_CEILING.toLocaleString()}-token ceiling.
        </p>
        <p className="diag-hint">
          Token counts are {estimatedCount === context.length ? 'all estimated' : estimatedCount > 0 ? 'partly estimated' : 'exact'} · click a row to open the delegate.
        </p>
      </div>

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
                  <span className="diag-sub">
                    {payload?.briefLength !== undefined ? `${payload.briefLength} cp brief` : '—'}
                  </span>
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
  onStep: (step: number) => void;
  openViewer: (title: string, kind: string | undefined, value: string) => void;
}) {
  const { delegates, traces, calls, onStep, openViewer } = props;
  const [delegateFilter, setDelegateFilter] = useState('');
  const [reasonFilter, setReasonFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [hasTools, setHasTools] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const wide = useMediaQuery('(min-width: 1440px)');

  const reasons = useMemo(() => Array.from(new Set(traces.map((trace) => trace.reason))).sort(), [traces]);
  const statuses = useMemo(() => Array.from(new Set(traces.map((trace) => trace.status))).sort(), [traces]);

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

  const clearFilters = () => {
    setDelegateFilter('');
    setReasonFilter('');
    setStatusFilter('');
    setHasTools(false);
    setQuery('');
  };

  return (
    <div className="calls-layout">
      <div className="calls-list">
        <div className="calls-filters">
          <div className="calls-filters__row">
            <select
              value={delegateFilter}
              onChange={(event) => setDelegateFilter(event.target.value)}
              aria-label="Filter by delegate"
              className="calls-filter--delegate"
            >
              <option value="">All delegates</option>
              {delegates.map((delegate) => (
                <option key={delegate.id} value={delegate.id}>
                  {delegate.country}
                </option>
              ))}
            </select>
            <select
              value={reasonFilter}
              onChange={(event) => setReasonFilter(event.target.value)}
              aria-label="Filter by reason"
              className="calls-filter--reason"
            >
              <option value="">All reasons</option>
              {reasons.map((reason) => (
                <option key={reason} value={reason}>
                  {humanReason(reason)}
                </option>
              ))}
            </select>
            <select
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value)}
              aria-label="Filter by status"
              className="calls-filter--status"
            >
              <option value="">All statuses</option>
              {statuses.map((status) => (
                <option key={status} value={status}>
                  {title(status)}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search calls…"
              aria-label="Search calls"
              className="calls-filter--search"
            />
          </div>
          <div className="calls-filters__row calls-filters__row--second">
            <label className="calls-check">
              <input type="checkbox" checked={hasTools} onChange={(event) => setHasTools(event.target.checked)} />
              Has tools
            </label>
            {activeFilterCount > 0 ? (
              <button type="button" className="btn btn--sm" onClick={clearFilters}>
                Clear filters
              </button>
            ) : null}
            <span className="calls-filters__count">
              {filtered.length} of {traces.length} calls
            </span>
          </div>
        </div>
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
            rowHeight={58}
            renderRow={(trace) => {
              const usage = trace.messages
                .map((message) => message.usage)
                .find((item) => item.inputTokens !== null || item.outputTokens !== null) ?? null;
              const country = delegateName(trace.delegateId, delegates);
              const reason = humanReason(trace.reason);
              const messageCount = trace.summary.messageCount;
              const toolCount = trace.summary.toolCallCount;
              return (
                <button
                  type="button"
                  className={`call-row${trace.invocationId === selectedId ? ' is-selected' : ''}`}
                  onClick={() => setSelectedId(trace.invocationId)}
                  aria-pressed={trace.invocationId === selectedId}
                >
                  <span className="call-row__primary">
                    <span className="call-row__status" title={title(trace.status)}>
                      <StatusIndicator tone={statusTone(trace.status)} />
                    </span>
                    <span className="call-row__country" title={country}>
                      {country}
                    </span>
                    <span className="call-row__reason" title={reason}>
                      {reason}
                    </span>
                    <span className="call-row__time">{formatTime(trace.createdAt)}</span>
                  </span>
                  <span className="call-row__secondary">
                    {trace.stepSeq !== null ? <span>Step {trace.stepSeq}</span> : null}
                    <span>
                      {messageCount} {messageCount === 1 ? 'message' : 'messages'}
                    </span>
                    <span>
                      {toolCount} {toolCount === 1 ? 'tool' : 'tools'}
                    </span>
                    {usage ? (
                      <span>
                        {usage.inputTokens !== null ? usage.inputTokens.toLocaleString() : '?'} in /{' '}
                        {usage.outputTokens !== null ? usage.outputTokens.toLocaleString() : '?'} out
                      </span>
                    ) : null}
                    {usage?.cachedTokens !== null && usage?.cachedTokens !== undefined ? (
                      <span>{usage.cachedTokens.toLocaleString()} cached</span>
                    ) : null}
                  </span>
                </button>
              );
            }}
          />
        )}
      </div>

      {wide ? (
        selected ? (
          <div className="calls-detail">
            <header className="calls-detail__head">
              <CallHeading trace={selected} delegates={delegates} />
              <span className="calls-detail__close">
                <CloseButton onClick={() => setSelectedId(undefined)} label="Close call detail" />
              </span>
            </header>
            <CallDetailBody
              key={selected.invocationId}
              trace={selected}
              delegates={delegates}
              calls={calls}
              onStep={onStep}
              openViewer={openViewer}
            />
          </div>
        ) : (
          <div className="calls-detail calls-detail--empty">
            <EmptyState
              icon={<FileJson size={18} />}
              title="Select a call"
              text="Choose a provider invocation to inspect its summary, messages, tools, and raw payload."
            />
          </div>
        )
      ) : (
        <SideSheet
          open={selected !== undefined}
          onClose={() => setSelectedId(undefined)}
          title={selected ? <CallHeading trace={selected} delegates={delegates} /> : ''}
          width={620}
          maxWidth={620}
        >
          {selected ? (
            <CallDetailBody
              key={selected.invocationId}
              trace={selected}
              delegates={delegates}
              calls={calls}
              onStep={onStep}
              openViewer={openViewer}
            />
          ) : null}
        </SideSheet>
      )}
    </div>
  );
}

type CallTab = 'summary' | 'messages' | 'tools' | 'raw';

type DisplayMessage = {
  role: 'assistant' | 'tool' | 'system';
  messageOrder: number;
  createdAt: string;
  content: string;
  model: string | null;
  finishReason: string | null;
  reasoning: string | null;
};

const DETAIL_TABS = [
  { id: 'summary', label: 'Summary' },
  { id: 'messages', label: 'Messages' },
  { id: 'tools', label: 'Tools' },
  { id: 'raw', label: 'Raw' },
];

function CallHeading({ trace, delegates }: { trace: InvocationTrace; delegates: Delegate[] }) {
  return (
    <span className="calls-detail__heading">
      <span className="calls-detail__country">{delegateName(trace.delegateId, delegates)}</span>
      <span className="calls-detail__sep" aria-hidden="true">·</span>
      <span className="calls-detail__reason">{humanReason(trace.reason)}</span>
      {trace.stepSeq !== null ? (
        <>
          <span className="calls-detail__sep" aria-hidden="true">·</span>
          <span className="calls-detail__step">Step {trace.stepSeq}</span>
        </>
      ) : null}
    </span>
  );
}

function CallDetailBody(props: {
  trace: InvocationTrace;
  delegates: Delegate[];
  calls: ProviderMessage[];
  onStep: (step: number) => void;
  openViewer: (title: string, kind: string | undefined, value: string) => void;
}) {
  const { trace, calls, onStep, openViewer } = props;
  const [tab, setTab] = useState<CallTab>('summary');

  const firstAssistant = trace.messages.find((message) => message.role === 'assistant');
  const usage = trace.messages
    .map((message) => message.usage)
    .find((item) => item.inputTokens !== null || item.outputTokens !== null) ?? null;
  const provMessages = useMemo(
    () => calls
      .filter((message) => message.invocation_id === trace.invocationId)
      .sort((a, b) => (a.created_at < b.created_at ? -1 : 1)),
    [calls, trace.invocationId],
  );
  const tools = trace.toolCalls;

  // Chronological message list: parsed assistant/tool messages paired with
  // their raw provider counterpart by role ordinal, plus any provider system
  // messages that the parsed trace collapsed away.
  const messages = useMemo(() => {
    const byRole = new Map<string, ProviderMessage[]>();
    for (const message of provMessages) {
      const list = byRole.get(message.role) ?? [];
      list.push(message);
      byRole.set(message.role, list);
    }
    const counts = new Map<string, number>();
    const parsed: Array<{ message: DisplayMessage; raw: ProviderMessage | undefined }> = trace.messages.map((message) => {
      const ordinal = (counts.get(message.role) ?? 0) + 1;
      counts.set(message.role, ordinal);
      const raw = (byRole.get(message.role) ?? [])[ordinal - 1];
      return {
        message: {
          role: message.role,
          messageOrder: message.messageOrder,
          createdAt: message.createdAt,
          content: message.content,
          model: message.model,
          finishReason: message.finishReason,
          reasoning: message.reasoning,
        },
        raw,
      };
    });
    const systems: Array<{ message: DisplayMessage; raw: ProviderMessage | undefined }> = (byRole.get('system') ?? [])
      .filter((message) => message.normalized_content.trim() !== '')
      .map((message) => ({
        message: {
          role: 'system',
          messageOrder: -1,
          createdAt: message.created_at,
          content: message.normalized_content,
          model: null,
          finishReason: null,
          reasoning: null,
        },
        raw: message,
      }));
    return [...parsed, ...systems].sort((a, b) =>
      a.message.createdAt < b.message.createdAt ? -1 : a.message.createdAt > b.message.createdAt ? 1 : a.message.messageOrder - b.message.messageOrder,
    );
  }, [trace.messages, provMessages]);

  // §perf: long model/tool transcripts virtualize (same useVirtualizer
  // pattern as the proceedings stream); short ones mount fully.
  const messagesParentRef = useRef<HTMLDivElement>(null);
  const messagesVirtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => messagesParentRef.current,
    estimateSize: () => DIAG_MSGS_ESTIMATE_HEIGHT,
    overscan: DIAG_MSGS_OVERSCAN,
    getItemKey: (index) => {
      const entry = messages[index];
      return entry ? `${entry.message.role}-${entry.message.messageOrder}-${entry.message.createdAt}-${index}` : index;
    },
  });

  const summaryItems: DefItem[] = [
    { term: 'Invocation ID', detail: compactId(trace.invocationId), mono: true, copy: trace.invocationId },
    { term: 'Status', detail: <StatusIndicator tone={statusTone(trace.status)} label={title(trace.status)} /> },
    { term: 'Reason', detail: humanReason(trace.reason) },
    { term: 'Stage', detail: title(trace.stage) },
    ...(trace.phase ? [{ term: 'Phase', detail: title(trace.phase), mono: true }] : []),
    ...(firstAssistant?.model ? [{ term: 'Model', detail: firstAssistant.model, mono: true }] : []),
    ...(firstAssistant?.finishReason ? [{ term: 'Finish reason', detail: firstAssistant.finishReason }] : []),
    { term: 'Created', detail: formatTime(trace.createdAt), mono: true },
    ...(usage
      ? [{
          term: 'Tokens',
          detail: `${usage.inputTokens ?? '?'} in · ${usage.outputTokens ?? '?'} out${usage.cachedTokens !== null ? ` · ${usage.cachedTokens} cached` : ''}`,
          mono: true,
        }]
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
    { term: 'Message count', detail: String(trace.summary.messageCount), mono: true },
    { term: 'Tool count', detail: String(trace.summary.toolCallCount), mono: true },
  ];

  const rawRequest = provMessages.find((message) => message.raw_request_json) ?? null;
  const rawResponse = provMessages.find((message) => message.raw_response_json) ?? null;
  const responseId = useMemo(() => {
    if (!rawResponse?.raw_response_json) return undefined;
    try {
      const parsed = JSON.parse(rawResponse.raw_response_json) as { id?: unknown };
      return typeof parsed.id === 'string' ? parsed.id : undefined;
    } catch {
      return undefined;
    }
  }, [rawResponse]);

  const rawItems: DefItem[] = [
    ...(firstAssistant?.providerRequestId
      ? [{ term: 'Provider request ID', detail: compactId(firstAssistant.providerRequestId), mono: true, copy: firstAssistant.providerRequestId }]
      : []),
    ...(responseId ? [{ term: 'Provider response ID', detail: compactId(responseId), mono: true, copy: responseId }] : []),
    ...(firstAssistant?.model ? [{ term: 'Model', detail: firstAssistant.model, mono: true }] : []),
    ...(firstAssistant?.adapter ? [{ term: 'Adapter', detail: firstAssistant.adapter, mono: true }] : []),
    ...(firstAssistant?.finishReason ? [{ term: 'Finish reason', detail: firstAssistant.finishReason }] : []),
    ...(trace.promptTemplateVersion ? [{ term: 'Prompt template', detail: trace.promptTemplateVersion, mono: true }] : []),
    ...(trace.continuation !== null ? [{ term: 'Continuation', detail: `#${trace.continuation}`, mono: true }] : []),
    ...(trace.opportunityId ? [{ term: 'Opportunity', detail: compactId(trace.opportunityId), mono: true, copy: trace.opportunityId }] : []),
    ...(trace.allowedToolNames ? [{ term: 'Allowed tools', detail: trace.allowedToolNames.join(', ') }] : []),
  ];

  return (
    <div className="calls-detail__content">
      <div className="calls-detail__tabs">
        <Tabs tabs={DETAIL_TABS} active={tab} onChange={(id) => setTab(id as CallTab)} ariaLabel="Call detail sections" />
      </div>
      <div className="calls-detail__body">
        {tab === 'summary' ? (
          <DefinitionList items={summaryItems} />
        ) : tab === 'messages' ? (
          messages.length === 0 ? (
            <EmptyState
              icon={<FileJson size={18} />}
              title="No messages were recorded."
              text="This invocation produced no provider message content."
            />
          ) : messages.length <= DIAG_MSGS_FULL_MOUNT ? (
            messages.map(({ message, raw }, index) => (
              <MessageCard key={`${message.role}-${index}`} message={message} raw={raw} openViewer={openViewer} />
            ))
          ) : (
            <div ref={messagesParentRef} style={{ overflowY: 'auto', maxHeight: 480 }}>
              <div style={{ height: messagesVirtualizer.getTotalSize(), position: 'relative' }}>
                {messagesVirtualizer.getVirtualItems().map((item) => {
                  const entry = messages[item.index];
                  if (!entry) return null;
                  return (
                    <div
                      key={item.key}
                      data-index={item.index}
                      ref={(el) => { messagesVirtualizer.measureElement(el); }}
                      style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${item.start}px)` }}
                    >
                      <MessageCard message={entry.message} raw={entry.raw} openViewer={openViewer} />
                    </div>
                  );
                })}
              </div>
            </div>
          )
        ) : tab === 'tools' ? (
          tools.length === 0 ? (
            <EmptyState
              icon={<Radio size={18} />}
              title="No tool calls were made."
              text="This invocation ran without invoking any tools."
            />
          ) : (
            tools.map((tool, index) => (
              <ToolCard key={tool.providerCallId || `tool-${index}`} tool={tool} openViewer={openViewer} />
            ))
          )
        ) : (
          <>
            <DefinitionList items={rawItems} />
            <Section title="Raw payloads">
              {rawRequest || rawResponse ? (
                <div className="diag-msg__raw">
                  {rawRequest ? (
                    <button
                      type="button"
                      className="btn btn--sm"
                      onClick={() => openViewer('Provider request', compactId(rawRequest.id), prettyJson(rawRequest.raw_request_json))}
                    >
                      Open request
                    </button>
                  ) : null}
                  {rawResponse ? (
                    <button
                      type="button"
                      className="btn btn--sm"
                      onClick={() => openViewer('Provider response', compactId(rawResponse.id), prettyJson(rawResponse.raw_response_json))}
                    >
                      Open response
                    </button>
                  ) : null}
                </div>
              ) : (
                <p className="diag-hint">Not recorded</p>
              )}
            </Section>
          </>
        )}
      </div>
    </div>
  );
}

const MessageCard = memo(function MessageCard(props: {
  message: DisplayMessage;
  raw: ProviderMessage | undefined;
  openViewer: (title: string, kind: string | undefined, value: string) => void;
}) {
  const { message, raw, openViewer } = props;
  const [expanded, setExpanded] = useState(false);
  const [showReasoning, setShowReasoning] = useState(false);
  const empty = message.content === '';
  const long = message.content.split('\n').length > 20;
  const roleClass = ` diag-msg--${message.role}`;
  return (
    <div className={`diag-msg${roleClass}`}>
      <div className="diag-msg__head">
        <span className="diag-role">{message.role}</span>
        {message.messageOrder >= 0 ? <span className="diag-msg__order">#{message.messageOrder}</span> : null}
        {message.model ? <span className="diag-sub mono">{message.model}</span> : null}
        {message.finishReason ? <span className="diag-sub">{title(message.finishReason)}</span> : null}
        <span className="diag-sub">{formatTime(message.createdAt)}</span>
      </div>
      <div className={`diag-msg__content${empty ? ' diag-msg__content--empty' : ''}${long && !expanded ? ' is-clamped' : ''}`}>
        {empty ? '(empty content)' : message.content}
      </div>
      {long ? (
        <button type="button" className="btn btn--sm diag-msg__toggle" onClick={() => setExpanded((value) => !value)}>
          {expanded ? 'Show less' : 'Show full message'}
        </button>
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
          {raw.raw_request_json ? (
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => openViewer('Provider request', compactId(raw.id), prettyJson(raw.raw_request_json))}
            >
              Open request
            </button>
          ) : null}
          {raw.raw_response_json ? (
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => openViewer('Provider response', compactId(raw.id), prettyJson(raw.raw_response_json))}
            >
              Open response
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

const ToolCard = memo(function ToolCard(props: {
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
        {tool.result !== undefined ? (
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => openViewer('Tool result', tool.name, prettyJson(tool.result))}
          >
            Result
          </button>
        ) : null}
      </div>
    </div>
  );
});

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

const CHECK_DETAILS: Record<string, string> = {
  foreignKeys: 'No orphaned rows across tables',
  quickCheck: 'SQLite quick_check scan is clean',
  continuousSteps: 'Resolution steps are sequential 1..n',
  continuousEvents: 'Trace events are sequential 1..n',
  continuousPublicEvents: 'Public events are sequential 1..n',
  eventsHaveCommittedStep: 'Every event belongs to a committed step',
  cursorsWithinTranscript: 'Session cursors stay within the public transcript',
  snapshotHashes: 'Procedural snapshot hashes verified',
  sourceHashes: 'Scenario source hashes verified',
  memoryRevisionHashes: 'Memory revision hashes verified',
  exportHashes: 'Export archive hashes verified',
};

type CheckRow = { key: string; label: string; ok: boolean; detail: string };

function humanCheckLabel(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replaceAll('_', ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function IntegrityTab(props: { run?: Run | undefined }) {
  const runId = props.run?.id;
  // §audit PERF-13: the deep integrity report is intentionally on-demand —
  // this tab only mounts when the user opens Diagnostics · Integrity, so the
  // default screen never fires it. Fast per-run health (workspace line, Runs
  // page) uses a different endpoint/key (runKeys.integrity).
  const report = useRunIntegrityReport(runId);
  const exports = useRunExports(runId);

  if (!runId) {
    return (
      <EmptyState icon={<ShieldCheck size={18} />} title="Open a run" text="Run integrity checks appear once a run is selected." />
    );
  }

  if (report.isLoading || exports.isLoading) return <SkeletonRows rows={6} />;
  if (report.isError || exports.isError) {
    return (
      <EmptyState
        icon={<AlertTriangle size={18} />}
        title="Integrity report unavailable"
        text="The backend could not produce an integrity report for this run."
      />
    );
  }

  const result = report.data;
  const artifacts = exports.data ?? [];
  const checkRows: CheckRow[] = result
    ? Object.entries(result.checks).map(([key, ok]) => ({
        key,
        label: CHECK_LABELS[key] ?? humanCheckLabel(key),
        ok,
        detail: CHECK_DETAILS[key] ?? '',
      }))
    : [];
  const passing = checkRows.filter((row) => row.ok).length;
  const lastAudit = props.run?.updatedAt;

  const checkColumns: TableColumn<CheckRow>[] = [
    { key: 'check', header: 'Check', width: 'minmax(220px, 1.2fr)', render: (row) => row.label },
    {
      key: 'result',
      header: 'Result',
      width: '96px',
      render: (row) => <StatusIndicator tone={row.ok ? 'success' : 'danger'} label={row.ok ? 'Pass' : 'Fail'} />,
    },
    { key: 'details', header: 'Details', width: 'minmax(0, 1fr)', render: (row) => row.detail },
  ];

  const artifactColumns: TableColumn<ExportArtifact>[] = [
    {
      key: 'artifact',
      header: 'Artifact',
      width: 'minmax(0, 1.4fr)',
      render: (artifact) => (
        <span className="mono" title={artifact.path}>
          {artifact.path}
        </span>
      ),
    },
    { key: 'updated', header: 'Updated', width: '110px', render: (artifact) => formatTime(artifact.createdAt) },
    {
      key: 'hash',
      header: 'Hash',
      width: 'minmax(150px, 0.8fr)',
      render: (artifact) => (
        <span className="mono" title={artifact.contentHash}>
          {compactId(artifact.contentHash)}
        </span>
      ),
    },
    {
      key: 'action',
      header: 'Action',
      width: '76px',
      render: (artifact) => (
        <button
          type="button"
          className="copy-btn"
          aria-label={`Copy artifact path ${artifact.path}`}
          title="Copy path"
          onClick={() => void copyText(artifact.path).catch(() => undefined)}
        >
          <Copy size={12} />
        </button>
      ),
    },
  ];

  return (
    <div className="diag-integrity">
      <div className="diag-integrity__status">
        <StatusIndicator tone={result?.ok ? 'success' : 'danger'} label={result?.ok ? 'Healthy' : 'Issues found'} />
        <span className="diag-integrity__sep" aria-hidden="true">·</span>
        <span className="diag-integrity__count">
          {passing} of {checkRows.length} checks passing
        </span>
        <span className="diag-integrity__sep" aria-hidden="true">·</span>
        <span className="diag-integrity__audit">Last audit {lastAudit ? formatTime(lastAudit) : '—'}</span>
      </div>

      <section>
        <SectionHeader title="Checks" />
        <DataTable
          dense
          columns={checkColumns}
          rows={checkRows}
          rowKey={(row) => row.key}
          empty={<EmptyState title="No checks were reported." text="The integrity report contains no per-check detail." />}
        />
      </section>

      <section>
        <SectionHeader title="Export artifacts" />
        <DataTable
          dense
          columns={artifactColumns}
          rows={artifacts}
          rowKey={(artifact) => artifact.id}
          empty={<EmptyState title="No export artifacts." text="Use the More menu → Export run to generate an export archive." />}
        />
      </section>
    </div>
  );
}
