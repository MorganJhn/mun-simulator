/**
 * §post-remediation Revision B: the loaded proceedings-history window.
 *
 * The loaded older pages are modeled explicitly instead of as a bare cursor
 * array. Invariant: the window NEVER silently drops an interior page. Pages
 * are only ever APPENDED (older history loads strictly before the oldest
 * loaded page); once the retention cap is reached, further loads are
 * REFUSED and the UI replaces the Load-earlier affordance with an explicit
 * limit notice (the rewind/jump path remains for deeper history). A loaded
 * window is therefore always contiguous with the live edge by construction
 * — no eviction, no invisible gaps, bounded memory (live page + at most
 * `maxOlderPages` older pages).
 */
export interface StreamPageRef {
  /** The opaque keyset cursor this page was fetched with (`before=`). */
  cursor: string;
  /** The older cursor this page advertises: null means the record is
   * drained — nothing further exists before this page. */
  olderCursor: string | null;
}

export interface LoadedStreamWindow {
  /** Older pages in LOAD ORDER: index 0 is nearest the live edge, the final
   * index is the oldest loaded page. Consecutive refs form a cursor chain
   * (ref[i].olderCursor === ref[i+1].cursor) while history remains. */
  olderPages: StreamPageRef[];
}

export const emptyStreamWindow = (): LoadedStreamWindow => ({ olderPages: [] });

/** The oldest loaded page, or undefined while no older page is loaded. */
export function oldestLoadedPage(window: LoadedStreamWindow): StreamPageRef | undefined {
  return window.olderPages[window.olderPages.length - 1];
}

/** True when the retention cap is reached AND more history still exists:
 * the Load-earlier affordance must be replaced by the limit notice. When
 * the oldest page's `olderCursor` is null the record is fully drained and
 * no notice is needed (there is simply nothing older). */
export function atRetentionCap(window: LoadedStreamWindow, maxOlderPages: number): boolean {
  const oldest = oldestLoadedPage(window);
  return window.olderPages.length >= maxOlderPages && oldest !== undefined && oldest.olderCursor !== null;
}

/** The next `before` cursor: the oldest loaded page's `olderCursor` is
 * authoritative once a page is loaded; the live edge's cursor is the
 * fallback ONLY while no older page has loaded. A complete page's null is
 * final (falling through to the live edge would resurrect the Load-earlier
 * affordance forever). */
export function nextBeforeCursor(window: LoadedStreamWindow, liveOlderCursor: string | null): string | null {
  const oldest = oldestLoadedPage(window);
  return oldest !== undefined ? oldest.olderCursor : liveOlderCursor;
}

/** Append a newly fetched page. NEVER evicts: when the cap is reached the
 * append is refused, so the window is always contiguous. Duplicate cursors
 * are no-ops. */
export function appendOlderPage(window: LoadedStreamWindow, cursor: string, olderCursor: string | null, maxOlderPages: number): LoadedStreamWindow {
  if (window.olderPages.some((page) => page.cursor === cursor)) return window;
  if (window.olderPages.length >= maxOlderPages) return window;
  return { olderPages: [...window.olderPages, { cursor, olderCursor }] };
}
