import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, X } from 'lucide-react';
import { queryClient } from './query.js';
import { AppHeader } from './components/AppHeader.js';
import { CommitteeWorkspacePage } from './components/CommitteeWorkspacePage.js';
import type { InspectorSelection } from './components/CommitteeWorkspacePage.js';
import type { ViewCursor } from './types.js';
import { DiagnosticsPanel } from './components/DiagnosticsPanel.js';
import { CommandPalette } from './components/CommandPalette.js';
import { RunsPage } from './components/RunsPage.js';
import { CreateRunSheet } from './components/CreateRunSheet.js';
import { RunDetailsSheet } from './components/RunDetailsSheet.js';
import { SubstreamsSection } from './components/SubstreamsSection.js';
import { SettingsPage } from './components/SettingsPage.js';
import { fallbackDraft, operatorToken, request, settingsStorageKey } from './lib.js';
import type {
  ChairCapabilities,
  CommitteeDocumentView,
  ContextReading,
  ControlAction,
  Delegate,
  DelegateDebug,
  DiagTab,
  DraftSettings,
  Invocation,
  InvocationTrace,
  Page,
  ProceduralState,
  ProviderMessage,
  ResolutionStep,
  Run,
  RunControlView,
  RuntimeSettings,
  ScenarioSummary,
  StreamMoment,
  StreamSnapshot,
  SubstreamDetail,
  SubstreamSummary,
  ToolCallRecord,
  TraceEvent,
} from './types.js';

const selectedRunKey = 'mun-harness:selected-run';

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

