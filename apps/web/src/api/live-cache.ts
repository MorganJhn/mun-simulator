/**
 * §15.2: pure, testable cache effects of one live-envelope batch.
 *
 * The SSE wiring (use-live-run.ts) delegates ALL cache mutation here — no
 * DOM, no timers, no EventSource: just a query client, a run id, and the
 * envelope payload. The unit tests (tests/unit/live-cache.test.ts) pin the
 * exact dedup/replace semantics and the signal → query-key projection.
 */
import type { QueryClient } from '@tanstack/react-query';
import { INVALIDATIONS } from './live-signals.js';
import { workspaceKeys, STREAM_PAGE_SIZE } from './query-keys.js';
import type { LiveSignal, StreamMoment, StreamSnapshot } from '../types.js';

/**
 * §corrective F2 seam: a moment that lives in an OLDER loaded page (created
 * before the live-edge window, updated after it) must be patched where it is
 * displayed, not only at the live edge. Every stream-page cache is patched
 * by moment id with a revision guard.
 *
 * The LIVE EDGE cache holds the LATEST PAGE only. A connect replay re-emits
 * older history as moment_added; merging it into the live edge would
 * silently re-expand the default screen to the full run. Moments older than
 * the live-edge window belong to stream-page caches and are fetched on
 * demand.
 */
export function applyMomentBatchToCaches(queryClient: QueryClient, runId: string, batch: StreamMoment[]): void {
  // Branch-aware live-edge patch: only the active branch's stream should receive new moments.
  // The SSE batch is already filtered to the active lineage (projector rebuild), so patching
  // inactive branches would incorrectly show new moments on preserved history.
  const journey = queryClient.getQueryData(['journey', runId]) as { activeBranchId?: string | null } | undefined;
  const activeBranchId = journey?.activeBranchId ?? null;
  const streamKeys = (activeBranchId
    ? [workspaceKeys.stream(runId, activeBranchId)]
    : queryClient.getQueriesData<StreamSnapshot | undefined>({ queryKey: ['workspace', runId, 'stream'] }).map(([k]) => k as readonly unknown[])) as (readonly unknown[])[];
  const targetKeys = streamKeys.length ? streamKeys : [workspaceKeys.stream(runId, activeBranchId)] as (readonly unknown[])[];
  for (const streamKey of targetKeys) {
  queryClient.setQueryData<StreamSnapshot | undefined>(streamKey as any, (current) => {
    if (!current) return current;
    let next = current.moments.slice();
    let latest = current.latestStreamSeq;
    let changed = false;
    // §15.3: index the live-edge moments by id ONCE — the original patch
    // re-scanned `next` per batch moment (O(batch × moments)); the index is
    // updated when a moment is appended so duplicate ids in one batch
    // replace in place exactly like the old findIndex loop.
    const indexById = new Map<string, number>();
    next.forEach((moment, index) => indexById.set(moment.id, index));
    const oldestSeq = next[0]?.firstStreamSeq ?? 0;
    for (const moment of batch) {
      if (moment.firstStreamSeq < oldestSeq) continue;
      const index = indexById.get(moment.id);
      if (index !== undefined && next[index]!.revision >= moment.revision) continue;
      if (index !== undefined) next[index] = moment;
      else {
        next.push(moment);
        indexById.set(moment.id, next.length - 1);
      }
      changed = true;
      latest = Math.max(latest, moment.lastStreamSeq);
    }
    if (!changed) return current;
    next.sort((a, b) => a.firstStreamSeq - b.firstStreamSeq || a.lastStreamSeq - b.lastStreamSeq);
    // §37: keep the live-edge cache bounded. The edge must hold AT MOST the
    // newest STREAM_PAGE_SIZE moments (the same bound as a server page):
    // after merge + sort, trim to the newest page. Older moments belong to
    // the stream-page caches (patched above by moment id), never the edge —
    // so a long-lived run cannot grow the default screen unboundedly. The
    // server `total`/hasEarlier semantics are untouched (they come from the
    // snapshot, not from this cache).
    if (next.length > STREAM_PAGE_SIZE) {
      next = next.slice(-STREAM_PAGE_SIZE);
    }
    return { ...current, moments: next, latestStreamSeq: latest };
  });
  }
  // §15.3: index the batch by moment id ONCE — the page patch used to call
  // batch.find(...) per page moment (O(pages × moments × batch)). When the
  // batch carries two revisions of the same moment, the NEWEST wins (the
  // old first-match `find` could apply a stale revision).
  const byId = new Map<string, StreamMoment>();
  for (const moment of batch) byId.set(moment.id, moment);
  const pageEntries = queryClient.getQueriesData<StreamSnapshot | undefined>({
    queryKey: ['workspace', runId, 'stream-page'],
  });
  for (const [pageKey, pageData] of pageEntries) {
    if (!pageData) continue;
    let pageChanged = false;
    const pageMoments = pageData.moments.map((moment) => {
      const update = byId.get(moment.id);
      if (update === undefined || update.revision <= moment.revision) return moment;
      pageChanged = true;
      return update;
    });
    if (pageChanged) queryClient.setQueryData(pageKey, { ...pageData, moments: pageMoments });
  }
}

/**
 * §15.2: pure projection of envelope signals → the query keys they
 * invalidate (the INVALIDATIONS table in live-signals.ts). The debounced
 * hook wiring coalesces these keys; this function is the single source of
 * the signal → key expansion.
 */
export function invalidationKeys(runId: string, signals: readonly LiveSignal[]): readonly (readonly unknown[])[] {
  const keys: (readonly unknown[])[] = [];
  for (const signal of signals) {
    for (const key of INVALIDATIONS[signal]?.(runId) ?? []) keys.push(key);
  }
  return keys;
}

/** §15.2: immediately invalidate every query key for the given signals. */
export function invalidateSignals(queryClient: QueryClient, runId: string, signals: readonly LiveSignal[]): void {
  for (const key of invalidationKeys(runId, signals)) void queryClient.invalidateQueries({ queryKey: key });
}
