/**
 * §post-remediation Revision B: the loaded-window retention model.
 *
 * The loaded proceedings window NEVER silently drops an interior page: pages
 * are only appended, the retention cap REFUSES further loads, and the loaded
 * window is therefore always contiguous with the live edge by construction.
 * This test drives 15 synthetic pages through the model and asserts:
 *  - the cursor chain stays contiguous (ref[i].olderCursor === ref[i+1].cursor);
 *  - the near-live page (load-order index 0) is never evicted;
 *  - no page disappears without a replacement contiguous page;
 *  - at the cap, further loads are refused and the cap state is reported;
 *  - a fully drained record (oldest olderCursor === null) exits the cap state.
 */
import { describe, expect, it } from 'vitest';
import {
  appendOlderPage,
  atRetentionCap,
  emptyStreamWindow,
  historicalAnchorPage,
  historicalNextNewerCursor,
  historicalNextOlderCursor,
  historicalPageRefs,
  historicalWindowSize,
  nextBeforeCursor,
  oldestLoadedPage,
  pushHistoricalNewer,
  pushHistoricalOlder,
  type LoadedStreamWindow,
} from '../../apps/web/src/view-models/stream-window.js';

/** Build a synthetic chain of `count` page refs: page i was fetched with
 * cursor c_i and advertises olderCursor c_{i+1} (page i+1 is older). The
 * final page advertises `tailOlderCursor`. */
function syntheticChain(count: number, tailOlderCursor: string | null): Array<{ cursor: string; olderCursor: string | null }> {
  const refs: Array<{ cursor: string; olderCursor: string | null }> = [];
  for (let index = 0; index < count; index += 1) {
    const cursor = `cursor-${index}`;
    const olderCursor = index === count - 1 ? tailOlderCursor : `cursor-${index + 1}`;
    refs.push({ cursor, olderCursor });
  }
  return refs;
}

describe('stream window retention (§post-remediation Revision B)', () => {
  it('loading 15 synthetic pages never evicts an interior page and keeps the cursor chain contiguous', () => {
    const chain = syntheticChain(15, 'cursor-15');
    let window: LoadedStreamWindow = emptyStreamWindow();
    // Live edge says history exists before cursor-0.
    expect(nextBeforeCursor(window, 'cursor-0')).toBe('cursor-0');
    for (let index = 0; index < 15; index += 1) {
      const ref = chain[index]!;
      window = appendOlderPage(window, ref.cursor, { olderCursor: ref.olderCursor, newerCursor: null }, 15);
    }
    // All 15 pages retained — the cap REFUSES, it never evicts.
    expect(window.olderPages).toHaveLength(15);
    // Load-order contiguity: every consecutive pair chains (page[i]'s
    // olderCursor === page[i+1]'s cursor) and the chain is monotonically
    // older. This is the property the old index-0 eviction broke.
    for (let index = 0; index < window.olderPages.length - 1; index += 1) {
      expect(window.olderPages[index]!.olderCursor).toBe(window.olderPages[index + 1]!.cursor);
    }
    // The near-live page (index 0) survives every load.
    expect(window.olderPages[0]!.cursor).toBe('cursor-0');
    // The oldest loaded page drives the next cursor.
    expect(nextBeforeCursor(window, 'irrelevant-live-cursor')).toBe('cursor-15');
  });

  it('at the retention cap further loads are refused and the cap state is reported', () => {
    let window: LoadedStreamWindow = emptyStreamWindow();
    const chain = syntheticChain(16, 'cursor-16');
    for (let index = 0; index < 12; index += 1) {
      window = appendOlderPage(window, chain[index]!.cursor, { olderCursor: chain[index]!.olderCursor, newerCursor: null }, 12);
    }
    // Cap reached with more history available.
    expect(atRetentionCap(window, 12)).toBe(true);
    expect(window.olderPages).toHaveLength(12);
    // The 13th load is REFUSED — nothing is evicted, nothing new is added.
    const before = window.olderPages;
    const after = appendOlderPage(window, 'cursor-12', { olderCursor: 'cursor-13', newerCursor: null }, 12);
    expect(after.olderPages).toHaveLength(12);
    expect(after.olderPages).toEqual(before);
    expect(nextBeforeCursor(after, 'live')).toBe('cursor-12');
  });

  it('a drained record (oldest olderCursor null) exits the cap state and reports no earlier pages', () => {
    let window: LoadedStreamWindow = emptyStreamWindow();
    const chain = syntheticChain(12, null);
    for (let index = 0; index < 12; index += 1) {
      window = appendOlderPage(window, chain[index]!.cursor, { olderCursor: chain[index]!.olderCursor, newerCursor: null }, 12);
    }
    // Cap reached, but the record is DRAINED — the load-earlier affordance
    // simply disappears (no notice needed).
    expect(atRetentionCap(window, 12)).toBe(false);
    expect(nextBeforeCursor(window, 'live')).toBeNull();
    expect(oldestLoadedPage(window)!.olderCursor).toBeNull();
    // The near-live page is still present.
    expect(window.olderPages[0]!.cursor).toBe('cursor-0');
  });

  it('duplicate cursors are no-ops and the live-edge fallback applies only before the first page', () => {
    let window: LoadedStreamWindow = emptyStreamWindow();
    window = appendOlderPage(window, 'c1', { olderCursor: 'c2', newerCursor: null }, 12);
    window = appendOlderPage(window, 'c1', { olderCursor: 'c2', newerCursor: null }, 12);
    expect(window.olderPages).toHaveLength(1);
    // Before any page loads, the live edge's olderCursor is the fallback.
    expect(nextBeforeCursor(emptyStreamWindow(), 'live-cursor')).toBe('live-cursor');
    // Once one page is loaded, its olderCursor is authoritative.
    expect(nextBeforeCursor(window, 'live-cursor')).toBe('c2');
  });
});

