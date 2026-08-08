import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, X } from 'lucide-react';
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
import { SettingsPage } from './components/SettingsPage.js';
import { fallbackDraft, operatorToken, request, settingsStorageKey } from './lib.js';
import { useRun, useRunsRegistry, useScenarios, useSettings } from './api/runs-queries.js';
import { runKeys, workspaceFamily, workspaceKeys } from './api/query-keys.js';
import type {
  ControlAction,
  DiagTab,
  DraftSettings,
  LiveUpdateEnvelope,
  Page,
  Run,
  RuntimeSettings,
  ScenarioSummary,
  StreamMoment,
  StreamSnapshot,
  LiveSignal,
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

  // §audit PERF-12: the App shell owns ONLY the runs registry, scenarios,
  // settings, and the selected-run identity. All workspace/audit data lives
  // in the workspace (CommitteeWorkspacePage) and the diagnostics page —
  // one query-key factory (api/query-keys.ts), one cache per data family.
  const runs = useRunsRegistry();
  const scenarios = useScenarios();
  const settings = useSettings();
  const run = useRun(runId);

  const activeRun = run.data ?? selectedRun;
  const scenario = scenarios.data?.find((item) => item.id === activeRun?.config.scenarioId);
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
  useEffect(() => { if (selectedRun) sessionStorage.setItem(selectedRunKey, JSON.stringify(selectedRun)); }, [selectedRun]);
  useEffect(() => { if (settings.data && !hasSavedDraft) setDraft(draftFromRuntime(settings.data)); }, [hasSavedDraft, settings.data]);

  // §corrective F1: one durable runtime sequence → one `live.update`
  // envelope carrying the moment delta, optional substream delta, and the
  // semantic signals. Every envelope is processed IDENTICALLY (no
  // first-message special case), the client advances a local
  // lastSeenStreamSeq cursor on every envelope, and explicit reconnects open
  // `?after=<lastSeen>` so a recreated EventSource never replays from zero.
  // Invalid tickets fail with 403 on the server — the stream never silently
  // downgrades to public.
  useEffect(() => {
    if (!runId) return;
    let disposed = false;
    let stream: EventSource | null = null;
    let retryTimer: number | undefined;
    let lastSeenStreamSeq = 0;
    const attachStream = (source: EventSource) => {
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
        queryClient.setQueryData<StreamSnapshot | undefined>(workspaceKeys.stream(runId), (current) => {
          if (!current) return current;
          let next = current.moments.slice();
          let latest = current.latestStreamSeq;
          let changed = false;
          // The live-edge cache holds the LATEST PAGE only. A connect replay
          // re-emits older history as moment_added; merging it here would
          // silently re-expand the default screen to the full run. Moments
          // older than the page window belong to stream-page caches and are
          // fetched on demand (§corrective F2 patches those pages).
          const oldestSeq = next[0]?.firstStreamSeq ?? 0;
          for (const moment of batch) {
            if (moment.firstStreamSeq < oldestSeq) continue;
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
        // §corrective F2 seam: a moment that lives in an OLDER loaded page
        // (created before the live-edge window, updated after it) must be
        // patched where it is displayed, not only at the live edge. Every
        // stream-page cache is patched by moment id with a revision guard.
        const pageEntries = queryClient.getQueriesData<StreamSnapshot | undefined>({
          queryKey: ['workspace', runId, 'stream-page'],
        });
        for (const [pageKey, pageData] of pageEntries) {
          if (!pageData) continue;
          let pageChanged = false;
          const pageMoments = pageData.moments.map((moment) => {
            const update = batch.find((item) => item.id === moment.id && item.revision > moment.revision);
            if (!update) return moment;
            pageChanged = true;
            return update;
          });
          if (pageChanged) queryClient.setQueryData(pageKey, { ...pageData, moments: pageMoments });
        }
      };
      const scheduleInvalidate = (key: readonly unknown[]) => {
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
        let envelope: LiveUpdateEnvelope | undefined;
        try {
          envelope = JSON.parse(message.data) as LiveUpdateEnvelope;
        } catch {
          return;
        }
        if (envelope === undefined || typeof envelope.streamSeq !== 'number') return;
        // The client has now fully processed this durable sequence; a
        // reconnect overlap (duplicate sequence) is applied idempotently.
        if (envelope.streamSeq > lastSeenStreamSeq) lastSeenStreamSeq = envelope.streamSeq;
        if (envelope.momentDelta !== undefined) {
          momentBuffer.push(envelope.momentDelta.moment);
          if (patchTimer === undefined) {
            patchTimer = window.setTimeout(() => {
              patchTimer = undefined;
              flushMoments();
            }, 250);
          }
        }
        // §corrective F1: signals drive a centralized invalidation table;
        // scheduleInvalidate coalesces the burst into one 250ms flush with
        // deduplicated keys.
        for (const signal of envelope.signals ?? []) {
          for (const key of INVALIDATIONS[signal]?.(runId) ?? []) scheduleInvalidate(key);
        }
      };
      source.addEventListener('live.update', handle);
      return () => {
        source.removeEventListener('live.update', handle);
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
      // Initialize the resume cursor from the installed live-edge snapshot:
      // the server replays only (lastSeen, tail], never the full run.
      const snapshot = queryClient.getQueryData<StreamSnapshot | undefined>(workspaceKeys.stream(runId));
      if (snapshot !== undefined && snapshot.latestStreamSeq > lastSeenStreamSeq) lastSeenStreamSeq = snapshot.latestStreamSeq;
      const token = operatorToken();
      if (!token) {
        openWith(`/api/v2/runs/${runId}/live?after=${lastSeenStreamSeq}`);
        return;
      }
      void request<{ ticket: string }>(`/api/v1/runs/${runId}/stream-ticket`, { method: 'POST', body: JSON.stringify({}) })
        .then(({ ticket }) => openWith(`/api/v2/runs/${runId}/live?after=${lastSeenStreamSeq}&ticket=${encodeURIComponent(ticket)}`))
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
    setSelection({ kind: 'none' });
    navigate('workspace');
  };

  const selectStep = (step: number) => {
    setCursor(step >= latestStep ? { mode: 'live' } : { mode: 'historical', stepSeq: Math.max(1, step) });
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
      void queryClient.invalidateQueries({ queryKey: runKeys.all });
      const keys: Array<readonly unknown[]> = [
        runKeys.run(targetRunId),
        workspaceKeys.events(targetRunId),
        workspaceKeys.steps(targetRunId),
        workspaceKeys.stream(targetRunId),
        workspaceKeys.state(targetRunId),
        workspaceKeys.delegates(targetRunId),
        workspaceKeys.invocations(targetRunId),
        workspaceKeys.toolCalls(targetRunId),
        workspaceKeys.context(targetRunId),
        workspaceKeys.traces(targetRunId),
        workspaceFamily(targetRunId, 'activity'),
        workspaceFamily(targetRunId, 'activity-trace'),
        workspaceFamily(targetRunId, 'step-detail'),
        runKeys.export(targetRunId),
        workspaceKeys.control(targetRunId),
        workspaceKeys.substreams(targetRunId),
        workspaceFamily(targetRunId, 'substream'),
        workspaceKeys.documents(targetRunId),
        workspaceKeys.chairCapabilities(targetRunId),
        workspaceFamily(targetRunId, 'stream-page'),
      ];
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
      void queryClient.invalidateQueries({ queryKey: runKeys.all });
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
              historicalStep={historicalStep}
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
              pending={pending}
              selection={selection}
              onSelectionChange={setSelection}
              cursor={cursor}
              onCursorChange={setCursor}
              onCommand={command}
              onOpenRunDetails={() => setDetailsRun(activeRun)}
            />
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

/** §corrective F1: one signal → the query families it invalidates. Central
 * table (not an if/else chain) so live-signal coverage is testable and the
 * handler stays a pure projection of the envelope. */
const INVALIDATIONS: Record<LiveSignal, (runId: string) => readonly (readonly unknown[])[]> = {
  'activity.updated': (runId) => [workspaceFamily(runId, 'activity')],
  'trace.updated': (runId) => [workspaceFamily(runId, 'activity-trace')],
  'step.committed': (runId) => [
    workspaceKeys.steps(runId),
    workspaceFamily(runId, 'step-detail'),
    workspaceKeys.events(runId),
    workspaceKeys.state(runId),
    workspaceKeys.chairCapabilities(runId),
    workspaceKeys.documents(runId),
    workspaceKeys.invocations(runId),
    workspaceKeys.toolCalls(runId),
    workspaceKeys.context(runId),
    workspaceKeys.traces(runId),
    workspaceKeys.substreams(runId),
    workspaceFamily(runId, 'substream'),
    workspaceKeys.stream(runId),
    workspaceFamily(runId, 'stream-page'),
  ],
  'run.status_changed': (runId) => [
    runKeys.run(runId),
    workspaceKeys.events(runId),
    workspaceKeys.invocations(runId),
    workspaceKeys.substreams(runId),
    workspaceFamily(runId, 'substream'),
    workspaceKeys.stream(runId),
    workspaceFamily(runId, 'stream-page'),
  ],
  'run.control_updated': (runId) => [
    runKeys.run(runId),
    workspaceKeys.events(runId),
    workspaceKeys.invocations(runId),
    workspaceKeys.substreams(runId),
    workspaceFamily(runId, 'substream'),
    workspaceKeys.stream(runId),
    workspaceFamily(runId, 'stream-page'),
  ],
  'participation.updated': (runId) => [workspaceKeys.opportunities(runId, '*'), workspaceKeys.controllers(runId)],
  'document.updated': (runId) => [
    workspaceKeys.documents(runId),
    workspaceFamily(runId, 'document'),
    workspaceFamily(runId, 'document-revisions'),
    workspaceFamily(runId, 'document-presentations'),
  ],
  'chair.capabilities_changed': (runId) => [workspaceKeys.chairCapabilities(runId)],
  'motion.updated': () => [],
  'session.updated': (runId) => [workspaceFamily(runId, 'presentation-questions')],
};
