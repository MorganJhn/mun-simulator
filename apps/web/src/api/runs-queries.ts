import { useQueries, useQuery } from '@tanstack/react-query';
import type { ExportArtifact, IntegrityReport, Run, RuntimeSettings, ScenarioEditorDraft, ScenarioSummary } from '../types.js';
import { apiRequest } from './client.js';
import { runKeys } from './query-keys.js';

export type CreateRunInput = {
  scenarioId: string;
  seed?: string;
  mode?: 'mock' | 'provider';
  mockProfile?: 'happy_path' | 'no_action' | 'fault_injection';
  model?: string;
  reasoningEffort?: string;
  provider?: Record<string, unknown>;
  limits?: Record<string, unknown>;
  messaging?: Record<string, unknown>;
  diplomacy?: Record<string, unknown>;
  documentTemplateIds?: Partial<Record<'position_paper' | 'working_paper' | 'draft_resolution', string>>;
  mockScripting?: Record<string, unknown>;
  delegateModels?: Record<string, string>;
  roleModels?: { chair?: string; monitor?: string };
  sourceSearch?: { mode: 'lexical_only' } | { mode: 'adaptive_hybrid'; modelFingerprint: string };
};


/** §audit PERF-12: the App shell owns the runs REGISTRY — the run list,
 * per-run fast health, export artifacts, scenarios, settings, and the
 * selected-run detail. The workspace never fetches these; it consumes
 * `selectedRun`/`runId` as a prop instead. */

export function useRunsRegistry() {
  return useQuery({ queryKey: runKeys.all, queryFn: () => apiRequest<Run[]>('/api/v1/runs') });
}

/** Selected-run detail (App-owned identity; also refreshed by SSE
 * run.status_changed / control updates). */
export function useRun(runId: string | undefined) {
  return useQuery({ queryKey: runKeys.run(runId ?? ''), queryFn: () => apiRequest<Run>(`/api/v1/runs/${runId}`), enabled: Boolean(runId) });
}

export function useScenarios() {
  return useQuery({ queryKey: runKeys.scenarios, queryFn: () => apiRequest<ScenarioSummary[]>('/api/v1/scenarios') });
}

export function useScenarioDraft(scenarioId: string | undefined) {
  return useQuery({ queryKey: runKeys.scenario(scenarioId ?? ''), queryFn: () => apiRequest<ScenarioEditorDraft>(`/api/v1/scenarios/${scenarioId}`), enabled: Boolean(scenarioId) });
}

export function useSettings() {
  return useQuery({ queryKey: runKeys.settings, queryFn: () => apiRequest<RuntimeSettings>('/api/v1/settings') });
}

/** Fast per-run health (§audit PERF-09): the Runs registry and the workspace
 * integrity line share ONE cache entry (runKeys.integrity) — the deep
 * integrity report is on-demand in Diagnostics (useRunIntegrityReport). */
export function useRunHealth(runId: string | undefined) {
  return useQuery({
    queryKey: runKeys.integrity(runId ?? ''),
    queryFn: () => apiRequest<IntegrityReport>(`/api/v2/runs/${runId}/health`),
    enabled: Boolean(runId),
    retry: false,
  });
}

/** Registry batch: one health query per run (Runs page). */
export function useRunHealthQueries(runs: Run[]) {
  return useQueries({
    queries: runs.map((run) => ({
      queryKey: runKeys.integrity(run.id),
      queryFn: () => apiRequest<IntegrityReport>(`/api/v2/runs/${run.id}/health`),
      retry: false,
    })),
  });
}

/** Per-run export artifacts (Runs page + Diagnostics integrity tab). */
export function useRunExports(runId: string | undefined) {
  return useQuery({
    queryKey: runKeys.export(runId ?? ''),
    queryFn: () => apiRequest<ExportArtifact[]>(`/api/v1/runs/${runId}/exports`),
    enabled: Boolean(runId),
  });
}

/** Registry batch: one exports query per run (Runs page). */
export function useRunExportsQueries(runs: Run[]) {
  return useQueries({
    queries: runs.map((run) => ({
      queryKey: runKeys.export(run.id),
      queryFn: () => apiRequest<ExportArtifact[]>(`/api/v1/runs/${run.id}/exports`),
    })),
  });
}

/** Deep integrity report — Diagnostics · Integrity tab only (PERF-13: this
 * stays intentionally on-demand and never fires on the default screen). */
export function useRunIntegrityReport(runId: string | undefined) {
  return useQuery({
    queryKey: runKeys.integrityReport(runId ?? ''),
    queryFn: () => apiRequest<IntegrityReport>(`/api/v1/runs/${runId}/integrity`),
    enabled: Boolean(runId),
  });
}
