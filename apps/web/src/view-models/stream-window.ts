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
  /** §revision 2.0 D: the newer cursor this page advertises (for the
   * historical window's Load-newer movement). Null when the record has
   * nothing newer than this page. */
  newerCursor: string | null;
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
export function appendOlderPage(window: LoadedStreamWindow, cursor: string, snapshot: { olderCursor: string | null; newerCursor: string | null }, maxOlderPages: number): LoadedStreamWindow {
  if (window.olderPages.some((page) => page.cursor === cursor)) return window;
  if (window.olderPages.length >= maxOlderPages) return window;
  return { olderPages: [...window.olderPages, { cursor, olderCursor: snapshot.olderCursor, newerCursor: snapshot.newerCursor }] };
}

// ---------------------------------------------------------------------------
// §revision 2.0 D: the HISTORICAL navigation window — a bounded viewport
// around a requested committed step, independent of the live-adjacent
// retention cap. The window is anchored at the step's first stream moment;
// pages move earlier/newer ONLY by explicit user action and NEVER walk the
// full run. Own cap: MAX_HISTORICAL_WINDOW_PAGES total (anchor + older +
// newer). When the cap is exceeded by paging, the OPPOSITE edge is evicted
// — acceptable because the UI is explicitly operating a bounded historical
// viewport (§7), never pretending the path to the live edge is loaded.
// ---------------------------------------------------------------------------

export interface HistoricalStreamWindow {
  /** The committed step this window is anchored at. */
  anchorStep: number;
  /** The opaque anchor cursor (the step's first stream moment). */
  anchorCursor: string;
  /** Pages strictly older than the anchor page, ordered OLDEST first. */
  olderPages: StreamPageRef[];
  /** The page ending at the anchor (its newest moment is the step's first
   * stream moment). */
  anchorPage: StreamPageRef;
  /** Pages strictly newer than the anchor page, ordered oldest first. */
  newerPages: StreamPageRef[];
}

/** The historical page ref for the snapshot served as the anchor. */
export function historicalAnchorPage(anchorStep: number, anchorCursor: string, snapshot: { olderCursor: string | null; newerCursor: string | null }): HistoricalStreamWindow {
  return {
    anchorStep,
    anchorCursor,
    olderPages: [],
    anchorPage: { cursor: anchorCursor, olderCursor: snapshot.olderCursor, newerCursor: snapshot.newerCursor },
    newerPages: [],
  };
}

/** All page refs in render order (oldest → newest). */
export function historicalPageRefs(window: HistoricalStreamWindow): StreamPageRef[] {
  return [...window.olderPages, window.anchorPage, ...window.newerPages];
}

/** The page counts stay within the historical cap. */
export function historicalWindowSize(window: HistoricalStreamWindow): number {
  return window.olderPages.length + 1 + window.newerPages.length;
}

/** Load-earlier in the historical viewport: prepend a page strictly older
 * than the current oldest; evict the NEWEST page (the opposite edge) once
 * the cap would be exceeded. Refused when the oldest page's olderCursor is
 * null (drained) or the cursor is already loaded. */
export function pushHistoricalOlder(window: HistoricalStreamWindow, cursor: string, snapshot: { olderCursor: string | null; newerCursor: string | null }, maxPages: number): HistoricalStreamWindow {
  if (window.olderPages.some((page) => page.cursor === cursor) || window.anchorPage.cursor === cursor || window.newerPages.some((page) => page.cursor === cursor)) return window;
  const olderPages = [{ cursor, olderCursor: snapshot.olderCursor, newerCursor: snapshot.newerCursor }, ...window.olderPages];
  let newerPages = window.newerPages;
  if (olderPages.length + 1 + newerPages.length > maxPages) {
    if (newerPages.length > 0) {
      newerPages = newerPages.slice(0, newerPages.length - 1);
    } else {
      // No opposite edge to evict: refuse the append (the viewport stays
      // within its cap rather than growing without bound).
      return window;
    }
  }
  return { ...window, olderPages, newerPages };
}

/** Load-newer in the historical viewport: append a page strictly newer than
 * the current newest; evict the OLDEST page (the opposite edge) once the cap
 * would be exceeded. Refused when the newest page's newerCursor is null. */
export function pushHistoricalNewer(window: HistoricalStreamWindow, cursor: string, snapshot: { olderCursor: string | null; newerCursor: string | null }, maxPages: number): HistoricalStreamWindow {
  if (window.olderPages.some((page) => page.cursor === cursor) || window.anchorPage.cursor === cursor || window.newerPages.some((page) => page.cursor === cursor)) return window;
  let olderPages = window.olderPages;
  const newerPages = [...window.newerPages, { cursor, olderCursor: snapshot.olderCursor, newerCursor: snapshot.newerCursor }];
  if (olderPages.length + 1 + newerPages.length > maxPages) {
    if (olderPages.length > 0) {
      olderPages = olderPages.slice(1);
    } else {
      return window;
    }
  }
  return { ...window, olderPages, newerPages };
}

/** The next `before` cursor in the historical viewport (null = drained). */
export function historicalNextOlderCursor(window: HistoricalStreamWindow): string | null {
  const oldest = window.olderPages[0] ?? window.anchorPage;
  return oldest.olderCursor;
}

/** The next `after` cursor in the historical viewport (null = drained). */
export function historicalNextNewerCursor(window: HistoricalStreamWindow): string | null {
  const newest = window.newerPages[window.newerPages.length - 1] ?? window.anchorPage;
  return newest.newerCursor;
}
