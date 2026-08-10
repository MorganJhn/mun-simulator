import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueries, type UseQueryResult } from '@tanstack/react-query';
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
import { workspaceKeys, STREAM_PAGE_SIZE } from './query-keys.js';
import { toolReasoningRowsFromTrace } from '../view-models/proceedings.js';
import type { MomentReasoningRow, MomentToolRow } from '../committeeMoments.model.js';

/** Re-exported for compatibility: the constant lives in query-keys.ts so the
 * pure live-cache module can import it without pulling in hooks. */
export { STREAM_PAGE_SIZE };

/** §15.5: anti-entropy polling cadence. SSE signals provide immediacy; the
 * poll is a fallback only — slow while running (10s), slower while paused
 * (30s), disabled for terminal runs and immutable historical views. */
export const ANTI_ENTROPY_POLL_MS = { running: 10_000, paused: 30_000 } as const;

/** §15.5: the refetch interval for a run's live state/control queries,
 * derived from the run status. `false` disables polling (immutable state:
 * terminal runs, unknown runs, historical snapshots). */
export function antiEntropyPollInterval(runStatus: string | undefined): number | false {
  if (runStatus === 'running') return ANTI_ENTROPY_POLL_MS.running;
  if (runStatus === 'paused') return ANTI_ENTROPY_POLL_MS.paused;
  return false;
}

/** The LIVE EDGE of the stream: only the latest page of moments, cached
 * under workspaceKeys.stream so the App-level SSE patch/invalidation keeps
 * it fresh. The server returns the TAIL page directly — no offset probe —
 * with `olderCursor`/`hasEarlier` telling the paged view whether history
 * exists before it (§corrective F2). */
