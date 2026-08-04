import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, Gavel, PanelLeft, Plus, Radio, X } from 'lucide-react';
import type { CSSProperties } from 'react';
import { queryClient } from './query.js';
import { AppHeader } from './components/AppHeader.js';
import { ContextRail } from './components/ContextRail.js';
import { ActivityRail } from './components/ActivityRail.js';
import { StagePanel } from './components/StagePanel.js';
import { TraceDetailsPanel } from './components/TraceDetailsPanel.js';
import { InspectorDrawer } from './components/InspectorDrawer.js';
import { CommandBar } from './components/CommandBar.js';
import { CommandPalette } from './components/CommandPalette.js';
import { RunsPage } from './components/RunsPage.js';
import { CreateRunSheet } from './components/CreateRunSheet.js';
import { SettingsPage } from './components/SettingsPage.js';
import { compactId, fallbackDraft, request, settingsStorageKey, stepFromId } from './lib.js';
import type {
  ContextReading,
  Delegate,
  DelegateDebug,
  DraftSettings,
  EventFilter,
  InspectorTab,
  Invocation,
  InvocationTrace,
  Page,
  ProceduralState,
  ProviderConfig,
  ProviderMessage,
  ResolutionStep,
  Run,
  RuntimeSettings,
  ScenarioSummary,
  ToolCallRecord,
  TraceEvent,
} from './types.js';

const selectedRunKey = 'mun-harness:selected-run';
const inspectorPinKey = 'mun-harness:inspector-pinned';
const inspectorWidthKey = 'mun-harness:inspector-width';
const railWidthKey = 'mun-harness:rail-width';

function restoreSelectedRun(): Run | undefined {
  try {
    const value = sessionStorage.getItem(selectedRunKey);
    return value === null ? undefined : JSON.parse(value) as Run;
  } catch {
    return undefined;
  }
}