describe('historical stream window (§revision 2.0 D)', () => {
  const SNAP = (olderCursor: string | null, newerCursor: string | null) => ({ olderCursor, newerCursor });

  it('the anchor window starts at the requested step with an empty page set around it', () => {
    const window = historicalAnchorPage(42, 'anchor-cursor', SNAP('older-1', 'newer-1'));
    expect(window.anchorStep).toBe(42);
    expect(window.anchorCursor).toBe('anchor-cursor');
    expect(window.anchorPage).toEqual({ cursor: 'anchor-cursor', olderCursor: 'older-1', newerCursor: 'newer-1' });
    expect(window.olderPages).toHaveLength(0);
    expect(window.newerPages).toHaveLength(0);
    expect(historicalPageRefs(window)).toEqual([window.anchorPage]);
    expect(historicalNextOlderCursor(window)).toBe('older-1');
    expect(historicalNextNewerCursor(window)).toBe('newer-1');
  });

  it('paging older/newer stays within the historical cap; with no opposite edge the append is refused', () => {
    let window = historicalAnchorPage(1, 'anchor', SNAP('o1', 'n1'));
    // Four older pages: anchor + 4 = 5 (the cap).
    for (let index = 1; index <= 4; index += 1) {
      window = pushHistoricalOlder(window, `o${index}`, SNAP(index === 4 ? null : `o${index + 1}`, null), 5);
    }
    expect(historicalWindowSize(window)).toBe(5);
    // A fifth older page with NO newer pages to evict is REFUSED.
    const before = window;
    window = pushHistoricalOlder(window, 'o5', SNAP(null, null), 5);
    expect(window).toEqual(before);
    // Drained older edge: the next older cursor is null.
    expect(historicalNextOlderCursor(window)).toBeNull();
  });

  it('paging one edge evicts the OPPOSITE edge once the cap is exceeded (bounded historical viewport)', () => {
    let window = historicalAnchorPage(1, 'anchor', SNAP('o1', 'n1'));
    window = pushHistoricalNewer(window, 'n1', SNAP(null, 'n2'), 5);
    window = pushHistoricalNewer(window, 'n2', SNAP(null, null), 5);
    expect(historicalWindowSize(window)).toBe(3); // anchor + n1 + n2
    // Three older pages now: total 6 > 5 → the NEWEST page (n2) is evicted.
    window = pushHistoricalOlder(window, 'o1', SNAP('o2', null), 5);
    window = pushHistoricalOlder(window, 'o2', SNAP('o3', null), 5);
    window = pushHistoricalOlder(window, 'o3', SNAP('o4', null), 5);
    expect(historicalWindowSize(window)).toBe(5);
    expect(window.newerPages.map((page) => page.cursor)).toEqual(['n1']);
    expect(window.olderPages.map((page) => page.cursor)).toEqual(['o3', 'o2', 'o1']);
    // Render order is contiguous oldest → newest.
    expect(historicalPageRefs(window).map((page) => page.cursor)).toEqual(['o3', 'o2', 'o1', 'anchor', 'n1']);
    // The opposite direction evicts the oldest page.
    window = pushHistoricalNewer(window, 'n3', SNAP(null, null), 5);
    expect(historicalWindowSize(window)).toBe(5);
    expect(window.olderPages.map((page) => page.cursor)).toEqual(['o2', 'o1']);
  });

  it('duplicate cursors are no-ops in the historical viewport', () => {
    let window = historicalAnchorPage(1, 'anchor', SNAP('o1', null));
    window = pushHistoricalOlder(window, 'o1', SNAP(null, 'anchor'), 5);
    expect(historicalWindowSize(window)).toBe(2);
    const before = window;
    window = pushHistoricalOlder(window, 'o1', SNAP(null, 'anchor'), 5);
    window = pushHistoricalNewer(window, 'anchor', SNAP(null, null), 5);
    expect(window).toEqual(before);
  });

  it('drained newer edge reports no next newer cursor', () => {
    const window = historicalAnchorPage(1, 'anchor', SNAP(null, null));
    expect(historicalNextOlderCursor(window)).toBeNull();
    expect(historicalNextNewerCursor(window)).toBeNull();
  });
});
