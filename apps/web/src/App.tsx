import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, X } from 'lucide-react';
import type { CSSProperties } from 'react';
import { queryClient } from './query.js';
import { AppHeader } from './components/AppHeader.js';
import { WorkspaceBar } from './components/WorkspaceBar.js';
import type { RailAlert } from './components/WorkspaceBar.js';
import { ActivityRail } from './components/ActivityRail.js';
import { CommitteePanel } from './components/CommitteePanel.js';
import { DelegatesPanel } from './components/DelegatesPanel.js';
import { TranscriptDestination } from './components/TranscriptDestination.js';
import { DiagnosticsPanel } from './components/DiagnosticsPanel.js';
import { CommandDock } from './components/CommandDock.js';
import { CommandPalette } from './components/CommandPalette.js';
import { RunsPage } from './components/RunsPage.js';
import { CreateRunSheet } from './components/CreateRunSheet.js';
import { RunDetailsSheet } from './components/RunDetailsSheet.js';
import { SettingsPage } from './components/SettingsPage.js';
import { SideSheet } from './components/primitives.js';
import { fallbackDraft, request, settingsStorageKey, stepFromId } from './lib.js';
import { clockText, contextPct } from './present.js';
import type {
  ContextReading,
  Delegate,
  DelegateDebug,
  DiagTab,
  DraftSettings,
  EventFilter,
  Invocation,
  InvocationTrace,
  Page,
  ProceduralState,
  ProviderMessage,
  ResolutionStep,
  Run,
  RuntimeSettings,
  ScenarioSummary,
  ToolCallRecord,
  TraceEvent,
  WorkspaceDest,
} from './types.js';

const selectedRunKey = 'mun-harness:selected-run';
const railWidthKey = 'mun-harness:rail-width';
const activityStateKey = 'mun-harness:activity-state';
const destKey = 'mun-harness:dest';

const DEFAULT_ACTIVITY: Record<WorkspaceDest, 'pinned' | 'hidden'> = {
  committee: 'pinned',
  delegates: 'hidden',
  transcript: 'hidden',
  diagnostics: 'hidden',
};

/** Rail is pinned only at wide widths (directive §5.3, §16.2). */
const WIDE_QUERY = '(min-width: 1440px)';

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

function restoreDest(): WorkspaceDest {
  const value = localStorage.getItem(destKey);
  return value === 'delegates' || value === 'transcript' || value === 'diagnostics' ? value : 'committee';
}

