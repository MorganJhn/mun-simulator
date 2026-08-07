import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type {
  ActivityDetail,
  ActivityTraceResponse,
  ContextReading,
  Delegate,
  DelegateDebug,
  IntegrityReport,
  Invocation,
  InvocationTrace,
  ProceduralState,
  ResolutionStep,
  Run,
  RunControlView,
  StreamMoment,
  StreamSnapshot,
  ToolCallRecord,
  TraceEvent,
} from '../types.js';
import { apiRequest } from './client.js';
import { runKeys, workspaceKeys } from './query-keys.js';

/** §10.3: page ALL initial moments (the server clamps a page to 200); never
 * silently keep only the latest N. */
async function fetchAllMoments(runId: string): Promise<StreamSnapshot> {
  const pageSize = 200;
  let offset = 0;
  const all: StreamMoment[] = [];
  let latest = 0;
  for (;;) {
    const page = await apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?after=${offset}&limit=${pageSize}`);
    all.push(...page.moments);
    latest = page.latestStreamSeq;
    if (!page.hasMore || page.moments.length === 0) {
      return { runId, offset, limit: pageSize, total: page.total, hasMore: false, latestStreamSeq: latest, moments: all };
    }
    offset += page.moments.length;
  }
}

export function useRuns() {
  return useQuery({ queryKey: runKeys.all, queryFn: () => apiRequest<Run[]>('/api/v1/runs') });
}

export function useRun(runId: string | undefined) {
  return useQuery({ queryKey: runKeys.run(runId ?? ''), queryFn: () => apiRequest<Run>(`/api/v1/runs/${runId}`), enabled: Boolean(runId) });
}

export function useWorkspaceEvents(runId: string | undefined): UseQueryResult<TraceEvent[]> {
  return useQuery({
    queryKey: workspaceKeys.events(runId ?? ''),
    queryFn: () => apiRequest<TraceEvent[]>(`/api/v1/runs/${runId}/events`),
    enabled: Boolean(runId),
  });
}

export function useWorkspaceState(runId: string | undefined, stepSeq: number | undefined) {
  return useQuery({
    queryKey: workspaceKeys.state(runId ?? '', stepSeq),
    queryFn: () => apiRequest<ProceduralState>(`/api/v1/runs/${runId}/state${stepSeq === undefined ? '' : `?stepSeq=${stepSeq}`}`),
    enabled: Boolean(runId),
    refetchInterval: 1500,
  });
}

export function useWorkspaceSteps(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.steps(runId ?? ''),
    queryFn: () => apiRequest<ResolutionStep[]>(`/api/v1/runs/${runId}/steps`),
    enabled: Boolean(runId),
  });
}

export function useWorkspaceDelegates(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.delegates(runId ?? ''),
    queryFn: () => apiRequest<Delegate[]>(`/api/v1/runs/${runId}/delegates`),
    enabled: Boolean(runId),
  });
}

export function useWorkspaceControl(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.control(runId ?? ''),
    queryFn: () => apiRequest<RunControlView>(`/api/v2/runs/${runId}/control`),
    enabled: Boolean(runId),
    refetchInterval: 1500,
  });
}

/** Workspace integrity status (ui-revamp §18.8): the workspace renders only a
 * compact passed/warning/unavailable line with a link to Diagnostics — never
 * the full report. Operator-only by console authentication (C14). */
export function useWorkspaceIntegrity(runId: string | undefined) {
  return useQuery({
    queryKey: runKeys.integrity(runId ?? ''),
    // §audit PERF-09: fast per-run health; deep integrity is on-demand (Diagnostics).
    queryFn: () => apiRequest<IntegrityReport>(`/api/v2/runs/${runId}/health`),
    enabled: Boolean(runId),
    retry: false,
  });
}

export function useWorkspaceStream(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.stream(runId ?? ''),
    queryFn: () => fetchAllMoments(runId!),
    enabled: Boolean(runId),
  });
}

/** Private record layer — the operator console always reads it (C14). */
export function usePrivateInvocations(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.invocations(runId ?? ''),
    queryFn: () => apiRequest<Invocation[]>(`/api/v1/runs/${runId}/invocations`),
    enabled: Boolean(runId),
  });
}

export function usePrivateToolCalls(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.toolCalls(runId ?? ''),
    queryFn: () => apiRequest<ToolCallRecord[]>(`/api/v1/runs/${runId}/tool-calls`),
    enabled: Boolean(runId),
  });
}

export function usePrivateContext(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.context(runId ?? ''),
    queryFn: () => apiRequest<ContextReading[]>(`/api/v1/runs/${runId}/context`),
    enabled: Boolean(runId),
  });
}

export function usePrivateTraces(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.traces(runId ?? ''),
    queryFn: () => apiRequest<InvocationTrace[]>(`/api/v1/runs/${runId}/traces`),
    enabled: Boolean(runId),
  });
}

export function useActivityDetail(runId: string | undefined, activityId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.activity(runId ?? '', activityId ?? ''),
    queryFn: () => apiRequest<ActivityDetail>(`/api/v2/runs/${runId}/activities/${activityId}`),
    enabled: Boolean(runId && activityId),
  });
}

export function useActivityTrace(runId: string | undefined, activityId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.activityTrace(runId ?? '', activityId ?? ''),
    queryFn: () => apiRequest<ActivityTraceResponse>(`/api/v2/runs/${runId}/activities/${activityId}/trace`),
    enabled: Boolean(runId && activityId),
  });
}

export function useDelegateDebug(runId: string | undefined, delegateId: string | undefined, stepSeq: number | undefined, enabledExtra: boolean) {
  return useQuery({
    queryKey: workspaceKeys.delegateDebug(runId ?? '', delegateId ?? '', stepSeq),
    queryFn: () => apiRequest<DelegateDebug>(`/api/v1/runs/${runId}/delegates/${delegateId}/debug${stepSeq === undefined ? '' : `?stepSeq=${stepSeq}`}`),
    enabled: Boolean(runId && delegateId && enabledExtra),
  });
}
