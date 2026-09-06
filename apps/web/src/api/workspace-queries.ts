import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueries, type UseQueryResult } from '@tanstack/react-query';
import type {
  ActivityDetail,
  ActivityTraceResponse,
  CommitteeDocumentRevisionView,
  CommitteeDocumentView,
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
  StreamAnchorResponse,
  StreamMoment,
  StreamSnapshot,
  ToolCallRecord,
  TraceEvent,
} from '../types.js';
import { queryClient } from '../query.js';
import { apiRequest } from './client.js';
import { workspaceKeys, workspaceFamily, STREAM_PAGE_SIZE, MAX_RETAINED_OLDER_PAGES, MAX_HISTORICAL_WINDOW_PAGES } from './query-keys.js';
import { toolReasoningRowsFromTrace } from '../view-models/proceedings.js';
import {
  appendOlderPage,
  atRetentionCap,
  emptyStreamWindow,
  historicalAnchorPage,
  historicalNextNewerCursor,
  historicalNextOlderCursor,
  historicalPageRefs,
  nextBeforeCursor,
  pushHistoricalNewer,
  pushHistoricalOlder,
  type HistoricalStreamWindow,
  type LoadedStreamWindow,
} from '../view-models/stream-window.js';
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
export function useWorkspaceStream(runId: string | undefined, branchId?: string | null) {
  return useQuery({
    queryKey: workspaceKeys.stream(runId ?? '', branchId ?? null),
    queryFn: () => apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?limit=${STREAM_PAGE_SIZE}`),
    enabled: Boolean(runId),
  });
}

export type StreamWindowMode = 'live' | 'historical';

export type PagedStreamView = {
  /** Rendered moments: the live window (live tail + loaded older pages) in
   * live mode; the bounded historical viewport in historical mode. */
  moments: StreamMoment[];
  latestStreamSeq: number;
  total: number;
  /** Live mode only: whether the live window has more history to load. */
  hasEarlier: boolean;
  /** §post-remediation Revision B: true when MAX_RETAINED_OLDER_PAGES older
   * pages are loaded AND more history exists — the UI must replace the
   * Load-earlier button with the historical-window limit notice (deep
   * history remains reachable through rewind/jump). */
  historyCapReached: boolean;
  loadingEarlier: boolean;
  loadEarlier: () => void;
  // ---- §revision 2.0 D: historical navigation mode ----
  mode: StreamWindowMode;
  /** The committed step the historical viewport is anchored at. */
  historicalAnchorStep: number | null;
  /** Anchor resolution in flight (a rewind target is being located). */
  historicalLoading: boolean;
  /** A stable error when the anchor could not be resolved (never a silent
   * timeout). */
  historicalError: string | null;
  /** Historical paging in flight. */
  loadingHistoricalPage: boolean;
  /** Historical mode: whether older/newer history exists around the window. */
  hasHistoricalEarlier: boolean;
  hasHistoricalLater: boolean;
  /** Select a committed step: direct anchor lookup → bounded historical
   * window. Always enters historical mode (the live window stays cached for
   * Return live). */
  jumpToStep: (step: number) => void;
  /** Re-issue the last failed anchor resolution. */
  historicalRetry: () => void;
  loadHistoricalEarlier: () => void;
  loadHistoricalNewer: () => void;
  /** Discard the historical viewport and restore the live window. */
  returnLive: () => void;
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

/** §perf: poll/SSE payloads rebuild moment objects with identical content.
 * Two snapshots hold the same stream iff every moment matches on id +
 * revision/status/lastStreamSeq (revision bumps on any moment update, so a
 * live-status transition always compares unequal). */
export function sameStreamMoments(previous: StreamMoment[], next: StreamMoment[]): boolean {
  if (previous.length !== next.length) return false;
  return next.every((moment, index) => {
    const prior = previous[index];
    return prior !== undefined
      && prior.id === moment.id
      && prior.revision === moment.revision
      && prior.status === moment.status
      && prior.lastStreamSeq === moment.lastStreamSeq;
  });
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
export function usePagedWorkspaceStream(runId: string | undefined, branchId?: string | null): PagedStreamView {
  const live = useWorkspaceStream(runId, branchId);
  // §post-remediation Revision B: the loaded-window model. Cursors alone
  // encoded order-by-position; the explicit LoadedStreamWindow carries the
  // page refs (cursor + olderCursor chain) and NEVER evicts an
  // interior/near-live page — pages are only appended, and once the cap is
  // reached further loads are refused (the UI shows the limit notice
  // instead of a silently missing page).
  const [window, setWindow] = useState<LoadedStreamWindow>(() => emptyStreamWindow());
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  // §revision 2.0 D: the historical navigation window. Mode is exclusive:
  // in historical mode the live older-page observers are detached and only
  // the bounded historical viewport is rendered. The live window stays
  // cached for instant Return live.
  const [mode, setMode] = useState<StreamWindowMode>('live');
  const [historical, setHistorical] = useState<HistoricalStreamWindow | null>(null);
  const [historicalLoading, setHistoricalLoading] = useState(false);
  const [historicalError, setHistoricalError] = useState<string | null>(null);
  const [loadingHistoricalPage, setLoadingHistoricalPage] = useState(false);
  /** The step the last anchor attempt targeted (kept on failure so the
   * stable error can offer Retry). */
  const [pendingAnchorStep, setPendingAnchorStep] = useState<number | null>(null);

  // Drop all window state when the run changes (the old run's page caches
  // stay keyed under the old runId and are untouched).
  useEffect(() => {
    setWindow(emptyStreamWindow());
    setLoadingEarlier(false);
    setMode('live');
    setHistorical(null);
    setHistoricalError(null);
    setLoadingHistoricalPage(false);
  }, [runId, branchId]);

  // Observe every loaded LIVE page from the query cache: the App-level SSE
  // patch updates these entries in place, and the rendered rows follow.
  // §post-remediation Revision B: loaded pages are IMMUTABLE snapshots —
  // never auto-refetched on observer mount/focus (each load would duplicate
  // the before= request). SSE patches and explicit command invalidations
  // still refresh them.
  // §revision 2.0 D: in historical mode the live older pages are NOT
  // observed — only the bounded historical viewport is active.
  const livePageQueries = useQueries({
    queries: mode === 'live' ? window.olderPages.map((page) => ({
      queryKey: workspaceKeys.streamPage(runId ?? '', branchId ?? null, page.cursor, STREAM_PAGE_SIZE),
      queryFn: () => apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?before=${encodeURIComponent(page.cursor)}&limit=${STREAM_PAGE_SIZE}`),
      enabled: Boolean(runId),
      staleTime: Infinity,
      gcTime: Infinity,
      refetchOnMount: false,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    })) : [],
  });

  // The historical viewport pages. The ANCHOR ref is fetched through the
  // stream-anchor endpoint (whose page ENDS at the anchor); earlier/newer
  // refs through the keyset before=/after= cursors. Separate query family:
  // SSE patches and signal invalidations never touch these keys, so the
  // viewport stays stable until the user pages or returns live (§8).
  const historicalQueries = useQueries({
    queries: mode === 'historical' && historical !== null ? historicalPageRefs(historical).map((page, index) => ({
      queryKey: workspaceKeys.historicalStreamPage(runId ?? '', branchId ?? null, page.cursor, STREAM_PAGE_SIZE),
      queryFn: index === 0 && page.cursor === historical.anchorCursor
        ? () => apiRequest<StreamAnchorResponse>(`/api/v2/runs/${runId}/stream-anchor?stepSeq=${historical.anchorStep}&limit=${STREAM_PAGE_SIZE}`).then((response) => response.page)
        : () => apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?before=${encodeURIComponent(page.cursor)}&limit=${STREAM_PAGE_SIZE}`),
      enabled: Boolean(runId),
      staleTime: Infinity,
      gcTime: Infinity,
      refetchOnMount: false,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    })) : [],
  });

  // §post-remediation Revision B: the next `before` cursor comes from the
  // window model — the oldest loaded page's `olderCursor` is authoritative
  // once a page is loaded; the live edge's cursor is the fallback ONLY
  // while no older page has loaded (a complete page's null is final).
  const nextBefore = nextBeforeCursor(window, live.data?.olderCursor ?? null);
  const hasEarlier = nextBefore !== null;
  const historyCapReached = atRetentionCap(window, MAX_RETAINED_OLDER_PAGES);

  const loadEarlier = useCallback(() => {
    // §post-remediation Revision B: at the retention cap the affordance is
    // REFUSED — nothing is evicted and no interior page ever disappears.
    if (!runId || loadingEarlier || nextBefore === null || atRetentionCap(window, MAX_RETAINED_OLDER_PAGES)) return;
    setLoadingEarlier(true);
    void queryClient
      .fetchQuery({
        queryKey: workspaceKeys.streamPage(runId, branchId ?? null, nextBefore, STREAM_PAGE_SIZE),
        queryFn: () => apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?before=${encodeURIComponent(nextBefore)}&limit=${STREAM_PAGE_SIZE}`),
        staleTime: Infinity,
        gcTime: Infinity,
      })
      .then((snapshot) => {
        setWindow((current) => appendOlderPage(current, nextBefore, snapshot, MAX_RETAINED_OLDER_PAGES));
      })
      .finally(() => setLoadingEarlier(false));
  }, [runId, branchId, loadingEarlier, nextBefore, window]);

  // §revision 2.0 D: enter the historical viewport at a committed step.
  // Direct anchor lookup (persisted, one request) — never a page walk.
  const jumpToStep = useCallback((step: number) => {
    if (!runId) return;
    setHistoricalLoading(true);
    setHistoricalError(null);
    setHistorical(null);
    setPendingAnchorStep(step);
    void queryClient
      .fetchQuery({
        queryKey: workspaceKeys.streamAnchor(runId, branchId ?? null, step),
        queryFn: () => apiRequest<StreamAnchorResponse>(`/api/v2/runs/${runId}/stream-anchor?stepSeq=${step}&limit=${STREAM_PAGE_SIZE}`),
        staleTime: Infinity,
        gcTime: Infinity,
      })
      .then((response) => {
        // Materialize the anchor page into the historical cache so the
        // observer below renders it (the anchor endpoint's page ENDS at
        // the anchor — it is not reachable through before=/after=).
        queryClient.setQueryData(workspaceKeys.historicalStreamPage(runId, branchId ?? null, response.cursor, STREAM_PAGE_SIZE), response.page);
        setHistorical(historicalAnchorPage(response.stepSeq, response.cursor, response.page));
        setMode('historical');
      })
      .catch(() => {
        setHistoricalError(`Step ${step} could not be located in the stream record. Try again or rewind to a different step.`);
      })
      .finally(() => setHistoricalLoading(false));
  }, [runId, branchId]);

  const historicalRetry = useCallback(() => {
    if (historicalError !== null && pendingAnchorStep !== null) {
      jumpToStep(pendingAnchorStep);
    }
  }, [historicalError, pendingAnchorStep, jumpToStep]);

  // §revision 2.0 D: bounded earlier/newer movement inside the historical
  // viewport. Each page is fetched by cursor and appended to its edge;
  // the OPPOSITE edge is evicted once the window cap would be exceeded
  // (the UI is explicitly operating a bounded historical viewport).
  const loadHistoricalEarlier = useCallback(() => {
    if (!runId || historical === null || loadingHistoricalPage) return;
    const cursor = historicalNextOlderCursor(historical);
    if (cursor === null) return;
    setLoadingHistoricalPage(true);
    void queryClient
      .fetchQuery({
        queryKey: workspaceKeys.historicalStreamPage(runId, branchId ?? null, cursor, STREAM_PAGE_SIZE),
        queryFn: () => apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?before=${encodeURIComponent(cursor)}&limit=${STREAM_PAGE_SIZE}`),
        staleTime: Infinity,
        gcTime: Infinity,
      })
      .then((snapshot) => {
        setHistorical((current) => current === null ? current : pushHistoricalOlder(current, cursor, snapshot, MAX_HISTORICAL_WINDOW_PAGES));
      })
      .finally(() => setLoadingHistoricalPage(false));
  }, [runId, branchId, historical, loadingHistoricalPage]);

  const loadHistoricalNewer = useCallback(() => {
    if (!runId || historical === null || loadingHistoricalPage) return;
    const cursor = historicalNextNewerCursor(historical);
    if (cursor === null) return;
    setLoadingHistoricalPage(true);
    void queryClient
      .fetchQuery({
        queryKey: workspaceKeys.historicalStreamPage(runId, branchId ?? null, cursor, STREAM_PAGE_SIZE),
        queryFn: () => apiRequest<StreamSnapshot>(`/api/v2/runs/${runId}/stream?after=${encodeURIComponent(cursor)}&limit=${STREAM_PAGE_SIZE}`),
        staleTime: Infinity,
        gcTime: Infinity,
      })
      .then((snapshot) => {
        setHistorical((current) => current === null ? current : pushHistoricalNewer(current, cursor, snapshot, MAX_HISTORICAL_WINDOW_PAGES));
      })
      .finally(() => setLoadingHistoricalPage(false));
  }, [runId, branchId, historical, loadingHistoricalPage]);

  const returnLive = useCallback(() => {
    if (!runId) return;
    // Discard the historical viewport: its pages are immutable snapshots
    // and must not linger in the active cache (bounded memory).
    queryClient.removeQueries({ queryKey: ['workspace', runId, 'historical-stream-page', branchId ?? ''] });
    queryClient.removeQueries({ queryKey: ['workspace', runId, 'stream-anchor', branchId ?? ''] });
    setHistorical(null);
    setHistoricalError(null);
    setHistoricalLoading(false);
    setLoadingHistoricalPage(false);
    setPendingAnchorStep(null);
    setMode('live');
    // Revalidate the live edge (the SSE patch usually has it fresh; the
    // revalidation covers a reconnect gap).
    void queryClient.invalidateQueries({ queryKey: workspaceKeys.stream(runId, branchId ?? null) });
  }, [runId, branchId]);

  // `useQueries` returns a new result array on every caller render. Preserve
  // the page-data arrays when their members did not change, or an
  // inspector-only state update would rebuild every stream moment and all
  // proceedings rows.
  const livePageDataNow = livePageQueries.map((query) => query.data).filter((data): data is StreamSnapshot => data !== undefined);
  const stableLivePageDataRef = useRef<StreamSnapshot[]>([]);
  const previousLivePageData = stableLivePageDataRef.current ?? [];
  if (
    previousLivePageData.length !== livePageDataNow.length
    || livePageDataNow.some((page, index) => previousLivePageData[index] !== page)
  ) {
    stableLivePageDataRef.current = livePageDataNow;
  }
  const stableLivePageData = stableLivePageDataRef.current;

  const historicalPageDataNow = historicalQueries.map((query) => query.data).filter((data): data is StreamSnapshot => data !== undefined);
  const stableHistoricalPageDataRef = useRef<StreamSnapshot[]>([]);
  const previousHistoricalPageData = stableHistoricalPageDataRef.current ?? [];
  if (
    previousHistoricalPageData.length !== historicalPageDataNow.length
    || historicalPageDataNow.some((page, index) => previousHistoricalPageData[index] !== page)
  ) {
    stableHistoricalPageDataRef.current = historicalPageDataNow;
  }
  const stableHistoricalPageData = stableHistoricalPageDataRef.current;

  const momentsNow = useMemo(
    () => mode === 'historical'
      ? mergeStreamPages(stableHistoricalPageData, undefined)
      : mergeStreamPages(stableLivePageData, live.data),
    [mode, stableHistoricalPageData, stableLivePageData, live.data],
  );
  // §perf: SSE patches and polls rebuild moment objects; keep the previous
  // array identity when no moment changed so buildProceedings, the roster's
  // live-activity derivation, and every memoized row skip the re-render.
  const momentsRef = useRef<StreamMoment[]>([]);
  if (!sameStreamMoments(momentsRef.current, momentsNow)) momentsRef.current = momentsNow;
  const moments = momentsRef.current;

  const hasHistoricalEarlier = historical !== null && historicalNextOlderCursor(historical) !== null;
  const hasHistoricalLater = historical !== null && historicalNextNewerCursor(historical) !== null;

  return {
    moments,
    latestStreamSeq: live.data?.latestStreamSeq ?? 0,
    total: mode === 'historical' ? (historicalPageDataNow[historicalPageDataNow.length - 1]?.total ?? live.data?.total ?? 0) : live.data?.total ?? 0,
    hasEarlier,
    historyCapReached,
    loadingEarlier,
    loadEarlier,
    mode,
    historicalAnchorStep: historical?.anchorStep ?? null,
    historicalLoading,
    historicalError,
    loadingHistoricalPage,
    hasHistoricalEarlier,
    hasHistoricalLater,
    jumpToStep,
    historicalRetry,
    loadHistoricalEarlier,
    loadHistoricalNewer,
    returnLive,
  };
}

export function useWorkspaceEvents<T = TraceEvent[]>(runId: string | undefined, branchId?: string | null, options?: { select?: (events: TraceEvent[]) => T }): UseQueryResult<T> {
  return useQuery({
    queryKey: workspaceKeys.events(runId ?? '', branchId ?? null),
    queryFn: () => apiRequest<TraceEvent[]>(`/api/v1/runs/${runId}/events`),
    enabled: Boolean(runId),
    ...(options?.select ? { select: options.select } : {}),
  });
}

export function useWorkspaceState<T = ProceduralState>(runId: string | undefined, branchIdOrStepSeq?: string | number | null, stepSeqOrOptions?: number | { refetchInterval?: number | false; select?: (state: ProceduralState) => T }, maybeOptions?: { refetchInterval?: number | false; select?: (state: ProceduralState) => T }) {
  let branchId: string | null | undefined;
  let stepSeq: number | undefined;
  let options: { refetchInterval?: number | false; select?: (state: ProceduralState) => T } | undefined;
  if (typeof branchIdOrStepSeq === 'number') {
    branchId = null;
    stepSeq = branchIdOrStepSeq;
    options = stepSeqOrOptions as { refetchInterval?: number | false; select?: (state: ProceduralState) => T } | undefined;
  } else if (branchIdOrStepSeq === null || typeof branchIdOrStepSeq === 'string') {
    branchId = branchIdOrStepSeq;
    if (typeof stepSeqOrOptions === 'number') {
      stepSeq = stepSeqOrOptions;
      options = maybeOptions;
    } else {
      stepSeq = undefined;
      options = stepSeqOrOptions as { refetchInterval?: number | false; select?: (state: ProceduralState) => T } | undefined;
    }
  } else {
    branchId = undefined;
    stepSeq = undefined;
    options = undefined;
  }
  return useQuery({
    queryKey: workspaceKeys.state(runId ?? '', branchId ?? null, stepSeq),
    queryFn: () => apiRequest<ProceduralState>(`/api/v1/runs/${runId}/state${stepSeq === undefined ? '' : `?stepSeq=${stepSeq}`}`),
    enabled: Boolean(runId),
    refetchInterval: options?.refetchInterval ?? false,
    // §perf: a committed-step snapshot is immutable — cache it for the
    // session and never revalidate it (same pattern as historical pages).
    ...(stepSeq !== undefined
      ? { staleTime: Infinity, gcTime: Infinity, refetchOnMount: false, refetchOnReconnect: false, refetchOnWindowFocus: false }
      : {}),
    ...(options?.select ? { select: options.select } : {}),
  });
}

export function useWorkspaceSteps<T = ResolutionStep[]>(runId: string | undefined, branchId?: string | null, options?: { select?: (steps: ResolutionStep[]) => T }) {
  return useQuery({
    queryKey: workspaceKeys.steps(runId ?? '', branchId ?? null),
    queryFn: () => apiRequest<ResolutionStep[]>(`/api/v1/runs/${runId}/steps`),
    enabled: Boolean(runId),
    ...(options?.select ? { select: options.select } : {}),
  });
}

export function useWorkspaceDelegates<T = Delegate[]>(runId: string | undefined, options?: { select?: (delegates: Delegate[]) => T }) {
  return useQuery({
    queryKey: workspaceKeys.delegates(runId ?? ''),
    queryFn: () => apiRequest<Delegate[]>(`/api/v1/runs/${runId}/delegates`),
    enabled: Boolean(runId),
    ...(options?.select ? { select: options.select } : {}),
  });
}

export function useWorkspaceControl<T = RunControlView>(runId: string | undefined, options?: { refetchInterval?: number | false; select?: (control: RunControlView) => T }) {
  return useQuery({
    queryKey: workspaceKeys.control(runId ?? ''),
    queryFn: () => apiRequest<RunControlView>(`/api/v2/runs/${runId}/control`),
    enabled: Boolean(runId),
    // §15.5: run.control_updated/step.committed signals refresh control on
    // every change; the poll is anti-entropy only (see antiEntropyPollInterval).
    refetchInterval: options?.refetchInterval ?? false,
    ...(options?.select ? { select: options.select } : {}),
  });
}

/** §audit PERF-13: the committed record layer is fetched on demand. The
 * workspace loads invocations/tool calls/steps/events because the
 * proceedings view model renders from them; context records, provider
 * calls, and traces load only when their inspector/tab is open. */

/** Private context records — workspace: delegate inspector only;
 * diagnostics: State/Context tabs. Gate by passing `runId` only when the
 * consumer is active; the cache makes revisits instant. */
export function usePrivateContext<T = ContextReading[]>(runId: string | undefined, options?: { select?: (context: ContextReading[]) => T }) {
  return useQuery({
    queryKey: workspaceKeys.context(runId ?? ''),
    queryFn: () => apiRequest<ContextReading[]>(`/api/v1/runs/${runId}/context`),
    enabled: Boolean(runId),
    ...(options?.select ? { select: options.select } : {}),
  });
}

/** Provider call records — Diagnostics · Calls tab only. */
export function usePrivateCalls<T = ProviderMessage[]>(runId: string | undefined, options?: { select?: (calls: ProviderMessage[]) => T }) {
  return useQuery({
    queryKey: workspaceKeys.calls(runId ?? ''),
    queryFn: () => apiRequest<ProviderMessage[]>(`/api/v1/runs/${runId}/provider-calls`),
    enabled: Boolean(runId),
    ...(options?.select ? { select: options.select } : {}),
  });
}

export function usePrivateInvocations<T = Invocation[]>(runId: string | undefined, options?: { select?: (invocations: Invocation[]) => T }) {
  return useQuery({
    queryKey: workspaceKeys.invocations(runId ?? ''),
    queryFn: () => apiRequest<Invocation[]>(`/api/v1/runs/${runId}/invocations`),
    enabled: Boolean(runId),
    ...(options?.select ? { select: options.select } : {}),
  });
}

export function usePrivateToolCalls<T = ToolCallRecord[]>(runId: string | undefined, options?: { enabled?: boolean; select?: (toolCalls: ToolCallRecord[]) => T }) {
  return useQuery({
    queryKey: workspaceKeys.toolCalls(runId ?? ''),
    queryFn: () => apiRequest<ToolCallRecord[]>(`/api/v1/runs/${runId}/tool-calls`),
    enabled: Boolean(runId) && (options?.enabled ?? true),
    ...(options?.select ? { select: options.select } : {}),
  });
}

/** §40: run-wide traces load WITHOUT polling by default. SSE signals
 * (trace.updated → activity-trace family, step.committed → traces key)
 * invalidate the focused and run-wide record queries on every change, so a
 * fixed poll is unnecessary outside Diagnostics, which opts into the 2s
 * cadence explicitly. */
export function usePrivateTraces<T = InvocationTrace[]>(runId: string | undefined, options?: { refetchInterval?: number | false; view?: 'full' | 'stream'; select?: (traces: InvocationTrace[]) => T }) {
  const view = options?.view ?? 'full';
  return useQuery({
    queryKey: view === 'stream' ? workspaceKeys.streamTraces(runId ?? '') : workspaceKeys.traces(runId ?? ''),
    queryFn: () => apiRequest<InvocationTrace[]>(`/api/v1/runs/${runId}/traces${view === 'stream' ? '?view=stream' : ''}`),
    enabled: Boolean(runId),
    refetchInterval: options?.refetchInterval ?? false,
    ...(options?.select ? { select: options.select } : {}),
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

/** Warm document + revisions before selection (hover prefetch). */
export function prefetchDocument(runId: string, documentId: string): void {
  void Promise.all([
    queryClient.prefetchQuery({
      queryKey: workspaceKeys.document(runId, documentId),
      queryFn: () => apiRequest<CommitteeDocumentView>(`/api/v2/runs/${runId}/documents/${documentId}`),
      staleTime: 30_000,
    }),
    queryClient.prefetchQuery({
      queryKey: workspaceKeys.documentRevisions(runId, documentId),
      queryFn: () => apiRequest<CommitteeDocumentRevisionView[]>(`/api/v2/runs/${runId}/documents/${documentId}/revisions`),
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
  options: { live?: boolean } = {},
): Record<string, { toolRows: MomentToolRow[]; reasoningRows: MomentReasoningRow[] }> {
  const traces = useQueries({
    queries: activityIds.map((activityId) => ({
      queryKey: workspaceKeys.activityTrace(runId ?? '', activityId),
      queryFn: () => apiRequest<ActivityTraceResponse>(`/api/v2/runs/${runId}/activities/${activityId}/trace`),
      enabled: Boolean(runId),
      staleTime: 30_000,
      // Chunked reasoning streams into the trace node without emitting SSE
      // events per chunk — poll while the run is live so the active tail moves.
      refetchInterval: options.live ? 1_000 : false,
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
    // A pinned-step snapshot is immutable — cache it, never revalidate.
    refetchInterval: stepSeq !== undefined ? false : (enabledExtra ? 2_000 : false),
    ...(stepSeq !== undefined
      ? { staleTime: Infinity, gcTime: Infinity, refetchOnMount: false, refetchOnReconnect: false, refetchOnWindowFocus: false }
      : {}),
  });
}

/** Committed-step detail — Step inspector only (selected step resources are
 * fetched only when selected, §21.1). Committed steps are immutable. */
export function useStepDetail(runId: string | undefined, stepId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.stepDetail(runId ?? '', stepId ?? ''),
    queryFn: () => apiRequest<StepDetail>(`/api/v2/runs/${runId}/steps/${stepId}`),
    enabled: Boolean(runId && stepId),
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnMount: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
}