export function useWorkspaceStream(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.stream(runId ?? ''),
    queryFn: () => apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?limit=${STREAM_PAGE_SIZE}`),
    enabled: Boolean(runId),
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

/** §corrective S3: one source of truth for the paged stream. The page DATA
 * lives in the query cache (workspaceKeys.streamPage) — the same cache the
 * App-level SSE patch updates by moment id — so a live update to a moment in
 * a loaded older page re-renders that row in place. No local-state copy of
 * page data exists to drift from the cache. `pages` are the loaded older
 * pages in load order (index 0 = nearest the live edge, last = oldest);
 * `live` is the live-edge snapshot. */
export function mergeStreamPages(pages: StreamSnapshot[], live: StreamSnapshot | undefined): StreamMoment[] {
  const seen = new Set<string>();
  const merged: StreamMoment[] = [];
  for (const page of pages) {
    for (const moment of page.moments) {
      if (seen.has(moment.id)) continue;
      seen.add(moment.id);
      merged.push(moment);
    }
  }
  for (const moment of live?.moments ?? []) {
    if (seen.has(moment.id)) continue;
    seen.add(moment.id);
    merged.push(moment);
  }
  return merged;
}

/** §audit PERF-15/§corrective F2: paged stream composition for the
 * workspace. The default screen loads only the LATEST page (≤ 200 moments);
 * "load earlier" fetches the page strictly before the oldest loaded cursor
 * and prepends it — keyset anchors never shift when the live tail grows.
 * Every page is cached under its own cursor key, so revisits are instant.
 * SSE live updates keep flowing into the newest page through
 * workspaceKeys.stream and patch matching moments across ALL loaded pages
 * (§corrective S3: the pages render FROM those patched caches — there is no
 * second copy).
 *
 * NOTE ON THE VIEW MODEL: the proceedings timeline (buildProceedings) is
 * rendered from THESE stream moments (§remediation S2) — the v1 committed
 * record layer is fetched only on demand for detail surfaces. */
export function usePagedWorkspaceStream(runId: string | undefined): PagedStreamView {
  const live = useWorkspaceStream(runId);
  // Cursors of the loaded older pages, in LOAD ORDER (index 0 = nearest the
  // live edge, last = oldest). The page DATA is NOT stored here — it lives
  // in the query cache under workspaceKeys.streamPage and is observed below.
  const [pageCursors, setPageCursors] = useState<string[]>([]);
  const [loadingEarlier, setLoadingEarlier] = useState(false);

  // §36: bounded history retention. Clicking "Load earlier" forever would
  // otherwise grow the loaded-page list AND its query-cache entries without
  // limit. Cap retained older pages at MAX_RETAINED_OLDER_PAGES (12 pages ×
  // ≤200 moments = ≤2400 historical moments): beyond the cap the OLDEST
  // loaded page (load-order index 0, nearest the live edge — the page that
  // has been loaded the longest and scrolled past) is evicted — its cursor
  // leaves the list AND its stream-page query is removed from the cache, so
  // memory stays bounded: the live edge + at most N historical pages. The
  // evicted page simply re-loads on demand if the user asks for it again.
  const MAX_RETAINED_OLDER_PAGES = 12;

  // Drop the loaded-page list when the run changes (the old run's page
  // caches stay keyed under the old runId and are untouched).
  useEffect(() => {
    setPageCursors([]);
  }, [runId]);

  // Observe every loaded page from the query cache: the App-level SSE patch
  // updates these entries in place, and the rendered rows follow.
  const pageQueries = useQueries({
    queries: pageCursors.map((cursor) => ({
      queryKey: workspaceKeys.streamPage(runId ?? '', cursor, STREAM_PAGE_SIZE),
      queryFn: () => apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?before=${encodeURIComponent(cursor)}&limit=${STREAM_PAGE_SIZE}`),
      enabled: Boolean(runId),
    })),
  });

  // The oldest LOADED page's data drives the next `before` cursor (its
  // `olderCursor` is authoritative once the page is loaded). The live-edge
  // cursor is the fallback ONLY while no older page has loaded yet — when
  // the oldest page is complete its `olderCursor` is null, and that null is
  // final (a `?? live.data?.olderCursor` fallback would resurrect the
  // load-earlier affordance forever).
  let oldestPageData: StreamSnapshot | undefined;
  for (let index = pageQueries.length - 1; index >= 0; index -= 1) {
    const data = pageQueries[index]?.data;
    if (data !== undefined && data !== null) { oldestPageData = data; break; }
  }
  const nextBefore = oldestPageData !== undefined
    ? oldestPageData.olderCursor
    : (live.data?.olderCursor ?? null);
  const hasEarlier = nextBefore !== null;

  const loadEarlier = useCallback(() => {
    if (!runId || loadingEarlier || nextBefore === null) return;
    setLoadingEarlier(true);
    void queryClient
      .fetchQuery({
        queryKey: workspaceKeys.streamPage(runId, nextBefore, STREAM_PAGE_SIZE),
        queryFn: () => apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?before=${encodeURIComponent(nextBefore)}&limit=${STREAM_PAGE_SIZE}`),
      })
      .then(() => {
        setPageCursors((current) => {
          const next = current.includes(nextBefore) ? current : [...current, nextBefore];
          // §36: evict the OLDEST loaded page (load-order index 0) once the
          // cap is exceeded — drop its cursor AND its query-cache entry so
          // memory stays bounded. The live edge + at most N older pages.
          if (next.length > MAX_RETAINED_OLDER_PAGES) {
            const evicted = next[0];
            if (evicted !== undefined) {
              void queryClient.removeQueries({ queryKey: workspaceKeys.streamPage(runId, evicted, STREAM_PAGE_SIZE) });
              return next.slice(1);
            }
          }
          return next;
        });
      })
      .finally(() => setLoadingEarlier(false));
  }, [runId, loadingEarlier, nextBefore]);

  // `useQueries` returns a new result array on every caller render. Preserve
  // the page-data array when its members did not change, or an inspector-only
  // state update would rebuild every stream moment and all proceedings rows.
  const pageDataNow = pageQueries.map((query) => query.data).filter((data): data is StreamSnapshot => data !== undefined);
  const stablePageDataRef = useRef<StreamSnapshot[]>([]);
  const previousPageData = stablePageDataRef.current ?? [];
  if (
    previousPageData.length !== pageDataNow.length
    || pageDataNow.some((page, index) => previousPageData[index] !== page)
  ) {
    stablePageDataRef.current = pageDataNow;
  }
  const stablePageData = stablePageDataRef.current;
  const moments = useMemo(
    () => mergeStreamPages(stablePageData, live.data),
    [stablePageData, live.data],
  );

  return {
    moments,
    latestStreamSeq: live.data?.latestStreamSeq ?? 0,
    total: live.data?.total ?? 0,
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
    // §15.5: SSE signals invalidate the live state on every change; the poll
    // is anti-entropy only. Callers pass antiEntropyPollInterval(run?.status)
    // for live views and false for immutable historical snapshots.
    refetchInterval: options?.refetchInterval ?? false,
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

export function useWorkspaceControl(runId: string | undefined, options?: { refetchInterval?: number | false }) {
  return useQuery({
    queryKey: workspaceKeys.control(runId ?? ''),
    queryFn: () => apiRequest<RunControlView>(`/api/v2/runs/${runId}/control`),
    enabled: Boolean(runId),
    // §15.5: run.control_updated/step.committed signals refresh control on
    // every change; the poll is anti-entropy only (see antiEntropyPollInterval).
    refetchInterval: options?.refetchInterval ?? false,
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

/** §40: run-wide traces load WITHOUT polling by default. SSE signals
 * (trace.updated → activity-trace family, step.committed → traces key)
 * invalidate the focused and run-wide record queries on every change, so a
 * fixed poll is unnecessary outside Diagnostics, which opts into the 2s
 * cadence explicitly. */
export function usePrivateTraces(runId: string | undefined, options?: { refetchInterval?: number | false }) {
  return useQuery({
    queryKey: workspaceKeys.traces(runId ?? ''),
    queryFn: () => apiRequest<InvocationTrace[]>(`/api/v1/runs/${runId}/traces`),
    enabled: Boolean(runId),
    refetchInterval: options?.refetchInterval ?? false,
  });
}

export function useActivityDetail(runId: string | undefined, activityId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.activity(runId ?? '', activityId ?? ''),
    queryFn: () => apiRequest<ActivityDetail>(`/api/v2/runs/${runId}/activities/${activityId}`),
    enabled: Boolean(runId && activityId),
    staleTime: 30_000,
  });
}

export function useActivityTrace(runId: string | undefined, activityId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.activityTrace(runId ?? '', activityId ?? ''),
    queryFn: () => apiRequest<ActivityTraceResponse>(`/api/v2/runs/${runId}/activities/${activityId}/trace`),
    enabled: Boolean(runId && activityId),
    staleTime: 30_000,
  });
}

/** Warm both independent inspector records before selection. */
export function prefetchActivityInspector(runId: string, activityId: string): void {
  void Promise.all([
    queryClient.prefetchQuery({
      queryKey: workspaceKeys.activity(runId, activityId),
      queryFn: () => apiRequest<ActivityDetail>(`/api/v2/runs/${runId}/activities/${activityId}`),
      staleTime: 30_000,
    }),
    queryClient.prefetchQuery({
      queryKey: workspaceKeys.activityTrace(runId, activityId),
      queryFn: () => apiRequest<ActivityTraceResponse>(`/api/v2/runs/${runId}/activities/${activityId}/trace`),
      staleTime: 30_000,
    }),
  ]);
}

/**
 * §39: focused per-activity tool/reasoning rows for EXPANDED activities.
 *
 * Full-detail proceedings show tool/reasoning rows for expanded activities
 * ONLY; those rows come from the v2 per-activity trace (persisted trace
 * nodes + tool-call refs) — never the run-wide v1 record layer. Only
 * expanded/selected activities fetch; mounting rows never trigger a request
 * (the fetch is driven by `expandedSteps`, not visibility).
 */
export function useExpandedActivityToolRows(
  runId: string | undefined,
  activityIds: readonly string[],
): Record<string, { toolRows: MomentToolRow[]; reasoningRows: MomentReasoningRow[] }> {
  const traces = useQueries({
    queries: activityIds.map((activityId) => ({
      queryKey: workspaceKeys.activityTrace(runId ?? '', activityId),
      queryFn: () => apiRequest<ActivityTraceResponse>(`/api/v2/runs/${runId}/activities/${activityId}/trace`),
      enabled: Boolean(runId),
      staleTime: 30_000,
    })),
  });
  const tracesData = traces.map((query) => query.data);
  // §41/§42: useQueries returns a new results array on EVERY render — the
  // memo must depend on stable data identities, not the array. Mirror the
  // stablePageDataRef pattern: keep the previous array, replace it only when
  // a member changed, and memoize over the stable reference (a plain array
  // dep, statically checkable).
  const tracesDataRef = useRef<(ActivityTraceResponse | undefined)[]>([]);
  const previousTracesData = tracesDataRef.current;
  if (
    previousTracesData.length !== tracesData.length
    || tracesData.some((data, index) => previousTracesData[index] !== data)
  ) {
    tracesDataRef.current = tracesData;
  }
  const stableTracesData = tracesDataRef.current;
  return useMemo(() => {
    const rows: Record<string, { toolRows: MomentToolRow[]; reasoningRows: MomentReasoningRow[] }> = {};
    stableTracesData.forEach((data, index) => {
      const activityId = activityIds[index];
      if (activityId === undefined || !data) return;
      rows[activityId] = toolReasoningRowsFromTrace(data, activityId);
    });
    return rows;
  }, [activityIds, stableTracesData]);
}

export function useDelegateDebug(runId: string | undefined, delegateId: string | undefined, stepSeq: number | undefined, enabledExtra: boolean) {
  return useQuery({
    queryKey: workspaceKeys.delegateDebug(runId ?? '', delegateId ?? '', stepSeq),
    queryFn: () => apiRequest<DelegateDebug>(`/api/v1/runs/${runId}/delegates/${delegateId}/debug${stepSeq === undefined ? '' : `?stepSeq=${stepSeq}`}`),
    enabled: Boolean(runId && delegateId && enabledExtra),
    // Preparation documents are an operator live surface. The same query
    // serves the inspector, so it refreshes only while a consumer enables it.
    refetchInterval: enabledExtra ? 2_000 : false,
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