function restoreDraft(): DraftSettings | undefined {
  try {
    const value = localStorage.getItem(settingsStorageKey);
    if (value === null) return undefined;
    const parsed = JSON.parse(value) as DraftSettings;
    return parsed.provider && parsed.limits ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function restoreNumber(key: string, fallback: number): number {
  const value = Number(localStorage.getItem(key));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function restoreBoolean(key: string, fallback: boolean): boolean {
  const value = localStorage.getItem(key);
  return value === null ? fallback : value === 'true';
}

function pageFromHash(): Page {
  if (window.location.hash === '#runs') return 'runs';
  if (window.location.hash === '#settings') return 'settings';
  return 'workspace';
}

function draftFromRuntime(settings: RuntimeSettings): DraftSettings {
  const defaults = fallbackDraft();
  return {
    provider: {
      endpoint: settings.provider.endpoint,
      model: settings.provider.model,
      reasoningEffort: settings.provider.reasoningEffort,
      timeoutSeconds: settings.provider.timeoutSeconds,
      opportunityTimeoutSeconds: settings.provider.opportunityTimeoutSeconds,
      concurrency: settings.provider.concurrency,
    },
    limits: defaults.limits,
  };
}

function isTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.matches('input, textarea, select, [contenteditable="true"]');
}

type RailAlert = { kind: 'warning' | 'error' | 'info'; label: string; onClick?: () => void };

export function App() {
  const savedDraft = useMemo(restoreDraft, []);
  const restoredRun = useMemo(restoreSelectedRun, []);
  const [runId, setRunId] = useState<string | undefined>(restoredRun?.id);
  const [selectedRun, setSelectedRun] = useState<Run | undefined>(restoredRun);
  const [page, setPage] = useState<Page>(pageFromHash);
  const [omniscient, setOmniscient] = useState(true);
  const [historicalStep, setHistoricalStep] = useState<number | undefined>();
  const [eventFilter, setEventFilter] = useState<EventFilter>('all');
  const [tab, setTab] = useState<InspectorTab>('overview');
  const [delegateId, setDelegateId] = useState<string | undefined>();
  const [scenarioId, setScenarioId] = useState('paros-2024');
  const [seed, setSeed] = useState('');
  const [mode, setMode] = useState<'mock' | 'provider'>('mock');
  const [mockProfile, setMockProfile] = useState<'happy_path' | 'no_action' | 'fault_injection'>('happy_path');
  const [draft, setDraft] = useState<DraftSettings>(savedDraft ?? fallbackDraft);
  const [hasSavedDraft, setHasSavedDraft] = useState(Boolean(savedDraft));
  const [settingsNotice, setSettingsNotice] = useState<string | undefined>();
  const [probeResult, setProbeResult] = useState<Record<string, unknown> | undefined>();
  const [createError, setCreateError] = useState<string | undefined>();
  const [commandError, setCommandError] = useState<string | undefined>();
  const [pending, setPending] = useState<string | undefined>();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [showTimes, setShowTimes] = useState(false);
  const [showAnnotations, setShowAnnotations] = useState(true);
  const [autoFollow, setAutoFollow] = useState(true);
  const [traceOpen, setTraceOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorPinned, setInspectorPinned] = useState(restoreBoolean(inspectorPinKey, false));
  const [inspectorWidth, setInspectorWidth] = useState(restoreNumber(inspectorWidthKey, 420));
  const [railWidth, setRailWidth] = useState(restoreNumber(railWidthKey, 288));
  const [activityCollapsed, setActivityCollapsed] = useState(false);
  const [activityOverlay, setActivityOverlay] = useState(false);
  const [createSheetOpen, setCreateSheetOpen] = useState(false);
  const [notice, setNotice] = useState<string | undefined>();
  const [viewportWide, setViewportWide] = useState(window.innerWidth >= 1600);
  const canvasRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLElement>(null);
  const [stageHeight, setStageHeight] = useState<number | undefined>();
  const stageCustomRef = useRef(false);
  const [hasNew, setHasNew] = useState(false);
  const lastEventCount = useRef(0);

  const runs = useQuery({ queryKey: ['runs'], queryFn: () => request<Run[]>('/api/v1/runs') });
  const scenarios = useQuery({ queryKey: ['scenarios'], queryFn: () => request<ScenarioSummary[]>('/api/v1/scenarios') });
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => request<RuntimeSettings>('/api/v1/settings') });
  const run = useQuery({ queryKey: ['run', runId], queryFn: () => request<Run>(`/api/v1/runs/${runId}`), enabled: Boolean(runId) });
  const events = useQuery({ queryKey: ['events', runId, omniscient], queryFn: () => request<TraceEvent[]>(`/api/v1/runs/${runId}/${omniscient ? 'events' : 'transcript'}`), enabled: Boolean(runId) });
  const state = useQuery({ queryKey: ['state', runId, historicalStep], queryFn: () => request<ProceduralState>(`/api/v1/runs/${runId}/state${historicalStep === undefined ? '' : `?stepSeq=${historicalStep}`}`), enabled: Boolean(runId) });
  const steps = useQuery({ queryKey: ['steps', runId], queryFn: () => request<ResolutionStep[]>(`/api/v1/runs/${runId}/steps`), enabled: Boolean(runId) });
  const delegates = useQuery({ queryKey: ['delegates', runId], queryFn: () => request<Delegate[]>(`/api/v1/runs/${runId}/delegates`), enabled: Boolean(runId) });
  const context = useQuery({ queryKey: ['context', runId], queryFn: () => request<ContextReading[]>(`/api/v1/runs/${runId}/context`), enabled: Boolean(runId && omniscient) });
  const invocations = useQuery({ queryKey: ['invocations', runId], queryFn: () => request<Invocation[]>(`/api/v1/runs/${runId}/invocations`), enabled: Boolean(runId && omniscient) });
  const calls = useQuery({ queryKey: ['calls', runId], queryFn: () => request<ProviderMessage[]>(`/api/v1/runs/${runId}/provider-calls`), enabled: Boolean(runId && omniscient) });
  const toolCalls = useQuery({ queryKey: ['tool-calls', runId], queryFn: () => request<ToolCallRecord[]>(`/api/v1/runs/${runId}/tool-calls`), enabled: Boolean(runId && omniscient) });
  const traces = useQuery({ queryKey: ['traces', runId], queryFn: () => request<InvocationTrace[]>(`/api/v1/runs/${runId}/traces`), enabled: Boolean(runId && omniscient) });

  const activeRun = run.data ?? selectedRun;
  const roster = delegates.data ?? [];
  const selectedDelegate = delegateId ?? roster[0]?.id;
  const scenario = scenarios.data?.find((item) => item.id === activeRun?.config.scenarioId);
  const delegateDebug = useQuery({ queryKey: ['delegate-debug', runId, selectedDelegate], queryFn: () => request<DelegateDebug>(`/api/v1/runs/${runId}/delegates/${selectedDelegate}/debug`), enabled: Boolean(runId && selectedDelegate && omniscient && tab === 'delegates') });
  const currentState = state.data;
  const latestStep = activeRun?.stepSeq ?? 0;
  const displayedStep = historicalStep ?? latestStep;
  const live = historicalStep === undefined;
  const selectedStep = steps.data?.find((item) => item.stepSeq === historicalStep);
  const viewPhase = historicalStep === undefined ? activeRun?.phase : selectedStep?.type;
  const displayedEvents = useMemo(() => events.data ?? [], [events.data]);
  // The transcript is a document: it keeps the historical cutoff and its annotation.
  const transcript = useMemo(() => events.data?.filter((item) => item.visibility === 'public' && (historicalStep === undefined || stepFromId(item.stepId) <= historicalStep)) ?? [], [events.data, historicalStep]);

  // The inspector transcript always shows the newest state, independent of the
  // historical selection in the activity rail.
  const transcriptLive = useMemo(() => events.data?.filter((item) => item.visibility === 'public') ?? [], [events.data]);

  useEffect(() => {
    if (events.data && events.data.length > lastEventCount.current) {
      if (lastEventCount.current > 0 && !live) setHasNew(true);
      lastEventCount.current = events.data.length;
    }
  }, [events.data, live]);

  useEffect(() => {
    const update = () => setViewportWide(window.innerWidth >= 1600);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  useEffect(() => {
    const sync = () => setPage(pageFromHash());
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  useEffect(() => {
    if (!runId && runs.data?.[0]) { setRunId(runs.data[0].id); setSelectedRun(runs.data[0]); }
  }, [runId, runs.data]);
  useEffect(() => { if (run.data) setSelectedRun(run.data); }, [run.data]);
  useEffect(() => { if (selectedRun) sessionStorage.setItem(selectedRunKey, JSON.stringify(selectedRun)); }, [selectedRun]);
  useEffect(() => { if (!delegateId && roster[0]) setDelegateId(roster[0].id); }, [delegateId, roster]);
  useEffect(() => { if (settings.data && !hasSavedDraft) setDraft(draftFromRuntime(settings.data)); }, [hasSavedDraft, settings.data]);
  useEffect(() => { localStorage.setItem(inspectorPinKey, String(inspectorPinned)); }, [inspectorPinned]);
  useEffect(() => { localStorage.setItem(inspectorWidthKey, String(inspectorWidth)); }, [inspectorWidth]);
  useEffect(() => { localStorage.setItem(railWidthKey, String(railWidth)); }, [railWidth]);

  useEffect(() => {
    if (!runId) return;
    const stream = new EventSource(`/api/v1/runs/${runId}/stream`);
    const invalidate = () => void queryClient.invalidateQueries();
    const eventTypes = ['run.status_changed', 'step.committed', 'pause.requested', 'export.ready', 'run.error'];
    for (const eventType of eventTypes) stream.addEventListener(eventType, invalidate);
    return () => { for (const eventType of eventTypes) stream.removeEventListener(eventType, invalidate); stream.close(); };
  }, [runId]);

  // Stage intrinsic height measurement (auto) + user drag (custom).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const measure = () => {
      if (stageCustomRef.current) return;
      const stage = stageRef.current;
      if (!stage) return;
      const cap = Math.min(360, canvas.clientHeight * 0.42);
      setStageHeight(Math.round(Math.min(Math.max(stage.scrollHeight, 136), cap)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [runId, viewPhase, live, inspectorPinned, inspectorWidth]);

  const startStageDrag = (event: React.PointerEvent) => {
    event.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas) return;
    stageCustomRef.current = true;
    const cap = Math.min(360, canvas.clientHeight * 0.42);
    const apply = (clientY: number) => {
      const height = clientY - canvas.getBoundingClientRect().top;
      setStageHeight(Math.round(Math.min(Math.max(height, 136), cap)));
    };
    apply(event.clientY);
    const onMove = (move: PointerEvent) => apply(move.clientY);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const resetStageSplit = () => {
    stageCustomRef.current = false;
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (stage && canvas) {
      const cap = Math.min(360, canvas.clientHeight * 0.42);
      setStageHeight(Math.round(Math.min(Math.max(stage.scrollHeight, 136), cap)));
    }
  };

  const startRailDrag = (event: React.PointerEvent) => {
    event.preventDefault();
    const pane = event.currentTarget.parentElement;
    if (!pane) return;
    const rect = pane.getBoundingClientRect();
    const apply = (clientX: number) => {
      setRailWidth(Math.round(Math.min(Math.max(clientX - rect.left, 256), 344)));
    };
    apply(event.clientX);
    const onMove = (move: PointerEvent) => apply(move.clientX);
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const navigate = (next: Page) => {
    window.location.hash = next === 'runs' ? 'runs' : next === 'settings' ? 'settings' : 'workspace';
    setPage(next);
    setCreateSheetOpen(false);
  };

  const selectRun = (item: Run) => {
    setRunId(item.id);
    setSelectedRun(item);
    setHistoricalStep(undefined);
    setEventFilter('all');
    setDelegateId(undefined);
    setAutoFollow(true);
    setInspectorOpen(false);
    navigate('workspace');
  };

  const selectStep = (step: number) => {
    setHistoricalStep(step >= latestStep ? undefined : Math.max(1, step));
  };

  const selectDelegate = (id: string) => {
    setDelegateId(id);
    setTab('delegates');
    setInspectorOpen(true);
  };

  const openInspector = (target: InspectorTab) => {
    setTab(target);
    setInspectorOpen(true);
  };

  const runCommand = async (targetRunId: string, type: string) => {
    const commandId = `web_${crypto.randomUUID()}`;
    setPending(type);
    setCommandError(undefined);
    try {
      await request(`/api/v1/runs/${targetRunId}/commands`, { method: 'POST', headers: { 'Idempotency-Key': commandId }, body: JSON.stringify({ commandId, type }) });
      await queryClient.invalidateQueries();
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : 'The command did not complete.');
    } finally {
      setPending(undefined);
    }
  };

  const command = (type: string) => {
    if (runId) void runCommand(runId, type);
  };

  const create = async () => {
    setCreateError(undefined);
    const commandId = `web_${crypto.randomUUID()}`;
    setPending('create');
    try {
      const item = await request<Run>('/api/v1/runs', { method: 'POST', headers: { 'Idempotency-Key': commandId }, body: JSON.stringify({ scenarioId, ...(seed.trim() ? { seed: seed.trim() } : {}), mode, mockProfile, provider: draft.provider, limits: draft.limits }) });
      setRunId(item.id);
      setSelectedRun(item);
      setHistoricalStep(undefined);
      setEventFilter('all');
      setDelegateId(undefined);
      setCreateSheetOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['runs'] });
      navigate('workspace');
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : 'The run could not start.');
    } finally {
      setPending(undefined);
    }
  };

  const saveDefaults = () => {
    localStorage.setItem(settingsStorageKey, JSON.stringify(draft));
    setHasSavedDraft(true);
    setSettingsNotice('Defaults saved for new runs.');
  };

  const resetDefaults = () => {
    localStorage.removeItem(settingsStorageKey);
    setHasSavedDraft(false);
    setDraft(settings.data ? draftFromRuntime(settings.data) : fallbackDraft());
    setSettingsNotice('Server defaults restored.');
  };

  const probeProvider = async () => {
    const commandId = `web_probe_${crypto.randomUUID()}`;
    setPending('probe');
    setSettingsNotice(undefined);
    setProbeResult(undefined);
    try {
      const result = await request<Record<string, unknown>>('/api/v1/provider-probe', { method: 'POST', headers: { 'Idempotency-Key': commandId }, body: JSON.stringify({ mode: 'provider', endpoint: draft.provider.endpoint, model: draft.provider.model, reasoningEffort: draft.provider.reasoningEffort }) });
      setProbeResult(result);
      setSettingsNotice(result.basicResponse === true && result.toolCall === true ? 'Provider probe passed.' : 'Provider probe found missing capabilities.');
    } catch (error) {
      setSettingsNotice(error instanceof Error ? error.message : 'The provider probe did not complete.');
    } finally {
      setPending(undefined);
    }
  };

  const toggleMode = () => {
    setOmniscient((value) => {
      const next = !value;
      setNotice(next ? 'Omniscient Debug is active. Only queries and display changed — the simulation itself is unaffected.' : 'Public View is active. Private delegate data and provider telemetry are not requested.');
      return next;
    });
    window.setTimeout(() => setNotice(undefined), 4000);
  };

  const alerts = useMemo<RailAlert[]>(() => {
    const result: RailAlert[] = [];
    if (pending === 'pause') result.push({ kind: 'info', label: 'Pause requested' });
    if (activeRun?.status === 'failed') result.push({ kind: 'error', label: 'Run failed', onClick: () => openInspector('calls') });
    if (omniscient && context.data) {
      const warned = context.data.filter((reading) => reading.level === 'warning' || reading.level === 'compact' || reading.level === 'hard_stop').at(-1);
      if (warned) {
        const country = roster.find((item) => item.id === warned.delegateId)?.country ?? compactId(warned.delegateId);
        const pct = Math.round((warned.estimatedTokens / 300000) * 100);
        result.push({ kind: 'warning', label: `Context ${pct}% · ${country}`, onClick: () => openInspector('context') });
      }
    }
    if (omniscient && invocations.data?.some((item) => item.status === 'failed')) {
      const count = invocations.data.filter((item) => item.status === 'failed').length;
      result.push({ kind: 'error', label: `${count} failed invocation${count === 1 ? '' : 's'}`, onClick: () => openInspector('calls') });
    }
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, activeRun?.status, omniscient, context.data, invocations.data, roster]);

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setPaletteOpen(true); return; }
      if (event.key === 'Escape') {
        setPaletteOpen(false);
        if (activityOverlay) { setActivityOverlay(false); return; }
        if (createSheetOpen) { setCreateSheetOpen(false); return; }
        if (inspectorOpen && !pinned) { setInspectorOpen(false); return; }
        setCommandError(undefined);
        return;
      }
      if (isTextInput(event.target) || page !== 'workspace') return;
      if (event.key === ' ' && activeRun?.status === 'paused' && live && !pending) { event.preventDefault(); command('advance_one_step'); }
      if (event.key === 'Enter' && event.shiftKey && live && !pending) { event.preventDefault(); command('run_to_pause'); }
      if (event.key.toLowerCase() === 'p' && live && !pending) { event.preventDefault(); command('pause'); }
      if (event.key.toLowerCase() === 'i') {
        event.preventDefault();
        setInspectorOpen((value) => { if (!value) setActivityOverlay(false); return !value; });
      }
      if (event.key.toLowerCase() === 'a') {
        event.preventDefault();
        if (window.innerWidth < 1180) {
          setActivityOverlay((value) => { if (!value) setInspectorOpen(false); return !value; });
        } else {
          setActivityCollapsed((value) => !value);
        }
      }
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  });

  const pinned = inspectorPinned && viewportWide;
  const canvasStyle = { '--stage-h': `${stageHeight ?? 280}px` } as CSSProperties;

  const createForm = (
    <CreateRunSheet
      open={createSheetOpen}
      onClose={() => setCreateSheetOpen(false)}
      scenarios={scenarios.data ?? []}
      scenarioId={scenarioId}
      seed={seed}
      mode={mode}
      mockProfile={mockProfile}
      draft={draft}
      providerReady={settings.data?.provider.apiKeyConfigured}
      pending={pending === 'create'}
      error={createError}
      onScenario={setScenarioId}
      onSeed={setSeed}
      onMode={setMode}
      onMockProfile={setMockProfile}
      onCreate={() => void create()}
      onSettings={() => navigate('settings')}
    />
  );

  return (
    <div className="app-shell">
      <AppHeader
        page={page}
        run={activeRun}
        scenario={scenario}
        omniscient={omniscient}
        onToggleMode={toggleMode}
        onNavigate={navigate}
        onInspect={() => openInspector(tab)}
        onMore={(action) => {
          if (action === 'settings') navigate('settings');
          if (action === 'export' && activeRun) void runCommand(activeRun.id, 'export');
          if (action === 'integrity') openInspector('state');
          if (action === 'config') navigate('runs');
        }}
      />
      <ContextRail
        run={activeRun}
        state={currentState}
        live={live}
        displayedStep={displayedStep}
        latestStep={latestStep}
        alerts={alerts}
        onPhaseClick={() => {
          setEventFilter('all');
          const list = document.querySelector('.activity__list');
          list?.scrollTo({ top: 0 });
        }}
      />
      <main id="main-content" className={page === 'workspace' ? 'workspace-main' : 'route-main'}>
        {page === 'runs' ? (
          <>
            <RunsPage
              runs={runs.data ?? []}
              runsLoading={runs.isLoading}
              scenarios={scenarios.data ?? []}
              onCreate={() => setCreateSheetOpen(true)}
              onOpen={selectRun}
              onResume={(item) => void runCommand(item.id, 'resume')}
              onExport={(item) => void runCommand(item.id, 'export')}
              onSettings={() => navigate('settings')}
            />
            {createForm}
          </>
        ) : null}
        {page === 'settings' ? (
          <SettingsPage
            settings={settings.data}
            draft={draft}
            notice={settingsNotice}
            probeResult={probeResult}
            pending={pending}
            onProvider={(name, value) => setDraft((current) => ({ ...current, provider: { ...current.provider, [name]: value } }))}
            onLimit={(name, value) => setDraft((current) => ({ ...current, limits: { ...current.limits, [name]: value } }))}
            onSave={saveDefaults}
            onReset={resetDefaults}
            onProbe={() => void probeProvider()}
          />
        ) : null}
        {page === 'workspace' ? (
          <>
            <div
              className={`workspace${pinned && inspectorOpen ? ' workspace--pinned' : ''}${activityCollapsed ? ' workspace--focused' : ''}${activityOverlay ? ' workspace--overlay' : ''}`}
              style={{ '--rail-w': `${railWidth}px` } as CSSProperties}
            >
              {activityCollapsed ? (
                <div className="focus-rail">
                  <button type="button" className="btn btn--icon" aria-label="Expand activity" title="Expand activity" onClick={() => setActivityCollapsed(false)}><PanelLeft size={16} /></button>
                  <span className="focus-rail__label">Activity</span>
                </div>
              ) : (
                <div className="activity-pane">
                  <div className="activity-pane__resizer" aria-hidden="true" onPointerDown={startRailDrag} title="Resize activity rail" />
                  <ActivityRail
                    events={displayedEvents}
                    steps={steps.data ?? []}
                    filter={eventFilter}
                    onFilter={setEventFilter}
                    selectedStep={historicalStep}
                    onSelectStep={selectStep}
                    latestStep={latestStep}
                    omniscient={omniscient}
                    traces={traces.data ?? []}
                    onCollapse={() => setActivityCollapsed(true)}
                    hasNew={hasNew}
                    onJumpLatest={() => { setHasNew(false); const list = document.querySelector('.activity__list'); list?.scrollTo({ top: 0 }); }}
                  />
                </div>
              )}
              <div className={`canvas${traceOpen ? '' : ' trace-collapsed'}`} ref={canvasRef} style={canvasStyle}>
                <StagePanel
                  run={activeRun}
                  scenario={scenario}
                  state={currentState}
                  delegates={roster}
                  invocations={omniscient ? invocations.data : undefined}
                  omniscient={omniscient}
                  historicalStep={historicalStep}
                  selectedStep={selectedStep}
                  events={transcript}
                  pending={pending}
                  onSelectDelegate={selectDelegate}
                  onReadInTranscript={(eventId) => {
                    const step = stepFromId(eventId);
                    setHistoricalStep(step >= latestStep ? undefined : Math.max(1, step));
                    setAutoFollow(false);
                  }}
                  onInspectTab={openInspector}
                  onExport={() => { if (runId) void runCommand(runId, 'export'); }}
                  onCreateRun={() => navigate('runs')}
                />
                <div className="stage__resizer" aria-hidden="true" title="Drag to resize stage · double-click to reset" onPointerDown={startStageDrag} onDoubleClick={resetStageSplit} />
                {omniscient ? (
                  <TraceDetailsPanel traces={traces.data ?? []} delegates={roster} scopeStep={displayedStep} latestStep={latestStep} open={traceOpen} onOpenChange={setTraceOpen} />
                ) : (
                  <div className="canvas-placeholder">
                    <span>Trace details appear here in the omniscient view.</span>
                  </div>
                )}
              </div>
              {pinned && inspectorOpen ? (
                <InspectorDrawer
                  open={inspectorOpen}
                  pinned
                  onClose={() => setInspectorOpen(false)}
                  onTogglePin={() => setInspectorPinned(false)}
                  tab={tab}
                  onTab={setTab}
                  run={activeRun}
                  state={currentState}
                  step={displayedStep}
                  delegates={roster}
                  selectedDelegateId={selectedDelegate}
                  onDelegate={setDelegateId}
                  delegateDebug={delegateDebug.data}
                  context={context.data ?? []}
                  invocations={invocations.data ?? []}
                  calls={calls.data ?? []}
                  toolCalls={toolCalls.data ?? []}
                  traces={traces.data ?? []}
                  onStep={selectStep}
                  omniscient={omniscient}
                  transcript={transcriptLive}
                  transcriptLive={activeRun?.status === 'running'}
                  showTimes={showTimes}
                  showAnnotations={showAnnotations}
                  autoFollow={autoFollow}
                  onShowTimes={setShowTimes}
                  onShowAnnotations={setShowAnnotations}
                  onAutoFollow={setAutoFollow}
                />
              ) : null}
            </div>
            {activityOverlay ? <div className="activity-scrim" aria-hidden="true" onClick={() => setActivityOverlay(false)} /> : null}
            {inspectorOpen && !pinned ? (
              <InspectorDrawer
                open={inspectorOpen}
                pinned={false}
                onClose={() => setInspectorOpen(false)}
                onTogglePin={() => setInspectorPinned(true)}
                tab={tab}
                onTab={setTab}
                run={activeRun}
                state={currentState}
                step={displayedStep}
                delegates={roster}
                selectedDelegateId={selectedDelegate}
                onDelegate={setDelegateId}
                delegateDebug={delegateDebug.data}
                  context={context.data ?? []}
                  invocations={invocations.data ?? []}
                  calls={calls.data ?? []}
                  toolCalls={toolCalls.data ?? []}
                  traces={traces.data ?? []}
                  onStep={selectStep}
                  omniscient={omniscient}
                  transcript={transcriptLive}
                  transcriptLive={activeRun?.status === 'running'}
                  showTimes={showTimes}
                  showAnnotations={showAnnotations}
                  autoFollow={autoFollow}
                  onShowTimes={setShowTimes}
                  onShowAnnotations={setShowAnnotations}
                  onAutoFollow={setAutoFollow}
                />
            ) : null}
          </>
        ) : null}
      </main>
      {page === 'workspace' ? (
        <CommandBar
          run={activeRun}
          live={live}
          displayedStep={displayedStep}
          latestStep={latestStep}
          pending={pending}
          onBack={() => setHistoricalStep(Math.max(1, displayedStep - 1))}
          onForward={() => selectStep(displayedStep + 1)}
          onLive={() => setHistoricalStep(undefined)}
          onCommand={command}
          onPalette={() => setPaletteOpen(true)}
          onExport={() => { if (runId) void runCommand(runId, 'export'); }}
          onInspectError={() => openInspector('calls')}
          onInspect={() => openInspector('overview')}
        />
      ) : null}
      {notice ? <div className="notice-toast" role="status"><CheckCircle2 size={16} />{notice}</div> : null}
      {commandError ? (
        <div className="cmd-error" role="alert"><AlertCircle size={16} /><span>{commandError}</span><button type="button" onClick={() => setCommandError(undefined)} aria-label="Dismiss error"><X size={15} /></button></div>
      ) : null}
      <CommandPalette
        open={paletteOpen}
        query={paletteQuery}
        run={activeRun}
        live={live}
        onQuery={setPaletteQuery}
        onClose={() => { setPaletteOpen(false); setPaletteQuery(''); }}
        onCommand={command}
        onNavigate={navigate}
        onReturnLive={() => setHistoricalStep(undefined)}
        onMode={setOmniscient}
      />
      <div className="live-region" aria-live="polite">Run status: {activeRun?.status ?? 'No run'}. Committed step {latestStep}.</div>
    </div>
  );
}
