import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, X } from 'lucide-react';
import { queryClient } from './query.js';
import { AppHeader } from './components/AppHeader.js';
import { MobileShell, type MobileMoreAction } from './components/MobileShell.js';
import { CommitteeWorkspacePage, type InspectorSelection } from './components/CommitteeWorkspacePage.js';
// §audit PERF: route-level code splitting — these heavy panels load on
// demand instead of in the initial bundle. scenarioDraft.ts carries the
// synchronous draft helpers so the editor chunk stays lazy.
const DiagnosticsPanel = lazy(() => import('./components/DiagnosticsPanel.js').then((module) => ({ default: module.DiagnosticsPanel })));
import { CommandPalette } from './components/CommandPalette.js';
import { RunsPage } from './components/RunsPage.js';
const CreateRunSheet = lazy(() => import('./components/CreateRunSheet.js').then((module) => ({ default: module.CreateRunSheet })));
import { RunDetailsSheet } from './components/RunDetailsSheet.js';
import { SettingsPage } from './components/SettingsPage.js';
import { RuntimePage } from './components/RuntimePage.js';
import { newScenarioDraft, normalizeScenarioDraft } from './components/scenarioDraft.js';
const ScenarioEditor = lazy(() => import('./components/ScenarioEditor.js').then((module) => ({ default: module.ScenarioEditor })));
import { fallbackDraft, request, settingsStorageKey } from './lib.js';
import { useRun, useRunsRegistry, useScenarios, useSettings } from './api/runs-queries.js';
import { useRunControl, type RunCommandType } from './api/useRunControl.js';
import { useConferenceOffset } from './lib/useConferenceOffset.js';
import { useIsMobile } from './lib/useIsMobile.js';
import { useDocumentTemplates } from './api/template-queries.js';
import { useExtensionCatalog } from './api/extension-queries.js';
import { useProviders, providerKeys } from './api/provider-queries.js';
import { catalogKeys } from './api/catalog-queries.js';
import { runKeys } from './api/query-keys.js';
import { useLiveRun } from './api/use-live-run.js';
import type {
  CustomProviderMutation,
  DiagTab,
  DraftSettings,
  Page,
  ProviderProbeResult,
  Run,
  RuntimeSettings,
  ScenarioEditorDraft,
  ViewCursor,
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
    if (!(parsed.provider && parsed.limits)) return undefined;
    // ponytail: stale browser cache held muse-spark-1.2-contributor (no longer in catalog) — migrate to mimo-v2.5 once so it never re-saves the ghost
    if (parsed.provider.model === 'muse-spark-1.2-contributor' || parsed.provider.model === 'muse-spark-1.2') {
      parsed.provider.model = 'mimo-v2.5';
      parsed.provider.reasoningEffort = 'medium';
      parsed.provider.id = 'opencode-go';
      try { localStorage.setItem(settingsStorageKey, JSON.stringify(parsed)); } catch {}
    }
    if (parsed.provider.id === 'opencode-go-v1') {
      parsed.provider.id = 'opencode-go';
      try { localStorage.setItem(settingsStorageKey, JSON.stringify(parsed)); } catch {}
    }
    return parsed.provider && parsed.limits ? { ...fallbackDraft(), ...parsed, messaging: parsed.messaging ?? fallbackDraft().messaging, diplomacy: parsed.diplomacy ?? fallbackDraft().diplomacy } : undefined;
  } catch {
    return undefined;
  }
}

function pageFromHash(): Page {
  if (window.location.hash === '#runs') return 'runs';
  if (window.location.hash === '#scenarios') return 'scenarios';
  if (window.location.hash === '#preparation') return 'preparation';
  if (window.location.hash === '#conference' || window.location.hash === '#workspace') return 'conference';
  if (window.location.hash === '#runtime') return 'runtime';
  if (window.location.hash === '#settings') return 'settings';
  if (window.location.hash === '#diagnostics') return 'diagnostics';
  return 'runs';
}

function draftFromRuntime(settings: RuntimeSettings): DraftSettings {
  const defaults = fallbackDraft();
  return {
    provider: {
      id: settings.provider.id,
      endpoint: settings.provider.endpoint,
      model: settings.provider.model,
      reasoningEffort: settings.provider.reasoningEffort,
      timeoutSeconds: settings.provider.timeoutSeconds,
      opportunityTimeoutSeconds: settings.provider.opportunityTimeoutSeconds,
      concurrency: settings.provider.concurrency,
    },
    limits: defaults.limits,
    messaging: defaults.messaging,
    diplomacy: defaults.diplomacy,
  };
}

function isTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.matches('input, textarea, select, [contenteditable="true"]');
}

function runStatusLabel(run: Run | undefined): string {
  if (!run) return 'No active run';
  if (run.status === 'running') return 'Live';
  if (run.status === 'paused') return 'Paused';
  if (run.status === 'completed') return 'Completed';
  if (run.status === 'failed') return 'Failed';
  return run.status;
}