function restoreActivityState(): Record<WorkspaceDest, 'pinned' | 'hidden'> {
  try {
    const parsed = JSON.parse(localStorage.getItem(activityStateKey) ?? '{}') as Partial<Record<WorkspaceDest, 'pinned' | 'hidden'>>;
    return { ...DEFAULT_ACTIVITY, ...parsed };
  } catch {
    return { ...DEFAULT_ACTIVITY };
  }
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

/** An activity error/call alert appears in the virtual list header area of the strip. */
export function App() {
  const savedDraft = useMemo(restoreDraft, []);
  const restoredRun = useMemo(restoreSelectedRun, []);
  const [runId, setRunId] = useState<string | undefined>(restoredRun?.id);
  const [selectedRun, setSelectedRun] = useState<Run | undefined>(restoredRun);
  const [page, setPage] = useState<Page>(pageFromHash);
  const [omniscient, setOmniscient] = useState(true);
  const [historicalStep, setHistoricalStep] = useState<number | undefined>();
  const [traceActor, setTraceActor] = useState<string | undefined>();
  const [eventFilter, setEventFilter] = useState<EventFilter>('all');
  const [dest, setDest] = useState<WorkspaceDest>(restoreDest);
  const [diagTab, setDiagTab] = useState<DiagTab>('state');
  const [delegateId, setDelegateId] = useState<string | undefined>();
  const [scenarioId, setScenarioId] = useState('paros-2024');
  const [seed, setSeed] = useState('');
  const [mode, setMode] = useState<'mock' | 'provider'>('mock');
  const [mockProfile, setMockProfile] = useState<'happy_path' | 'no_action' | 'fault_injection'>('happy_path');
  const [draft, setDraft] = useState<DraftSettings>(savedDraft ?? fallbackDraft);
  const [hasSavedDraft, setHasSavedDraft] = useState(Boolean(savedDraft));
  const [savedBaseline, setSavedBaseline] = useState<DraftSettings | undefined>(savedDraft);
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
  const [activityOverlay, setActivityOverlay] = useState(false);
  const [activityState, setActivityState] = useState<Record<WorkspaceDest, 'pinned' | 'hidden'>>(restoreActivityState);
  const [railWidth, setRailWidth] = useState(restoreNumber(railWidthKey, 304));
  const [createSheetOpen, setCreateSheetOpen] = useState(false);
  const [detailsRun, setDetailsRun] = useState<Run | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [hasNew, setHasNew] = useState(false);
  const [wide, setWide] = useState(() => window.matchMedia(WIDE_QUERY).matches);
  const lastEventCount = useRef(0);

  useEffect(() => {
    const media = window.matchMedia(WIDE_QUERY);
    const onChange = () => setWide(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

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
  const delegateDebug = useQuery({ queryKey: ['delegate-debug', runId, selectedDelegate], queryFn: () => request<DelegateDebug>(`/api/v1/runs/${runId}/delegates/${selectedDelegate}/debug`), enabled: Boolean(runId && selectedDelegate && omniscient && dest === 'delegates') });
  const currentState = state.data;
  const latestStep = activeRun?.stepSeq ?? 0;
  const displayedStep = historicalStep ?? latestStep;
  const live = historicalStep === undefined;
  const selectedStep = steps.data?.find((item) => item.stepSeq === historicalStep);
  const displayedEvents = useMemo(() => events.data ?? [], [events.data]);
  // The transcript is a document: chronologically complete so the destination can mark future entries in historical mode.
  const transcript = useMemo(() => displayedEvents.filter((item) => item.visibility === 'public'), [displayedEvents]);

  useEffect(() => {
    if (events.data && events.data.length > lastEventCount.current) {
      if (lastEventCount.current > 0 && !live) setHasNew(true);
      lastEventCount.current = events.data.length;
    }
  }, [events.data, live]);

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
  useEffect(() => { localStorage.setItem(railWidthKey, String(railWidth)); }, [railWidth]);
  useEffect(() => { localStorage.setItem(destKey, dest); }, [dest]);
  useEffect(() => { localStorage.setItem(activityStateKey, JSON.stringify(activityState)); }, [activityState]);

  useEffect(() => {
    if (!runId) return;
    const stream = new EventSource(`/api/v1/runs/${runId}/stream`);
    const invalidate = () => void queryClient.invalidateQueries();
    const eventTypes = ['run.status_changed', 'step.committed', 'pause.requested', 'export.ready', 'run.error'];
    for (const eventType of eventTypes) stream.addEventListener(eventType, invalidate);
    return () => { for (const eventType of eventTypes) stream.removeEventListener(eventType, invalidate); stream.close(); };
  }, [runId]);

  const startRailDrag = (event: React.PointerEvent) => {
    event.preventDefault();
    const pane = event.currentTarget.parentElement;
    if (!pane) return;
    const rect = pane.getBoundingClientRect();
    const apply = (clientX: number) => {
      setRailWidth(Math.round(Math.min(Math.max(clientX - rect.left, 264), 344)));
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
    setTraceActor(undefined);
    setEventFilter('all');
    setDelegateId(undefined);
    setAutoFollow(true);
    setDiagTab('state');
    setDest('committee');
    navigate('workspace');
  };

  const selectStep = (step: number, actorId?: string) => {
    setHistoricalStep(step >= latestStep ? undefined : Math.max(1, step));
    setTraceActor(actorId);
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
    setSavedBaseline(draft);
    setSettingsNotice('Defaults saved for new runs.');
  };

  const resetDefaults = () => {
    localStorage.removeItem(settingsStorageKey);
    setHasSavedDraft(false);
    setSavedBaseline(undefined);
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
      setNotice(next ? 'Omniscient Debug is active.' : 'Public View is active.');
      return next;
    });
    window.setTimeout(() => setNotice(undefined), 4000);
  };

  const goCalls = () => { setDest('diagnostics'); setDiagTab('calls'); };
  const goState = () => { setDest('diagnostics'); setDiagTab('state'); };

  const alerts = useMemo<RailAlert[]>(() => {
    const result: RailAlert[] = [];
    if (pending === 'pause') result.push({ kind: 'info', label: 'Pause requested' });
    if (activeRun?.status === 'failed') result.push({ kind: 'error', label: 'Run failed', onClick: goCalls });
    if (omniscient && context.data) {
      const warned = [...context.data].filter((reading) => ['warning', 'compact', 'hard_stop'].includes(reading.level)).at(-1);
      if (warned) {
        const country = roster.find((item) => item.id === warned.delegateId)?.country ?? warned.delegateId;
        const pct = Math.round(contextPct(warned.estimatedTokens) * 10) / 10;
        result.push({ kind: 'warning', label: `Context ${pct}% · ${country}`, onClick: goCalls });
      }
    }
    if (omniscient && invocations.data?.some((item) => item.status === 'failed')) {
      const count = invocations.data.filter((item) => item.status === 'failed').length;
      result.push({ kind: 'error', label: `${count} failed invocation${count === 1 ? '' : 's'}`, onClick: goCalls });
    }
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, activeRun?.status, omniscient, context.data, invocations.data, roster]);

  const activityPinned = dest === 'committee' && activityState.committee === 'pinned' && wide;

  const openActivity = () => setActivityOverlay(true);
  const closeActivity = () => setActivityOverlay(false);

  const toggleActivity = () => {
    if (dest === 'committee' && wide) {
      setActivityState((current) => ({ ...current, committee: activityState.committee === 'pinned' ? 'hidden' : 'pinned' }));
    } else {
      openActivity();
    }
  };

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setPaletteOpen(true); return; }
      if (event.key === 'Escape') {
        setPaletteOpen(false);
        if (activityOverlay) { setActivityOverlay(false); return; }
        if (createSheetOpen) { setCreateSheetOpen(false); return; }
        setCommandError(undefined);
        return;
      }
      if (isTextInput(event.target) || page !== 'workspace') return;
      if (event.key === ' ' && activeRun?.status === 'paused' && live && !pending) { event.preventDefault(); command('advance_one_step'); }
      if (event.key === 'Enter' && event.shiftKey && live && !pending) { event.preventDefault(); command('run_to_pause'); }
      if (event.key.toLowerCase() === 'p' && live && !pending) { event.preventDefault(); command('pause'); }
      if (event.key.toLowerCase() === 'i') { event.preventDefault(); setDest('committee'); }
      if (event.key.toLowerCase() === 'a') { event.preventDefault(); toggleActivity(); }
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  });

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
      runtime={settings.data}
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

  const activityRailProps = {
    events: displayedEvents,
    steps: steps.data ?? [],
    filter: eventFilter,
    onFilter: setEventFilter,
    selectedStep: historicalStep,
    onSelectStep: selectStep,
    latestStep,
    omniscient,
    traces: traces.data ?? [],
    onCollapse: () => {
      setActivityState((current) => ({ ...current, committee: 'hidden' }));
      closeActivity();
    },
    hasNew,
    onJumpLatest: () => { setHasNew(false); const list = document.querySelector('.activity__list'); list?.scrollTo({ top: 0 }); },
  };

  const activity = (
    <ActivityRail
      {...activityRailProps}
    />
  );

  const committeeShared = {
    run: activeRun,
    state: currentState,
    delegates: roster,
    events: displayedEvents,
    traces: traces.data ?? [],
    invocations: invocations.data ?? [],
    selectedStep,
    historicalStep,
    live,
    displayedStep,
    latestStep,
    omniscient,
    pending,
    onReadInTranscript: (eventId: string) => {
      const step = stepFromId(eventId);
      setHistoricalStep(step >= latestStep ? undefined : Math.max(1, step));
      setTraceActor(undefined);
      setAutoFollow(false);
      setDest('transcript');
    },
    onOpenEvent: (step: number) => selectStep(step),
    onOpenRunDetails: () => setDetailsRun(activeRun),
    onViewTranscript: () => setDest('transcript'),
    onExport: () => { if (runId) void runCommand(runId, 'export'); },
    onInspectCalls: goCalls,
    onInspectState: goState,
    onCreateRun: () => navigate('runs'),
  };

  return (
    <div className={`app-shell${page === 'workspace' ? ' app-shell--workspace' : ''}`}>
      <AppHeader
        page={page}
        onNavigate={navigate}
        run={activeRun}
        scenario={scenario}
        rosterSize={activeRun?.config.rosterSize}
        omniscient={omniscient}
        onToggleMode={toggleMode}
        onPalette={() => setPaletteOpen(true)}
        onMore={(action) => {
          if (action === 'settings') navigate('settings');
          if (action === 'export' && activeRun) void runCommand(activeRun.id, 'export');
          if (action === 'integrity') { setDest('diagnostics'); setDiagTab('integrity'); }
          if (action === 'config') navigate('runs');
        }}
      />
      {page === 'workspace' ? (
        <WorkspaceBar
          dest={dest}
          onDest={(next) => { setDest(next); if (next !== 'committee' && dest === 'committee') setTraceActor(undefined); }}
          phase={activeRun?.phase}
          clock={clockText(activeRun, currentState)}
          step={displayedStep}
          latestStep={latestStep}
          live={live}
          alerts={alerts}
          activityPinned={activityPinned}
          onToggleActivity={toggleActivity}
        />
      ) : null}
      <main id="main-content" className={page === 'workspace' ? 'route-main ws-route' : 'route-page'}>
        {page === 'runs' ? (
          <div className="route-page__inner">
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
          </div>
        ) : null}
        {page === 'settings' ? (
          <div className="route-page__inner">
            <SettingsPage
              settings={settings.data}
              draft={draft}
              dirty={draftIsDirty(draft, savedBaseline, settings.data)}
              notice={settingsNotice}
              probeResult={probeResult}
              pending={pending}
              onProvider={(name, value) => setDraft((current) => ({ ...current, provider: { ...current.provider, [name]: value } }))}
              onLimit={(name, value) => setDraft((current) => ({ ...current, limits: { ...current.limits, [name]: value } }))}
              onSave={saveDefaults}
              onReset={resetDefaults}
              onProbe={() => void probeProvider()}
            />
          </div>
        ) : null}
        {page === 'workspace' ? (
          <div className={`ws-main${activityPinned ? ' ws-main--with-rail' : ''}`} style={{ '--rail-w': `${railWidth}px` } as CSSProperties}>
            {activityPinned ? (
              <div className="activity-slot">
                <div
                  className="activity-pane__resizer"
                  aria-hidden="true"
                  onPointerDown={startRailDrag}
                  title="Resize activity rail"
                />
                {activity}
              </div>
            ) : null}
            <div className="dest-slot">
              {dest === 'committee' ? <CommitteePanel {...committeeShared} /> : null}
              {dest === 'delegates' ? (
                <DelegatesPanel
                  delegates={roster}
                  selectedId={selectedDelegate}
                  onSelect={(id: string) => setDelegateId(id)}
                  run={activeRun}
                  state={currentState}
                  invocations={invocations.data ?? []}
                  delegateDebug={delegateDebug.data}
                  context={context.data ?? []}
                  events={transcript}
                  omniscient={omniscient}
                  onInspectCalls={(id: string) => { setDelegateId(id); goCalls(); }}
                  onOpenTranscript={(step?: number) => {
                    setAutoFollow(false);
                    if (step !== undefined) setHistoricalStep(step >= latestStep ? undefined : Math.max(1, step));
                    setDest('transcript');
                  }}
                />
              ) : null}
              {dest === 'transcript' ? (
                <TranscriptDestination
                  events={transcript}
                  delegates={roster}
                  showTimes={showTimes}
                  showAnnotations={showAnnotations}
                  autoFollow={autoFollow}
                  live={live}
                  selectedStep={historicalStep}
                  onSelectStep={(step: number) => selectStep(step)}
                  onShowTimes={setShowTimes}
                  onShowAnnotations={setShowAnnotations}
                  onAutoFollow={setAutoFollow}
                  onJumpLatest={() => { setAutoFollow(true); setHistoricalStep(undefined); }}
                />
              ) : null}
              {dest === 'diagnostics' ? (
                <DiagnosticsPanel
                  tab={diagTab}
                  onTab={setDiagTab}
                  run={activeRun}
                  state={currentState}
                  delegates={roster}
                  context={context.data ?? []}
                  invocations={invocations.data ?? []}
                  traces={traces.data ?? []}
                  calls={calls.data ?? []}
                  toolCalls={toolCalls.data ?? []}
                  events={displayedEvents}
                  steps={steps.data ?? []}
                  historicalStep={historicalStep}
                  selectedStep={selectedStep}
                  live={live}
                  displayedStep={displayedStep}
                  omniscient={omniscient}
                  onStep={(step: number) => selectStep(step)}
                  onSelectDelegate={(id: string) => { setDelegateId(id); setDest('delegates'); }}
                />
              ) : null}
            </div>
          </div>
        ) : null}
      </main>
      {page === 'workspace' ? (
        <CommandDock
          run={activeRun}
          live={live}
          displayedStep={displayedStep}
          latestStep={latestStep}
          pending={pending}
          onBack={() => setHistoricalStep(Math.max(1, displayedStep - 1))}
          onForward={() => selectStep(displayedStep + 1)}
          onLive={() => { setHistoricalStep(undefined); setAutoFollow(true); }}
          onCommand={command}
          onInspectError={goCalls}
        />
      ) : null}
      {!activityPinned && page === 'workspace' ? (
        <SideSheet
          open={activityOverlay}
          onClose={closeActivity}
          title="Activity"
          width={344}
          maxWidth={344}
          level={1}
          footer={undefined}
        >
          <div className="activity-overlay-body">
            <ActivityRail
              {...activityRailProps}
              variant="overlay"
            />
          </div>
        </SideSheet>
      ) : null}
      <RunDetailsSheet
        open={detailsRun !== undefined}
        run={detailsRun}
        onClose={() => setDetailsRun(undefined)}
        onOpen={selectRun}
        onResume={(item) => void runCommand(item.id, 'resume')}
        onExport={(item) => void runCommand(item.id, 'export')}
      />
      {notice ? <div className="notice-toast" role="status"><CheckCircle2 size={16} />{notice}</div> : null}
      {commandError ? (
        <div className="cmd-error" role="alert"><AlertCircle size={16} /><span>{commandError}</span><button type="button" onClick={() => setCommandError(undefined)} aria-label="Dismiss error"><X size={15} /></button></div>
      ) : null}
      <CommandPalette
        open={paletteOpen}
        query={paletteQuery}
        onQuery={setPaletteQuery}
        onClose={() => { setPaletteOpen(false); setPaletteQuery(''); }}
        run={activeRun}
        live={live}
        onCommand={command}
        onNavigate={navigate}
        onReturnLive={() => { setHistoricalStep(undefined); setAutoFollow(true); }}
        onBack={() => setHistoricalStep(Math.max(1, displayedStep - 1))}
        onMode={setOmniscient}
        onDest={setDest}
        onDiagTab={setDiagTab}
      />
      <div className="live-region" aria-live="polite">Run status: {activeRun?.status ?? 'No run'}. Committed step {latestStep}.</div>
    </div>
  );
}

/** Dirty = draft differs from the baseline (saved defaults, else server runtime). */
function draftIsDirty(draft: DraftSettings, saved: DraftSettings | undefined, runtime: RuntimeSettings | undefined): boolean {
  const baseline = saved ?? (runtime ? draftFromRuntime(runtime) : undefined);
  if (!baseline) return false;
  return JSON.stringify(draft) !== JSON.stringify(baseline);
}

export type { RailAlert };