function pageFromHash(): Page {
  if (window.location.hash === '#runs') return 'runs';
  if (window.location.hash === '#settings') return 'settings';
  if (window.location.hash === '#diagnostics') return 'diagnostics';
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

export function App() {
  const savedDraft = useMemo(restoreDraft, []);
  const restoredRun = useMemo(restoreSelectedRun, []);
  const [runId, setRunId] = useState<string | undefined>(restoredRun?.id);
  const [selectedRun, setSelectedRun] = useState<Run | undefined>(restoredRun);
  const [page, setPage] = useState<Page>(pageFromHash);
  // §19.4: ONE shared view cursor — state query, delegate memory, selected
  // step, activity classification, and control enablement all derive from it.
  const [cursor, setCursor] = useState<ViewCursor>({ mode: 'live' });
  const historicalStep = cursor.mode === 'historical' ? cursor.stepSeq : undefined;
  const [traceActor, setTraceActor] = useState<string | undefined>();
  const [diagTab, setDiagTab] = useState<DiagTab>('state');
  const [selection, setSelection] = useState<InspectorSelection>({ kind: 'none' });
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
  const [createSheetOpen, setCreateSheetOpen] = useState(false);
  const [detailsRun, setDetailsRun] = useState<Run | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  // Phase-4 §UI: the selected substream room; only its private data is fetched.
  const [selectedRoomId, setSelectedRoomId] = useState<string | undefined>();
  // §UI: the delegate the operator acts as inside a room — the room query
  // sends it as X-MUN-Delegate so myOpportunities carries that delegate's
  // open turns and the action/submission posts name the same actor.
  const [representedDelegateId, setRepresentedDelegateId] = useState<string | undefined>();

  const runs = useQuery({ queryKey: ['runs'], queryFn: () => request<Run[]>('/api/v1/runs') });
  const scenarios = useQuery({ queryKey: ['scenarios'], queryFn: () => request<ScenarioSummary[]>('/api/v1/scenarios') });
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => request<RuntimeSettings>('/api/v1/settings') });
  const run = useQuery({ queryKey: ['run', runId], queryFn: () => request<Run>(`/api/v1/runs/${runId}`), enabled: Boolean(runId) });
  const events = useQuery({ queryKey: ['events', runId], queryFn: () => request<TraceEvent[]>(`/api/v1/runs/${runId}/events`), enabled: Boolean(runId) });
  const state = useQuery({ queryKey: ['state', runId, historicalStep], queryFn: () => request<ProceduralState>(`/api/v1/runs/${runId}/state${historicalStep === undefined ? '' : `?stepSeq=${historicalStep}`}`), enabled: Boolean(runId), refetchInterval: 1500 });
  const steps = useQuery({ queryKey: ['steps', runId], queryFn: () => request<ResolutionStep[]>(`/api/v1/runs/${runId}/steps`), enabled: Boolean(runId) });
  const delegates = useQuery({ queryKey: ['delegates', runId], queryFn: () => request<Delegate[]>(`/api/v1/runs/${runId}/delegates`), enabled: Boolean(runId) });
  const context = useQuery({ queryKey: ['context', runId], queryFn: () => request<ContextReading[]>(`/api/v1/runs/${runId}/context`), enabled: Boolean(runId) });
  const invocations = useQuery({ queryKey: ['invocations', runId], queryFn: () => request<Invocation[]>(`/api/v1/runs/${runId}/invocations`), enabled: Boolean(runId) });
  const calls = useQuery({ queryKey: ['calls', runId], queryFn: () => request<ProviderMessage[]>(`/api/v1/runs/${runId}/provider-calls`), enabled: Boolean(runId) });
  const toolCalls = useQuery({ queryKey: ['tool-calls', runId], queryFn: () => request<ToolCallRecord[]>(`/api/v1/runs/${runId}/tool-calls`), enabled: Boolean(runId) });
  const traces = useQuery({ queryKey: ['traces', runId], queryFn: () => request<InvocationTrace[]>(`/api/v1/runs/${runId}/traces`), enabled: Boolean(runId) });
  // §10.3: page ALL initial moments (the server clamps a page to 200); never
  // silently keep only the latest N.
  const stream = useQuery({ queryKey: ['stream', runId], queryFn: () => fetchAllMoments(runId!), enabled: Boolean(runId) });
  // §3.4: the persistent control view is the lifecycle source of truth; the
  // UI polls it so reload and active execution reconstruct exactly.
  const control = useQuery({ queryKey: ['control', runId], queryFn: () => request<RunControlView>(`/api/v2/runs/${runId}/control`), enabled: Boolean(runId), refetchInterval: 1500 });
  const chairCapabilities = useQuery({ queryKey: ['chair-capabilities', runId], queryFn: () => request<ChairCapabilities>(`/api/v2/runs/${runId}/chair-capabilities`), enabled: Boolean(runId), retry: 1 });
  const documents = useQuery({ queryKey: ['documents', runId], queryFn: () => request<CommitteeDocumentView[]>(`/api/v2/runs/${runId}/documents`), enabled: Boolean(runId), refetchInterval: 2000 });
  // Phase-4 §UI: operator lobby (public rooms in a public build, all rooms in
  // an operator build) plus the selected room's private detail. Messages for
  // the selected room poll inside SubstreamRoom; nothing else is fetched.
  const substreams = useQuery({
    queryKey: ['substreams', runId],
    queryFn: () => request<{ rooms: SubstreamSummary[] }>(`/api/v2/runs/${runId}/substreams`),
    enabled: Boolean(runId),
  });
  const rooms = substreams.data?.rooms ?? [];
  const selectedRoomExists = selectedRoomId !== undefined && rooms.some((room) => room.id === selectedRoomId);
  const effectiveSelectedRoomId = selectedRoomExists ? selectedRoomId : undefined;
  const substream = useQuery({
    queryKey: ['substream', runId, effectiveSelectedRoomId, representedDelegateId],
    queryFn: () => request<SubstreamDetail>(`/api/v2/runs/${runId}/substreams/${effectiveSelectedRoomId}`, {
      headers: representedDelegateId ? { 'X-MUN-Delegate': representedDelegateId } : {},
    }),
    enabled: Boolean(runId && effectiveSelectedRoomId),
  });

  // §10.3: fetch the full snapshot by paging until hasMore=false.
  const fetchAllMoments = async (targetRunId: string): Promise<StreamSnapshot> => {
    const pageSize = 200;
    let offset = 0;
    const all: StreamMoment[] = [];
    let latest = 0;
    for (;;) {
      const page = await request<StreamSnapshot>(`/api/v2/runs/${targetRunId}/stream?after=${offset}&limit=${pageSize}`);
      all.push(...page.moments);
      latest = page.latestStreamSeq;
      if (!page.hasMore || page.moments.length === 0) {
        return { runId: targetRunId, offset, limit: pageSize, total: page.total, hasMore: false, latestStreamSeq: latest, moments: all };
      }
      offset += page.moments.length;
    }
  };

  const activeRun = run.data ?? selectedRun;
  const roster = delegates.data ?? [];
  const scenario = scenarios.data?.find((item) => item.id === activeRun?.config.scenarioId);
  const selectedDelegateId = selection.kind === 'delegate' ? selection.delegateId : roster[0]?.id;
  // §19.5: while inspecting history, the delegate memory is bounded to the
  // revision committed at or before the selected step — never future state.
  const delegateDebug = useQuery({
    queryKey: ['delegate-debug', runId, selectedDelegateId, historicalStep],
    queryFn: () => request<DelegateDebug>(`/api/v1/runs/${runId}/delegates/${selectedDelegateId}/debug${historicalStep === undefined ? '' : `?stepSeq=${historicalStep}`}`),
    enabled: Boolean(runId && selectedDelegateId && selection.kind === 'delegate'),
  });
  const currentState = state.data;
  const latestStep = activeRun?.stepSeq ?? 0;

  useEffect(() => {
    const sync = () => setPage(pageFromHash());
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  useEffect(() => {
    if (!runId && runs.data?.[0]) { setRunId(runs.data[0].id); setSelectedRun(runs.data[0]); }
  }, [runId, runs.data]);
  useEffect(() => { if (run.data) setSelectedRun(run.data); }, [run.data]);
  useEffect(() => { setSelectedRoomId(undefined); setRepresentedDelegateId(undefined); }, [runId]);
  useEffect(() => { if (representedDelegateId === undefined) setRepresentedDelegateId(roster[0]?.id); }, [representedDelegateId, roster]);
  useEffect(() => { if (selectedRun) sessionStorage.setItem(selectedRunKey, JSON.stringify(selectedRun)); }, [selectedRun]);
  useEffect(() => { if (settings.data && !hasSavedDraft) setDraft(draftFromRuntime(settings.data)); }, [hasSavedDraft, settings.data]);

  // v2 live stream (§20.2, §21.1): server pushes moment deltas keyed by
  // moment id + revision; the stream cache is patched in place and only the
  // affected resources are invalidated. The first message of a connect is
  // the tail of the replay batch (the server already applied everything
  // past Last-Event-ID), so it only triggers one stream refetch. Invalidations
  // are coalesced: a connect replays up to 2000 events, and a step commit
  // alone fans out into hundreds of messages; per-message refetches would
  // storm the API.
  // §F2: the live stream never carries a ?view flag. EventSource cannot set
  // Authorization headers, so an operator build exchanges its principal for a
  // short-lived signed stream ticket (scoped to run + view + expiry); a
  // public build connects without one. Errors close the socket and reconnect
  // with a fresh ticket, so an expired ticket never silently downgrades the
  // stream to public.
  useEffect(() => {
    if (!runId) return;
    let disposed = false;
    let stream: EventSource | null = null;
    let retryTimer: number | undefined;
    const attachStream = (source: EventSource) => {
      let connected = false;
      const pendingKeys = new Set<string>();
      let flushTimer: number | undefined;
      // Moment deltas are merged in batches: a connect replays a large
      // backlog, and patching the cache per message would re-render the
      // whole stream view hundreds of times (each patch changes the moments
      // array).
      const momentBuffer: StreamMoment[] = [];
      let patchTimer: number | undefined;
      const flushMoments = () => {
        if (momentBuffer.length === 0) return;
        const batch = momentBuffer.splice(0, momentBuffer.length);
        queryClient.setQueryData<StreamSnapshot | undefined>(['stream', runId], (current) => {
          if (!current) return current;
          let next = current.moments.slice();
          let latest = current.latestStreamSeq;
          let changed = false;
          for (const moment of batch) {
            const index = next.findIndex((item) => item.id === moment.id);
            if (index >= 0 && next[index]!.revision >= moment.revision) continue;
            if (index >= 0) next[index] = moment;
            else next.push(moment);
            changed = true;
            latest = Math.max(latest, moment.lastStreamSeq);
          }
          if (!changed) return current;
          next.sort((a, b) => a.firstStreamSeq - b.firstStreamSeq || a.lastStreamSeq - b.lastStreamSeq);
          return { ...current, moments: next, latestStreamSeq: latest };
        });
      };
      const scheduleInvalidate = (key: string[]) => {
        pendingKeys.add(JSON.stringify(key));
        if (flushTimer !== undefined) return;
        flushTimer = window.setTimeout(() => {
          flushTimer = undefined;
          const keys = [...pendingKeys].map((keyText) => JSON.parse(keyText) as string[]);
          pendingKeys.clear();
          for (const key of keys) void queryClient.invalidateQueries({ queryKey: key });
        }, 250);
      };
      const handle = (message: MessageEvent<string>) => {
        let data: { moment?: StreamMoment; streamSeq?: number } | undefined;
        try {
          data = JSON.parse(message.data) as { moment?: StreamMoment; streamSeq?: number };
        } catch {
          return;
        }
        if (!connected) {
          connected = true;
          scheduleInvalidate(['stream', runId]);
          return;
        }
        const moment = data?.moment;
        if (moment) {
          momentBuffer.push(moment);
          if (patchTimer === undefined) {
            patchTimer = window.setTimeout(() => {
              patchTimer = undefined;
              flushMoments();
            }, 250);
          }
        }
        if (message.type === 'step.committed') {
          scheduleInvalidate(['steps', runId]);
          scheduleInvalidate(['step-detail', runId]);
          scheduleInvalidate(['events', runId]);
          // §Phase-7: procedural state, chair capabilities, and documents
          // change with every committed step — the panel and session header
          // must never serve stale facts.
          scheduleInvalidate(['state', runId]);
          scheduleInvalidate(['chair-capabilities', runId]);
          scheduleInvalidate(['documents', runId]);
          // Committed v1 records the stream card model reads (Phase 9: the
          // dual-write period is over; these stay as the audit source).
          scheduleInvalidate(['invocations', runId]);
          scheduleInvalidate(['tool-calls', runId]);
          scheduleInvalidate(['context', runId]);
          scheduleInvalidate(['traces', runId]);
          scheduleInvalidate(['substreams', runId]);
          scheduleInvalidate(['substream', runId]);
        } else if (message.type === 'run.status_changed' || message.type === 'run.control_updated') {
          scheduleInvalidate(['run', runId]);
          scheduleInvalidate(['events', runId]);
          scheduleInvalidate(['invocations', runId]);
          scheduleInvalidate(['substreams', runId]);
          scheduleInvalidate(['substream', runId]);
        } else if (message.type === 'activity.updated') {
          scheduleInvalidate(['activity', runId]);
        } else if (message.type.startsWith('trace.node')) {
          scheduleInvalidate(['activity-trace', runId]);
        }
      };
      const eventTypes = ['stream.moment_added', 'stream.moment_updated', 'activity.updated', 'trace.node_added', 'trace.node_updated', 'trace.node_completed', 'step.committed', 'run.control_updated', 'run.status_changed'];
      for (const eventType of eventTypes) source.addEventListener(eventType, handle);
      return () => {
        for (const eventType of eventTypes) source.removeEventListener(eventType, handle);
        if (flushTimer !== undefined) window.clearTimeout(flushTimer);
        if (patchTimer !== undefined) window.clearTimeout(patchTimer);
      };
    };
    const openWith = (url: string) => {
      if (disposed) return;
      const source = new EventSource(url);
      const detach = attachStream(source);
      source.onerror = () => {
        source.close();
        detach();
        if (!disposed && retryTimer === undefined) retryTimer = window.setTimeout(connect, 1000);
      };
      stream = source;
    };
    const connect = () => {
      if (disposed) return;
      retryTimer = undefined;
      const token = operatorToken();
      if (!token) {
        openWith(`/api/v2/runs/${runId}/live`);
        return;
      }
      void request<{ ticket: string }>(`/api/v1/runs/${runId}/stream-ticket`, { method: 'POST', body: JSON.stringify({}) })
        .then(({ ticket }) => openWith(`/api/v2/runs/${runId}/live?ticket=${encodeURIComponent(ticket)}`))
        .catch(() => {
          if (!disposed && retryTimer === undefined) retryTimer = window.setTimeout(connect, 2000);
        });
    };
    connect();
    return () => {
      disposed = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      stream?.close();
      stream = null;
    };
  }, [runId]);

  const navigate = (next: Page) => {
    window.location.hash = next === 'runs' ? 'runs' : next === 'settings' ? 'settings' : next === 'diagnostics' ? 'diagnostics' : 'workspace';
    setPage(next);
    setCreateSheetOpen(false);
  };

  const selectRun = (item: Run) => {
    setRunId(item.id);
    setSelectedRun(item);
    setCursor({ mode: 'live' });
    setTraceActor(undefined);
    setSelection({ kind: 'none' });
    navigate('workspace');
  };

  const selectStep = (step: number, actorId?: string) => {
    setCursor(step >= latestStep ? { mode: 'live' } : { mode: 'historical', stepSeq: Math.max(1, step) });
    setTraceActor(actorId);
  };

  const runCommand = async (targetRunId: string, type: string) => {
    const commandId = `web_${crypto.randomUUID()}`;
    setPending(type);
    setCommandError(undefined);
    try {
      if (type === 'export') {
        await request(`/api/v1/runs/${targetRunId}/commands`, { method: 'POST', headers: { 'Idempotency-Key': commandId }, body: JSON.stringify({ commandId, type }) });
      } else {
        // §3.1: primary controls map exactly to v2 actions; start_auto is
        // continuous by default. run_to_pause/boundary is a distinct action
        // (start_auto + executionMode=boundary), never "pause after step".
        const action = type as ControlAction | 'run_to_pause';
        const body = action === 'start_auto' ? { action, executionMode: 'continuous' } : action === 'run_to_pause' ? { action: 'start_auto', executionMode: 'boundary' } : { action };
        await request(`/api/v2/runs/${targetRunId}/control`, { method: 'POST', headers: { 'Idempotency-Key': commandId }, body: JSON.stringify(body) });
      }
      // §21.1: invalidate only the affected run's resources, never globally.
      void queryClient.invalidateQueries({ queryKey: ['runs'] });
      const keys: string[][] = [['run', targetRunId], ['events', targetRunId], ['steps', targetRunId], ['stream', targetRunId], ['state', targetRunId], ['delegates', targetRunId], ['invocations', targetRunId], ['tool-calls', targetRunId], ['context', targetRunId], ['traces', targetRunId], ['activity', targetRunId], ['activity-trace', targetRunId], ['step-detail', targetRunId], ['exports', targetRunId], ['control', targetRunId], ['substreams', targetRunId], ['substream', targetRunId]];
      for (const key of keys) void queryClient.invalidateQueries({ queryKey: key });
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : 'The command did not complete.');
    } finally {
      setPending(undefined);
    }
  };

  const command = (type: ControlAction | 'run_to_pause' | 'export') => {
    if (runId) void runCommand(runId, type);
  };

  // After a room action/submission the lobby summary and the room detail
  // both changed; invalidate the substream queries (messages poll on their own).
  const refreshSubstreams = () => {
    if (!runId) return;
    void queryClient.invalidateQueries({ queryKey: ['substreams', runId] });
    void queryClient.invalidateQueries({ queryKey: ['substream', runId] });
  };

  const create = async () => {
    setCreateError(undefined);
    const commandId = `web_${crypto.randomUUID()}`;
    setPending('create');
    try {
      const item = await request<Run>('/api/v1/runs', { method: 'POST', headers: { 'Idempotency-Key': commandId }, body: JSON.stringify({ scenarioId, ...(seed.trim() ? { seed: seed.trim() } : {}), mode, mockProfile, provider: draft.provider, limits: draft.limits }) });
      setRunId(item.id);
      setSelectedRun(item);
      setCursor({ mode: 'live' });
      setCreateSheetOpen(false);
      setSelection({ kind: 'none' });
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

  // The workspace is always omniscient (public view removed); no mode toggle.

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setPaletteOpen(true); return; }
      if (event.key === 'Escape') {
        setPaletteOpen(false);
        if (createSheetOpen) { setCreateSheetOpen(false); return; }
        setCommandError(undefined);
        return;
      }
      if (isTextInput(event.target) || page !== 'workspace' || paletteOpen) return;
      const runnable = activeRun?.status === 'paused' || activeRun?.status === 'running';
      if (!runnable || pending !== undefined) return;
      if (event.key === ' ' && !event.shiftKey) { event.preventDefault(); command('play_next'); }
      if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); command('pause_after_step'); }
      if (event.key.toLowerCase() === 'p' && activeRun?.status === 'running') { event.preventDefault(); command('stop_now'); }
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

  return (
    <div className="app-shell">
      <AppHeader
        page={page}
        onNavigate={navigate}
        run={activeRun}
        scenario={scenario}
        onPalette={() => setPaletteOpen(true)}
        onMore={(action) => {
          if (action === 'settings') navigate('settings');
          if (action === 'diagnostics') navigate('diagnostics');
          if (action === 'export' && activeRun) void runCommand(activeRun.id, 'export');
          if (action === 'integrity') { navigate('diagnostics'); setDiagTab('integrity'); }
          if (action === 'config') navigate('runs');
        }}
      />
      <main id="main-content" className={page === 'runs' || page === 'settings' || page === 'diagnostics' ? 'route-page' : 'route-main'}>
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
        {page === 'diagnostics' ? (
          <div className="route-page__inner">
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
              events={events.data ?? []}
              steps={steps.data ?? []}
              historicalStep={historicalStep}
              selectedStep={steps.data?.find((item) => item.stepSeq === historicalStep)}
              live={historicalStep === undefined}
              displayedStep={historicalStep ?? latestStep}
              onStep={(step: number) => selectStep(step)}
              onSelectDelegate={(id: string) => { setSelection({ kind: 'delegate', delegateId: id }); navigate('workspace'); }}
            />
          </div>
        ) : null}
        {page === 'workspace' ? (
          <div className="workspace-route">
            <CommitteeWorkspacePage
              run={activeRun}
              control={control.data}
              state={currentState}
              delegates={roster}
              moments={stream.data?.moments ?? []}
              cursor={cursor}
              onCursorChange={setCursor}
              events={events.data ?? []}
              steps={steps.data ?? []}
              invocations={invocations.data ?? []}
              toolCalls={toolCalls.data ?? []}
              context={context.data ?? []}
              delegateDebug={delegateDebug.data}
              chairCapabilities={chairCapabilities.data}
              documents={documents.data ?? []}
              onRefetchChairCapabilities={() => chairCapabilities.refetch().then(() => undefined)}
              pending={pending}
              selection={selection}
              onSelectionChange={setSelection}
              onCommand={command}
              onOpenRunDetails={() => setDetailsRun(activeRun)}
            />
            {rooms.length > 0 ? (
              <SubstreamsSection
                runId={runId!}
                rooms={rooms}
                selectedRoomId={effectiveSelectedRoomId}
                detail={substream.data}
                detailLoading={substream.isLoading}
                delegates={roster}
                representedDelegateId={representedDelegateId}
                onRepresentedDelegateChange={setRepresentedDelegateId}
                onSelectRoom={setSelectedRoomId}
                onChanged={refreshSubstreams}
              />
            ) : null}
          </div>
        ) : null}
      </main>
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
        pending={pending}
        onCommand={command}
        onNavigate={navigate}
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