export function App() {
  const mobile = useIsMobile();
  const savedDraft = useMemo(restoreDraft, []);
  const restoredRun = useMemo(restoreSelectedRun, []);
  const [runId, setRunId] = useState<string | undefined>(restoredRun?.id);
  const [selectedRun, setSelectedRun] = useState<Run | undefined>(restoredRun);
  const [page, setPage] = useState<Page>(pageFromHash);
  // Operator override for the workspace view: explicit preparation /
  // conference navigation wins over the phase-derived view until the run
  // phase itself changes (run truth wins on transition).
  const [phaseOverride, setPhaseOverride] = useState<'preparation' | 'conference' | null>(null);
  // §19.4: ONE shared view cursor — state query, delegate memory, selected
  // step, activity classification, and control enablement all derive from it.
  const [cursor, setCursor] = useState<ViewCursor>({ mode: 'live' });
  const historicalStep = cursor.mode === 'historical' ? cursor.stepSeq : undefined;
  const [diagTab, setDiagTab] = useState<DiagTab>('state');
  const [selection, setSelection] = useState<InspectorSelection>({ kind: 'none' });
  const [scenarioId, setScenarioId] = useState('');
  const [seed, setSeed] = useState('');
  const [mode, setMode] = useState<'mock' | 'provider'>('mock');
  const [mockProfile, setMockProfile] = useState<'happy_path' | 'no_action' | 'fault_injection'>('happy_path');
  const [documentTemplateIds, setDocumentTemplateIds] = useState<Record<'position_paper' | 'working_paper' | 'draft_resolution', string>>({ position_paper: '', working_paper: '', draft_resolution: '' });
  const [templateWarnings, setTemplateWarnings] = useState<string[]>([]);
  const [draft, setDraft] = useState<DraftSettings>(savedDraft ?? fallbackDraft);
  const [hasSavedDraft, setHasSavedDraft] = useState(Boolean(savedDraft));
  const [savedBaseline, setSavedBaseline] = useState<DraftSettings | undefined>(savedDraft);
  const [settingsNotice, setSettingsNotice] = useState<string | undefined>();
  const [probeResult, setProbeResult] = useState<ProviderProbeResult | Record<string, unknown> | undefined>();
  const [createError, setCreateError] = useState<string | undefined>();
  const [opPending, setOpPending] = useState<string | undefined>();
  const runCtl = useRunControl(runId);
  // ONE pending: run commands (hook) win over other ops; every consumer
  // reads this merged value, writers use setOpPending.
  const pending = runCtl.pending ?? opPending;
  const commandError = runCtl.commandError;
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState('');
  const [createSheetOpen, setCreateSheetOpen] = useState(false);
  const [createDefaultsRevision, setCreateDefaultsRevision] = useState(0);
  const appliedCreateDefaults = useRef('');
  // §remediation: the Radix dialog restores focus to a portal-internal
  // element on close (or loses it entirely once unmounted); keep the real
  // trigger and hand focus back to it on user-initiated closes.
  const createSheetTriggerRef = useRef<HTMLElement | null>(null);
  const openCreateSheet = () => {
    createSheetTriggerRef.current = document.activeElement as HTMLElement | null;
    setCreateDefaultsRevision((current) => current + 1);
    setCreateSheetOpen(true);
  };
  const closeCreateSheet = (restoreFocus: boolean) => {
    setCreateSheetOpen(false);
    if (restoreFocus) {
      // Radix's unmount cleanup restores focus to the element it captured at
      // open (a portal-internal control, now detached, so focus falls to the
      // body); run after that so the real trigger wins.
      setTimeout(() => createSheetTriggerRef.current?.focus(), 0);
    }
  };
  const [detailsRun, setDetailsRun] = useState<Run | undefined>();
  const [scenarioDraft, setScenarioDraft] = useState<ScenarioEditorDraft | undefined>(() => window.location.hash === '#scenarios' ? newScenarioDraft() : undefined);
  const [scenarioBaseline, setScenarioBaseline] = useState<ScenarioEditorDraft | undefined>();
  const [scenarioEditorMode, setScenarioEditorMode] = useState<'create' | 'update'>('create');
  const [scenarioEditorPending, setScenarioEditorPending] = useState(false);
  const [scenarioEditorLoading, setScenarioEditorLoading] = useState(false);
  const [scenarioEditorError, setScenarioEditorError] = useState<string | undefined>();
  // §audit PERF-12: the App shell owns ONLY the runs registry, scenarios,
  // settings, and the selected-run identity. All workspace/audit data lives
  // in the workspace (CommitteeWorkspacePage) and the diagnostics page —
  // one query-key factory (api/query-keys.ts), one cache per data family.
  const runs = useRunsRegistry();
  const scenarios = useScenarios();
  const settings = useSettings();
  const documentTemplates = useDocumentTemplates();
  const extensionCatalog = useExtensionCatalog();
  const providersQuery = useProviders();
  const run = useRun(runId);

  const activeRun = run.data ?? selectedRun;
  const scenario = scenarios.data?.find((item) => item.id === activeRun?.config.scenarioId);
  const latestStep = activeRun?.stepSeq ?? 0;
  // phaseView derives from run.phase; the operator override (explicit
  // preparation/conference navigation) wins until the phase changes.
  const phaseFromRun = activeRun && (activeRun.phase === 'preparation' || activeRun.phase === 'preparation_review' || activeRun.phase === 'conference_reset') ? 'preparation' : 'conference';
  useEffect(() => { setPhaseOverride(null); }, [activeRun?.phase]);
  const phaseView = phaseOverride ?? phaseFromRun;
  const conferenceOffsetForHeader = useConferenceOffset(activeRun?.id);
  const displayStepForHeader = useMemo(() => {
    if (!activeRun) return null;
    const isConferencePhase = activeRun.phase !== 'preparation' && activeRun.phase !== 'preparation_review';
    if (conferenceOffsetForHeader > 0 && isConferencePhase && activeRun.stepSeq > conferenceOffsetForHeader) {
      return activeRun.stepSeq - conferenceOffsetForHeader;
    }
    return activeRun.stepSeq;
  }, [activeRun, conferenceOffsetForHeader]);

  useEffect(() => {
    const sync = () => {
      const next = pageFromHash();
      if (next === 'scenarios' && !scenarioDraft && !scenarioEditorLoading) {
        const blank = newScenarioDraft();
        setScenarioDraft(blank);
        setScenarioBaseline(undefined);
        setScenarioEditorMode('create');
      }
      setPage(next);
    };
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, [scenarioDraft, scenarioEditorLoading]);
  useEffect(() => {
    if (!runId && runs.data?.[0]) { setRunId(runs.data[0].id); setSelectedRun(runs.data[0]); }
  }, [runId, runs.data]);
  // The create-sheet selection must always resolve to a real scenario: the
  // default is neutral and any stale id (e.g. from a removed scenario) is
  // healed to the first available scenario as soon as the list loads.
  useEffect(() => {
    if (!scenarios.data?.length) return;
    if (scenarios.data.some((item) => item.id === scenarioId)) return;
    const first = scenarios.data[0];
    if (first) setScenarioId(first.id);
  }, [scenarioId, scenarios.data]);
  useEffect(() => { if (run.data) setSelectedRun(run.data); }, [run.data]);
  useEffect(() => { if (selectedRun) sessionStorage.setItem(selectedRunKey, JSON.stringify(selectedRun)); }, [selectedRun]);
  useEffect(() => { if (settings.data && !hasSavedDraft) setDraft(draftFromRuntime(settings.data)); }, [hasSavedDraft, settings.data]);
  useEffect(() => {
    if (!createSheetOpen || !scenarios.data || !documentTemplates.data) return;
    const key = `${createDefaultsRevision}:${scenarioId}`;
    if (appliedCreateDefaults.current === key) return;
    const selected = scenarios.data.find((item) => item.id === scenarioId);
    if (!selected) return;
    const warnings: string[] = [];
    const templateIds = { ...selected.runDefaults.documentTemplateIds };
    for (const type of ['position_paper', 'working_paper', 'draft_resolution'] as const) {
      const available = documentTemplates.data.some((item) => item.id === templateIds[type] && item.documentType === type);
      if (available) continue;
      const fallback = documentTemplates.data.find((item) => item.documentType === type && item.builtIn) ?? documentTemplates.data.find((item) => item.documentType === type);
      warnings.push(`${type.replaceAll('_', ' ')} default was unavailable and was replaced with ${fallback?.name ?? 'no template'}.`);
      templateIds[type] = fallback?.id ?? '';
    }
    setDocumentTemplateIds(templateIds);
    setTemplateWarnings(warnings);
    setDraft((current) => ({ ...current, limits: { ...selected.runDefaults.limits }, messaging: { ...selected.runDefaults.messaging }, diplomacy: { ...selected.runDefaults.diplomacy } }));
    setSeed('');
    appliedCreateDefaults.current = key;
  }, [createDefaultsRevision, createSheetOpen, documentTemplates.data, scenarioId, scenarios.data]);

  // §15.1: the entire SSE/live protocol (ticket mint, reconnect cursor,
  // LiveEnvelopeSink, moment patches, signal invalidations, keepalive/close)
  // lives in api/use-live-run.ts — the shell keeps no protocol
  // implementation, only the (runId, queryClient) wiring.
  useLiveRun({ runId, queryClient });

  const navigate = (next: Page) => {
    window.location.hash = next === 'runs' ? 'runs' : next === 'scenarios' ? 'scenarios' : next === 'preparation' ? 'preparation' : next === 'conference' ? 'conference' : next === 'runtime' ? 'runtime' : next === 'settings' ? 'settings' : 'diagnostics';
    if (next === 'preparation' || next === 'conference') setPhaseOverride(next);
    setPage(next);
    setCreateSheetOpen(false);
    setSelection({ kind: 'none' });
  };

  const selectRun = (item: Run) => {
    setRunId(item.id);
    setSelectedRun(item);
    setCursor({ mode: 'live' });
    setSelection({ kind: 'none' });
    navigate(item.phase === 'preparation' || item.phase === 'preparation_review' || item.phase === 'conference_reset' ? 'preparation' : 'conference');
  };

  const selectStep = (step: number) => {
    setCursor(step >= latestStep ? { mode: 'live' } : { mode: 'historical', stepSeq: Math.max(1, step) });
  };

  const runCommand = runCtl.runCommand;

  const command = (type: RunCommandType) => {
    if (!runId) return;
    void runCommand(runId, type).then(async (ok) => {
      // "Open conference" fires play_next from the preparation screen — but
      // so does every prep advance. Take the user to the conference screen
      // only when the run actually left prep (approved and opened); a prep
      // advance stays on the preparation page.
      if (!ok || type !== 'play_next') return;
      try {
        const fresh = await queryClient.fetchQuery({ queryKey: runKeys.run(runId), queryFn: () => request<Run>(`/api/v1/runs/${runId}`) });
        if (fresh.phase === 'preparation' || fresh.phase === 'preparation_review' || fresh.phase === 'conference_reset') return;
        setPhaseOverride('conference');
        navigate('conference');
      } catch { /* stay where we are — the command itself succeeded */ }
    });
  };

  const create = async (overrides?: { delegateModels?: Record<string, string>; roleModels?: { chair?: string; monitor?: string }; monitorMode?: string; sourceSearch?: import('./types.js').SourceSearchRunConfig }) => {
    setCreateError(undefined);
    const commandId = `web_${crypto.randomUUID()}`;
    setOpPending('create');
    try {
      if (overrides?.monitorMode) {
        const current = settings.data?.settings.find((s) => s.id === 'monitor.mode')?.value ?? 'deterministic';
        if (overrides.monitorMode !== current) {
          await request('/api/v1/settings/values/monitor.mode', { method: 'PUT', body: JSON.stringify({ value: overrides.monitorMode }) });
          void queryClient.invalidateQueries({ queryKey: runKeys.settings });
        }
      }
      const body: Record<string, unknown> = { scenarioId, ...(seed.trim() ? { seed: seed.trim() } : {}), mode, mockProfile, provider: draft.provider, limits: draft.limits, messaging: draft.messaging, diplomacy: draft.diplomacy, documentTemplateIds };
      if (overrides?.delegateModels && Object.keys(overrides.delegateModels).length > 0) body.delegateModels = overrides.delegateModels;
      if (overrides?.roleModels && Object.keys(overrides.roleModels).length > 0) body.roleModels = overrides.roleModels;
      if (overrides?.sourceSearch) body.sourceSearch = overrides.sourceSearch;
      const item = await request<Run>('/api/v1/runs', { method: 'POST', headers: { 'Idempotency-Key': commandId }, body: JSON.stringify(body) });
      setRunId(item.id);
      setSelectedRun(item);
      setCreateSheetOpen(false);
      setSelection({ kind: 'none' });
      void queryClient.invalidateQueries({ queryKey: runKeys.all });
      navigate('preparation');
    } catch (error) {
      const err = error as Error & { code?: string };
      if (err.code === 'semantic_index_incomplete' || err.code === 'semantic_model_mismatch') {
        void queryClient.invalidateQueries({ queryKey: runKeys.sourceIndex(scenarioId) });
      }
      setCreateError(error instanceof Error ? error.message : 'The run could not start.');
    } finally {
      setOpPending(undefined);
    }
  };

  const createScenario = (imported?: ScenarioEditorDraft) => {
    const next = imported ? normalizeScenarioDraft(imported) : newScenarioDraft();
    setScenarioEditorLoading(false);
    setScenarioDraft(next);
    setScenarioBaseline(undefined);
    setScenarioEditorMode('create');
    setScenarioEditorError(undefined);
    navigate('scenarios');
  };

  const editScenario = async (targetScenarioId: string) => {
    setScenarioDraft(undefined);
    setScenarioBaseline(undefined);
    setScenarioEditorMode('update');
    setScenarioEditorLoading(true);
    setScenarioEditorError(undefined);
    navigate('scenarios');
    try {
      const loaded = await request<ScenarioEditorDraft>(`/api/v1/scenarios/${targetScenarioId}`);
      const normalized = normalizeScenarioDraft(loaded);
      setScenarioDraft(normalized);
      setScenarioBaseline(normalized);
      setScenarioEditorMode('update');
    } catch (error) {
      setScenarioEditorError(error instanceof Error ? error.message : 'The scenario could not open.');
    } finally {
      setScenarioEditorLoading(false);
    }
  };

  const saveScenario = async () => {
    if (!scenarioDraft) return;
    const draftToSave = normalizeScenarioDraft(scenarioDraft);
    setScenarioEditorPending(true);
    setScenarioEditorError(undefined);
    try {
      const saved = await request<ScenarioEditorDraft>(scenarioEditorMode === 'create' ? '/api/v1/scenarios' : `/api/v1/scenarios/${draftToSave.id}`, {
        method: scenarioEditorMode === 'create' ? 'POST' : 'PUT',
        body: JSON.stringify(draftToSave),
      });
      const normalized = normalizeScenarioDraft(saved);
      setScenarioDraft(normalized);
      setScenarioBaseline(normalized);
      setScenarioEditorMode('update');
      setScenarioId(saved.id);
      void queryClient.invalidateQueries({ queryKey: runKeys.scenarios });
      void queryClient.setQueryData(runKeys.scenario(saved.id), saved);
    } catch (error) {
      setScenarioEditorError(error instanceof Error ? error.message : 'The scenario could not save.');
    } finally {
      setScenarioEditorPending(false);
    }
  };

  const saveDefaults = async () => {
    // ponytail: migrate stale localStorage models that are no longer in catalog — prevents re-saving muse-spark over fixed DB defaults
    let effectiveDraft = draft;
    try {
      const raw = localStorage.getItem(settingsStorageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as { provider?: { model?: string } };
        if (parsed?.provider?.model === 'muse-spark-1.2-contributor') {
          effectiveDraft = { ...draft, provider: { ...draft.provider, model: 'mimo-v2.5', reasoningEffort: 'medium', id: 'opencode-go' } };
        }
      }
    } catch {}
    localStorage.setItem(settingsStorageKey, JSON.stringify(effectiveDraft));
    setHasSavedDraft(true);
    setSavedBaseline(effectiveDraft);
    setSettingsNotice('Defaults saved for new runs.');
    // Persist provider selection to server defaults (provider.default.*) — not browser-local only.
    // These are generic settings rows; the server now accepts them even without a manifest.
    try {
      const providerId = effectiveDraft.provider.id ?? 'opencode-go';
      await request('/api/v1/settings/values/provider.default.id', { method: 'PUT', body: JSON.stringify({ value: providerId }) });
      await request('/api/v1/settings/values/provider.default.model', { method: 'PUT', body: JSON.stringify({ value: effectiveDraft.provider.model }) });
      await request('/api/v1/settings/values/provider.default.reasoning-level', { method: 'PUT', body: JSON.stringify({ value: effectiveDraft.provider.reasoningEffort }) });
      void queryClient.invalidateQueries({ queryKey: runKeys.settings });
    } catch {}
  };

  const resetDefaults = async () => {
    localStorage.removeItem(settingsStorageKey);
    setHasSavedDraft(false);
    setSavedBaseline(undefined);
    try {
      await request('/api/v1/settings/values/provider.default.id', { method: 'DELETE' });
      await request('/api/v1/settings/values/provider.default.model', { method: 'DELETE' });
      await request('/api/v1/settings/values/provider.default.reasoning-level', { method: 'DELETE' });
      void queryClient.invalidateQueries({ queryKey: runKeys.settings });
    } catch {}
    setDraft(settings.data ? draftFromRuntime(settings.data) : fallbackDraft());
    setSettingsNotice('Server defaults restored.');
  };

  const probeProvider = async (providerId: string, modelId: string) => {
    setOpPending('probe');
    setSettingsNotice(undefined);
    setProbeResult(undefined);
    try {
      const result = await request<ProviderProbeResult>(`/api/v1/providers/${encodeURIComponent(providerId)}/probes`, { method: 'POST', body: JSON.stringify({ modelId }) });
      setProbeResult(result);
      if (result.connected) {
        setSettingsNotice(`Probe connected via ${result.protocol} — ${result.models.length} model(s), reasoning: ${result.reasoningLevels.join(', ') || 'none'}.`);
        void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
        void queryClient.invalidateQueries({ queryKey: providerKeys.models(providerId) });
      } else {
        setSettingsNotice(result.error ? `Probe failed: ${result.error.message}` : 'Probe failed.');
      }
    } catch (error) {
      setSettingsNotice(error instanceof Error ? error.message : 'The provider probe did not complete.');
    } finally {
      setOpPending(undefined);
    }
  };

  const saveCredential = async (providerId: string, apiKey: string) => {
    setOpPending('credential');
    setSettingsNotice(undefined);
    try {
      await request(`/api/v1/providers/${encodeURIComponent(providerId)}/credential`, { method: 'PUT', body: JSON.stringify({ apiKey }) });
      setSettingsNotice('Credential saved.');
      void queryClient.invalidateQueries({ queryKey: providerKeys.all });
      void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
      void queryClient.invalidateQueries({ queryKey: runKeys.settings });
    } catch (error) {
      setSettingsNotice(error instanceof Error ? error.message : 'The credential could not be saved.');
    } finally {
      setOpPending(undefined);
    }
  };
  const deleteCredential = async (providerId: string) => {
    setOpPending('credential');
    setSettingsNotice(undefined);
    try {
      await request<void>(`/api/v1/providers/${encodeURIComponent(providerId)}/credential`, { method: 'DELETE' });
      setSettingsNotice('Credential removed.');
      void queryClient.invalidateQueries({ queryKey: providerKeys.all });
      void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
      void queryClient.invalidateQueries({ queryKey: runKeys.settings });
    } catch (error) {
      setSettingsNotice(error instanceof Error ? error.message : 'The credential could not be removed.');
    } finally {
      setOpPending(undefined);
    }
  };
  const configureCustomProvider = async (input: CustomProviderMutation) => {
    setOpPending('custom');
    setSettingsNotice(undefined);
    try {
      await request('/api/v1/providers/custom-openai', { method: 'PUT', body: JSON.stringify(input) });
      setSettingsNotice('Custom provider saved.');
      void queryClient.invalidateQueries({ queryKey: providerKeys.all });
      void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
      void queryClient.invalidateQueries({ queryKey: runKeys.settings });
    } catch (error) {
      setSettingsNotice(error instanceof Error ? error.message : 'The custom provider could not be saved.');
    } finally {
      setOpPending(undefined);
    }
  };

  const refreshModels = async (providerId: string) => {
    setOpPending('refresh');
    setSettingsNotice(undefined);
    try {
      const result = await request<{ models: unknown[]; refreshedAt: string; stale: boolean; error: { code: string; message: string } | null }>(`/api/v1/providers/${encodeURIComponent(providerId)}/models/refresh`, { method: 'POST' });
      if (result.error) setSettingsNotice(`Refresh completed with error: ${result.error.message}`);
      else setSettingsNotice(`Models refreshed — ${result.models.length} model(s).`);
      void queryClient.invalidateQueries({ queryKey: providerKeys.models(providerId) });
      void queryClient.invalidateQueries({ queryKey: providerKeys.list });
      void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
    } catch (error) {
      setSettingsNotice(error instanceof Error ? error.message : 'Model refresh failed.');
    } finally {
      setOpPending(undefined);
    }
  };

  // §settings credential: the key is stored server-side (migration 051);
  // only presence/source are ever read back. Saving clears the input in
  // SettingsPage; a failure surfaces through the shared settings notice.
  // §settings (first-class): generic value routes over registered
  // SettingManifests. The value lives in the SettingsPage field only and
  // never enters state here; notice text stays generic since App has no
  // per-setting knowledge.
  const saveSettingValue = async (settingId: string, value: string) => {
    setOpPending('setting');
    setSettingsNotice(undefined);
    try {
      await request(`/api/v1/settings/values/${encodeURIComponent(settingId)}`, { method: 'PUT', body: JSON.stringify({ value }) });
      setSettingsNotice('Setting saved.');
      void queryClient.invalidateQueries({ queryKey: runKeys.settings });
    } catch (error) {
      setSettingsNotice(error instanceof Error ? error.message : 'The setting could not be saved.');
    } finally {
      setOpPending(undefined);
    }
  };

  const clearSettingValue = async (settingId: string) => {
    setOpPending('setting');
    setSettingsNotice(undefined);
    try {
      await request(`/api/v1/settings/values/${encodeURIComponent(settingId)}`, { method: 'DELETE' });
      setSettingsNotice('Setting removed.');
      void queryClient.invalidateQueries({ queryKey: runKeys.settings });
    } catch (error) {
      setSettingsNotice(error instanceof Error ? error.message : 'The setting could not be removed.');
    } finally {
      setOpPending(undefined);
    }
  };

  const applyLlmMonitorDefaults = async () => {
    setOpPending('setting');
    setSettingsNotice(undefined);
    try {
      await request('/api/v1/settings/monitor/apply-llm-defaults', { method: 'POST' });
      setSettingsNotice('LLM judge defaults applied — mode llm, every 25% of budget, brief_nudge, default prompt.');
      void queryClient.invalidateQueries({ queryKey: runKeys.settings });
    } catch (error) {
      setSettingsNotice(error instanceof Error ? error.message : 'The LLM defaults could not be applied.');
    } finally {
      setOpPending(undefined);
    }
  };

  // The workspace is always omniscient (public view removed); no mode toggle.

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setPaletteOpen(true); return; }
      if (event.key === 'Escape') {
        setPaletteOpen(false);
        if (createSheetOpen) { closeCreateSheet(true); return; }
        runCtl.clearCommandError();
        return;
      }
      if (isTextInput(event.target) || (page !== 'preparation' && page !== 'conference') || paletteOpen) return;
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
    <Suspense fallback={<div className="route-page__loading" role="status">Opening…</div>}>
    <CreateRunSheet
      open={createSheetOpen}
      onClose={() => closeCreateSheet(true)}
      scenarios={scenarios.data ?? []}
      scenarioId={scenarioId}
      seed={seed}
      mode={mode}
      mockProfile={mockProfile}
      documentTemplates={documentTemplates.data ?? []}
      documentTemplateIds={documentTemplateIds}
      templateWarnings={templateWarnings}
      draft={draft}
      providerReady={settings.data?.provider.apiKeyConfigured}
      runtime={settings.data}
      pending={pending === 'create'}
      error={createError}
      onScenario={setScenarioId}
      onSeed={setSeed}
      onMode={setMode}
      onMockProfile={setMockProfile}
      onDocumentTemplate={(type,templateId)=>setDocumentTemplateIds((current)=>({...current,[type]:templateId}))}
      onMessaging={(patch) => setDraft((current) => ({ ...current, messaging: { ...current.messaging, ...patch } }))}
      onDiplomacy={(patch) => setDraft((current) => ({ ...current, diplomacy: { ...current.diplomacy, ...patch } }))}
      onLimit={(name,value) => setDraft((current) => ({ ...current, limits: { ...current.limits, [name]: value } }))}
      onCreate={(overrides) => void create(overrides)}
      onSettings={() => navigate('settings')}
    />
    </Suspense>
  );

  const handleMore = (action: MobileMoreAction) => {
    if (action === 'settings') navigate('settings');
    if (action === 'diagnostics') navigate('diagnostics');
    if (action === 'export' && activeRun) void runCommand(activeRun.id, 'export');
    if (action === 'integrity') { navigate('diagnostics'); setDiagTab('integrity'); }
    if (action === 'config') navigate('runs');
  };
  // Single guarded navigate shared by the desktop header, the palette,
  // and the mobile shell — one route for every caller.
  const navigatePage = (next: Page) => {
    if (next === 'scenarios' && !scenarioDraft) createScenario();
    else navigate(next);
  };

  const mainClass = page === 'runs' || page === 'settings' || page === 'runtime' || page === 'diagnostics' ? 'route-page' : 'route-main';

  // Task 3: ONE shared page render — desktop rail layout and MobileShell
  // mount the same components with the same props (fragment adds no DOM).
  const pageContent = (
    <>
      {page === 'runs' ? (
        <div className="route-page__inner">
          <RunsPage
            runs={runs.data ?? []}
            runsLoading={runs.isLoading}
            scenarios={scenarios.data ?? []}
            onCreate={openCreateSheet}
            onOpen={selectRun}
            onResume={(item) => void runCommand(item.id, 'recover')}
            onExport={(item) => void runCommand(item.id, 'export')}
            onSettings={() => navigate('settings')}
            onImportScenario={(imported) => createScenario(imported)}
            onCreateScenario={() => createScenario()}
            onEditScenario={(targetScenarioId) => void editScenario(targetScenarioId)}
            onCreateFromScenario={(targetScenarioId) => { setScenarioId(targetScenarioId); openCreateSheet(); }}
          />
          {createForm}
        </div>
      ) : null}
      {page === 'scenarios' ? (
        <div className="scenario-route">
          {scenarioDraft && !scenarioEditorLoading ? (
            <Suspense fallback={<div className="scenario-route__loading" role="status">Opening scenario…</div>}>
            <ScenarioEditor
              draft={normalizeScenarioDraft(scenarioDraft)}
              mode={scenarioEditorMode}
              dirty={JSON.stringify(normalizeScenarioDraft(scenarioDraft)) !== JSON.stringify(scenarioBaseline ? normalizeScenarioDraft(scenarioBaseline) : undefined)}
              pending={scenarioEditorPending}
              error={scenarioEditorError}
              documentTemplates={documentTemplates.data ?? []}
              extensionCatalog={extensionCatalog.data}
              onChange={setScenarioDraft}
              onBack={() => navigate('runs')}
              onSave={() => void saveScenario()}
            />
            </Suspense>
          ) : (
            <div className="scenario-route__loading" role="status">{scenarioEditorError ?? 'Opening scenario…'}</div>
          )}
        </div>
      ) : null}
      {page === 'settings' ? (
        <div className="route-page__inner">
          <SettingsPage
            settings={settings.data}
            providers={providersQuery.data ?? []}
            draft={draft}
            dirty={draftIsDirty(draft, savedBaseline, settings.data)}
            notice={settingsNotice}
            probeResult={probeResult}
            pending={pending}
            onProvider={(name, value) => setDraft((current) => ({ ...current, provider: { ...current.provider, [name]: value } }))}
            onSave={() => void saveDefaults()}
            onReset={() => void resetDefaults()}
            onProbe={(providerId, modelId) => void probeProvider(providerId, modelId)}
            onSaveCredential={(providerId, apiKey) => void saveCredential(providerId, apiKey)}
            onDeleteCredential={(providerId) => void deleteCredential(providerId)}
            onConfigureCustom={(input) => void configureCustomProvider(input)}
            onRefreshModels={(providerId) => void refreshModels(providerId)}
          />
        </div>
      ) : null}
      {page === 'runtime' ? (
        <div className="route-page__inner">
          <RuntimePage
            settings={settings.data}
            providers={providersQuery.data ?? []}
            draft={draft}
            dirty={draftIsDirty(draft, savedBaseline, settings.data)}
            notice={settingsNotice}
            pending={pending}
            onLimit={(name, value) => setDraft((current) => ({ ...current, limits: { ...current.limits, [name]: value } }))}
            onMessaging={(patch) => setDraft((current) => ({ ...current, messaging: { ...current.messaging, ...patch } }))}
            onSave={() => void saveDefaults()}
            onReset={() => void resetDefaults()}
            onSaveSettingValue={(settingId, value) => void saveSettingValue(settingId, value)}
            onClearSettingValue={(settingId) => void clearSettingValue(settingId)}
            onApplyLlmDefaults={() => void applyLlmMonitorDefaults()}
          />
        </div>
      ) : null}
      {page === 'diagnostics' ? (
        <div className="route-page__inner">
          <Suspense fallback={<div className="route-page__loading" role="status">Opening…</div>}>
          <DiagnosticsPanel
            tab={diagTab}
            onTab={setDiagTab}
            run={activeRun}
            historicalStep={historicalStep}
            displayedStep={historicalStep ?? latestStep}
            onStep={(step: number) => selectStep(step)}
            onSelectDelegate={(id: string) => { navigate('conference'); setSelection({ kind: 'delegate', delegateId: id }); }}
          />
          </Suspense>
        </div>
      ) : null}
      {page === 'preparation' || page === 'conference' ? (
        <div className="workspace-route">
          <CommitteeWorkspacePage
            run={activeRun}
            phaseView={phaseView}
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
    </>
  );

  // Overlays portal out (sheets/palette) or are chrome-free; both shells share them.
  const overlays = (
    <>
    <RunDetailsSheet
      open={detailsRun !== undefined}
      run={detailsRun}
      onClose={() => setDetailsRun(undefined)}
      onOpen={selectRun}
      onResume={(item) => void runCommand(item.id, 'recover')}
      onExport={(item) => void runCommand(item.id, 'export')}
    />
    {commandError ? (
      <div className="cmd-error" role="alert"><AlertCircle size={16} /><span>{commandError}</span><button type="button" onClick={() => runCtl.clearCommandError()} aria-label="Dismiss error"><X size={15} /></button></div>
    ) : null}
    <CommandPalette
      open={paletteOpen}
      query={paletteQuery}
      onQuery={setPaletteQuery}
      onClose={() => { setPaletteOpen(false); setPaletteQuery(''); }}
      run={activeRun}
      pending={pending}
      onCommand={command}
      onNavigate={navigatePage}
      onDiagTab={setDiagTab}
    />
    <div className="live-region" aria-live="polite">Run status: {activeRun?.status ?? 'No run'}. Committed step {latestStep}.</div>
    </>
  );

  const appShell = (
    <div className={`app-shell app-shell--command-centre${page === 'preparation' || page === 'conference' || page === 'diagnostics' ? '' : ' app-shell--no-context'}`}>
      <AppHeader
        page={page}
        onNavigate={navigatePage}
        run={activeRun}
        scenario={scenario}
        onPalette={() => setPaletteOpen(true)}
        onMore={handleMore}
      />
      {page === 'preparation' || page === 'conference' || page === 'diagnostics' ? <div className="app-context-bar" aria-label="Current run">
        <div className="app-context-bar__identity">
          <span className="app-context-bar__label">Current run</span>
          <strong>{activeRun ? `Run ${activeRun.id.slice(0, 8)}` : 'No run selected'}</strong>
          {scenario ? <span className="app-context-bar__scenario">{scenario.committee}</span> : null}
        </div>
        <div className="app-context-bar__state">
          <span className={`app-context-bar__dot app-context-bar__dot--${activeRun?.status ?? 'none'}`} aria-hidden="true" />
          <span>{runStatusLabel(activeRun)}</span>
          {activeRun ? <span className="app-context-bar__step">Step {displayStepForHeader ?? activeRun.stepSeq}</span> : null}
        </div>
      </div> : null}
      <main id="main-content" className={mainClass}>
        {pageContent}
      </main>
      {overlays}
    </div>
  );
  // Task 3: the real mount — viewport width (useIsMobile, 640px) picks the
  // shell. Mobile gets the shared pageContent inside MobileShell + overlays;
  // desktop keeps the rail layout pixel-identical.
  if (mobile) {
    return (
      <>
        <MobileShell
          page={page}
          onNavigate={navigatePage}
          run={activeRun}
          statusText={runStatusLabel(activeRun)}
          onPalette={() => setPaletteOpen(true)}
          onMore={handleMore}
        >
          <main id="main-content" className={mainClass}>
            {pageContent}
          </main>
        </MobileShell>
        {overlays}
      </>
    );
  }
  return appShell;
}

/** Dirty = draft differs from the baseline (saved defaults, else server runtime). */
function draftIsDirty(draft: DraftSettings, saved: DraftSettings | undefined, runtime: RuntimeSettings | undefined): boolean {
  const baseline = saved ?? (runtime ? draftFromRuntime(runtime) : undefined);
  if (!baseline) return false;
  return JSON.stringify(draft) !== JSON.stringify(baseline);
}
