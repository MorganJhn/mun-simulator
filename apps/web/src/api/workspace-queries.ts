import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type {
  ActivityDetail,
  ActivityTraceResponse,
  ChairCapabilities,
  CommitteeDocumentView,
  ContextReading,
  Delegate,
  DelegateDebug,
  IntegrityReport,
  Invocation,
  InvocationTrace,
  ProceduralState,
  ProviderMessage,
  ResolutionStep,
  Run,
  RunControlView,
  StreamMoment,
  StreamSnapshot,
  SubstreamDetail,
  SubstreamSummary,
  ToolCallRecord,
  TraceEvent,
} from '../types.js';
import { apiRequest, type ApiView } from './client.js';
import { runKeys, workspaceKeys } from './query-keys.js';

/** §10.3: page ALL initial moments (the server clamps a page to 200); never
 * silently keep only the latest N. */
async function fetchAllMoments(runId: string, view: ApiView): Promise<StreamSnapshot> {
  const pageSize = 200;
  let offset = 0;
  const all: StreamMoment[] = [];
  let latest = 0;
  for (;;) {
    const page = await apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?after=${offset}&limit=${pageSize}`, { view });
    all.push(...page.moments);
    latest = page.latestStreamSeq;
    if (!page.hasMore || page.moments.length === 0) {
      return { runId, offset, limit: pageSize, total: page.total, hasMore: false, latestStreamSeq: latest, moments: all };
    }
    offset += page.moments.length;
  }
}

type QueryOptions = { view: ApiView; enabled?: boolean };

export function useRuns() {
  return useQuery({ queryKey: runKeys.all, queryFn: () => apiRequest<Run[]>('/api/v1/runs', { view: 'operator' }) });
}

export function useRun(runId: string | undefined, view: ApiView) {
  return useQuery({ queryKey: runKeys.run(runId ?? ''), queryFn: () => apiRequest<Run>(`/api/v1/runs/${runId}`, { view }), enabled: Boolean(runId) });
}

export function useWorkspaceEvents(runId: string | undefined, view: ApiView): UseQueryResult<TraceEvent[]> {
  return useQuery({
    queryKey: workspaceKeys.events(runId ?? ''),
    queryFn: () => apiRequest<TraceEvent[]>(`/api/v1/runs/${runId}/events`, { view }),
    enabled: Boolean(runId),
  });
}

export function useWorkspaceState(runId: string | undefined, stepSeq: number | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.state(runId ?? '', stepSeq),
    queryFn: () => apiRequest<ProceduralState>(`/api/v1/runs/${runId}/state${stepSeq === undefined ? '' : `?stepSeq=${stepSeq}`}`, { view }),
    enabled: Boolean(runId),
    refetchInterval: 1500,
  });
}

export function useWorkspaceSteps(runId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.steps(runId ?? ''),
    queryFn: () => apiRequest<ResolutionStep[]>(`/api/v1/runs/${runId}/steps`, { view }),
    enabled: Boolean(runId),
  });
}

export function useWorkspaceDelegates(runId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.delegates(runId ?? ''),
    queryFn: () => apiRequest<Delegate[]>(`/api/v1/runs/${runId}/delegates`, { view }),
    enabled: Boolean(runId),
  });
}

export function useWorkspaceControl(runId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.control(runId ?? ''),
    queryFn: () => apiRequest<RunControlView>(`/api/v2/runs/${runId}/control`, { view }),
    enabled: Boolean(runId),
    refetchInterval: 1500,
  });
}

/** Workspace integrity status (ui-revamp §18.8): the workspace renders only a
 * compact passed/warning/unavailable line with a link to Diagnostics — never
 * the full report. Operator view only; Public View never requests it. */
export function useWorkspaceIntegrity(runId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: runKeys.integrity(runId ?? ''),
    queryFn: () => apiRequest<IntegrityReport>(`/api/v1/runs/${runId}/integrity`, { view }),
    enabled: Boolean(runId) && view === 'operator',
    retry: false,
  });
}

export function useWorkspaceStream(runId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.stream(runId ?? ''),
    queryFn: () => fetchAllMoments(runId!, view),
    enabled: Boolean(runId),
  });
}

/** Private record layer — disabled in Public View (§24.5). */
export function usePrivateInvocations(runId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.invocations(runId ?? ''),
    queryFn: () => apiRequest<Invocation[]>(`/api/v1/runs/${runId}/invocations`, { view }),
    enabled: Boolean(runId) && view === 'operator',
  });
}

export function usePrivateToolCalls(runId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.toolCalls(runId ?? ''),
    queryFn: () => apiRequest<ToolCallRecord[]>(`/api/v1/runs/${runId}/tool-calls`, { view }),
    enabled: Boolean(runId) && view === 'operator',
  });
}

export function usePrivateContext(runId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.context(runId ?? ''),
    queryFn: () => apiRequest<ContextReading[]>(`/api/v1/runs/${runId}/context`, { view }),
    enabled: Boolean(runId) && view === 'operator',
  });
}

export function usePrivateTraces(runId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.traces(runId ?? ''),
    queryFn: () => apiRequest<InvocationTrace[]>(`/api/v1/runs/${runId}/traces`, { view }),
    enabled: Boolean(runId) && view === 'operator',
  });
}

export function useActivityDetail(runId: string | undefined, activityId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.activity(runId ?? '', activityId ?? ''),
    queryFn: () => apiRequest<ActivityDetail>(`/api/v2/runs/${runId}/activities/${activityId}`, { view }),
    enabled: Boolean(runId && activityId) && view === 'operator',
  });
}

export function useActivityTrace(runId: string | undefined, activityId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.activityTrace(runId ?? '', activityId ?? ''),
    queryFn: () => apiRequest<ActivityTraceResponse>(`/api/v2/runs/${runId}/activities/${activityId}/trace`, { view }),
    enabled: Boolean(runId && activityId) && view === 'operator',
  });
}

export function useDelegateDebug(runId: string | undefined, delegateId: string | undefined, stepSeq: number | undefined, view: ApiView, enabledExtra: boolean) {
  return useQuery({
    queryKey: workspaceKeys.delegateDebug(runId ?? '', delegateId ?? '', stepSeq),
    queryFn: () => apiRequest<DelegateDebug>(`/api/v1/runs/${runId}/delegates/${delegateId}/debug${stepSeq === undefined ? '' : `?stepSeq=${stepSeq}`}`, { view }),
    enabled: Boolean(runId && delegateId && enabledExtra) && view === 'operator',
  });
}

export type { QueryOptions };
