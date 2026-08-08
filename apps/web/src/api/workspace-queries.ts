import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type {
  ActivityDetail,
  ActivityTraceResponse,
  ContextReading,
  Delegate,
  DelegateDebug,
  Invocation,
  InvocationTrace,
  ProceduralState,
  ProviderMessage,
  ResolutionStep,
  RunControlView,
  StepDetail,
  StreamMoment,
  StreamSnapshot,
  ToolCallRecord,
  TraceEvent,
} from '../types.js';
import { queryClient } from '../query.js';
import { apiRequest } from './client.js';
import { workspaceKeys } from './query-keys.js';

/** §audit PERF-15: the server clamps a snapshot page to 200 moments
 * (apps/api/src/server.ts §10.2); the default screen loads exactly one
 * page and older pages on demand. */
export const STREAM_PAGE_SIZE = 200;

/** One bounded page of the materialized stream snapshot. The server orders
 * by stable moment ordering with `after` as an OFFSET from the oldest
 * moment (oldest first), so the LATEST page of a run with `total` moments
 * starts at `max(0, total - STREAM_PAGE_SIZE)`. */
export function useWorkspaceStreamPage(runId: string | undefined, offset: number, limit: number) {
  return useQuery({
    queryKey: workspaceKeys.streamPage(runId ?? '', offset, limit),
    queryFn: () => apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?after=${offset}&limit=${limit}`),
    enabled: Boolean(runId),
  });
}

/** The LIVE EDGE of the stream: only the latest page of moments, cached
 * under workspaceKeys.stream so the App-level SSE patch/invalidation keeps
 * it fresh. A 1-moment offset probe tracks the total so the latest-page
 * offset follows the run as it grows. This replaces the eager
 * fetch-all-moments snapshot (§audit PERF-13/PERF-15).
 *
 * The offset is resolved AT FETCH TIME (the probe is ensured first): the
 * closure-captured total would go stale between an SSE invalidation and the
 * refetch, silently fetching the FIRST page again and growing the default
 * screen back to the whole history. */
export function useWorkspaceStream(runId: string | undefined) {
  const probe = useWorkspaceStreamPage(runId, 0, 1);
  const total = probe.data?.total ?? 0;
  return useQuery({
    queryKey: workspaceKeys.stream(runId ?? ''),
    queryFn: async () => {
      if (!runId) throw new Error('No run selected.');
      // A FRESH probe every time, read DIRECTLY (never the query cache):
      // the global staleTime (1.5 s) would make fetchQuery return the
      // cached total, and a stale total anchors the page at the WRONG
      // offset — growing the default screen back to the whole history.
      // The probe is a 1-moment request; its cost is trivial.
      const fresh = await apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?after=0&limit=1`);
      const offset = Math.max(0, fresh.total - STREAM_PAGE_SIZE);
      return apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?after=${offset}&limit=${STREAM_PAGE_SIZE}`);
    },
    enabled: Boolean(runId && probe.data !== undefined),
    // A run that fits one page is fully covered by the probe response; show
    // it while the canonical page fetch resolves.
    ...(total <= STREAM_PAGE_SIZE ? { placeholderData: () => probe.data } : {}),
  });
}

export type PagedStreamView = {
  /** All loaded moments, oldest first (older pages + the live latest page). */
  moments: StreamMoment[];
  latestStreamSeq: number;
  total: number;
  hasEarlier: boolean;
  loadingEarlier: boolean;
  loadEarlier: () => void;
};

/** §audit PERF-15: paged stream composition for the workspace. The default
 * screen loads only the LATEST page (≤ 200 moments); "load earlier" fetches
 * the previous page (older offset) and prepends it. Every page is cached
 * under its own (offset, limit) key, so revisits are instant. SSE live
 * updates keep flowing into the newest page through workspaceKeys.stream.
 *
 * NOTE ON THE VIEW MODEL: the proceedings timeline (buildProceedings) is
 * rendered from THESE stream moments (§remediation S2) — the v1 committed
 * record layer is fetched only on demand for detail surfaces. */
export function usePagedWorkspaceStream(runId: string | undefined): PagedStreamView {
  const live = useWorkspaceStream(runId);
  const [olderPages, setOlderPages] = useState<Array<{ offset: number; moments: StreamMoment[] }>>([]);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [initializedRun, setInitializedRun] = useState<string | undefined>(undefined);

  const total = live.data?.total ?? 0;
  const latestOffset = Math.max(0, total - STREAM_PAGE_SIZE);
  const liveMoments = live.data?.moments ?? [];

  // Reset accumulated older pages when the run changes or the live page
  // first resolves after a run switch.
  useEffect(() => {
    if (!runId || live.data === undefined) return;
    if (initializedRun === runId) return;
    setInitializedRun(runId);
    setOlderPages([]);
  }, [runId, live.data, initializedRun]);

  const oldestOffset = olderPages[0]?.offset ?? latestOffset;
  const hasEarlier = oldestOffset > 0;

  const loadEarlier = useCallback(() => {
    if (!runId || loadingEarlier) return;
    if (oldestOffset <= 0) return;
    const nextOffset = Math.max(0, oldestOffset - STREAM_PAGE_SIZE);
    setLoadingEarlier(true);
    void queryClient
      .fetchQuery({
        queryKey: workspaceKeys.streamPage(runId, nextOffset, STREAM_PAGE_SIZE),
        queryFn: () => apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?after=${nextOffset}&limit=${STREAM_PAGE_SIZE}`),
      })
      .then((page) => {
        setOlderPages((current) => [{ offset: nextOffset, moments: page.moments }, ...current]);
      })
      .finally(() => setLoadingEarlier(false));
  }, [runId, loadingEarlier, oldestOffset]);

  const moments = useMemo(() => {
    const seen = new Set<string>();
    const merged: StreamMoment[] = [];
    for (const page of olderPages) {
      for (const moment of page.moments) {
        if (seen.has(moment.id)) continue;
        seen.add(moment.id);
        merged.push(moment);
      }
    }
    for (const moment of liveMoments) {
      if (seen.has(moment.id)) continue;
      seen.add(moment.id);
      merged.push(moment);
    }
    return merged;
  }, [olderPages, liveMoments]);

  return {
    moments,
    latestStreamSeq: live.data?.latestStreamSeq ?? 0,
    total,
    hasEarlier,
    loadingEarlier,
    loadEarlier,
  };
}

export function useWorkspaceEvents(runId: string | undefined): UseQueryResult<TraceEvent[]> {
  return useQuery({
    queryKey: workspaceKeys.events(runId ?? ''),
    queryFn: () => apiRequest<TraceEvent[]>(`/api/v1/runs/${runId}/events`),
    enabled: Boolean(runId),
  });
}

export function useWorkspaceState(runId: string | undefined, stepSeq: number | undefined, options?: { refetchInterval?: number | false }) {
  return useQuery({
    queryKey: workspaceKeys.state(runId ?? '', stepSeq),
    queryFn: () => apiRequest<ProceduralState>(`/api/v1/runs/${runId}/state${stepSeq === undefined ? '' : `?stepSeq=${stepSeq}`}`),
    enabled: Boolean(runId),
    refetchInterval: options?.refetchInterval ?? 1500,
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

/** §audit PERF-13: the committed record layer is fetched on demand. The
 * workspace loads invocations/tool calls/steps/events because the
 * proceedings view model renders from them; context records, provider
 * calls, and traces load only when their inspector/tab is open. */

/** Private context records — workspace: delegate inspector only;
 * diagnostics: State/Context tabs. Gate by passing `runId` only when the
 * consumer is active; the cache makes revisits instant. */
export function usePrivateContext(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.context(runId ?? ''),
    queryFn: () => apiRequest<ContextReading[]>(`/api/v1/runs/${runId}/context`),
    enabled: Boolean(runId),
  });
}

/** Provider call records — Diagnostics · Calls tab only. */
export function usePrivateCalls(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.calls(runId ?? ''),
    queryFn: () => apiRequest<ProviderMessage[]>(`/api/v1/runs/${runId}/provider-calls`),
    enabled: Boolean(runId),
  });
}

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

/** Committed-step detail — Step inspector only (selected step resources are
 * fetched only when selected, §21.1). */
export function useStepDetail(runId: string | undefined, stepId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.stepDetail(runId ?? '', stepId ?? ''),
    queryFn: () => apiRequest<StepDetail>(`/api/v2/runs/${runId}/steps/${stepId}`),
    enabled: Boolean(runId && stepId),
  });
}
