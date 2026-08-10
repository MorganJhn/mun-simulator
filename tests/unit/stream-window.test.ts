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
  nextBeforeCursor,
  oldestLoadedPage,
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
      window = appendOlderPage(window, ref.cursor, ref.olderCursor, 15);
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
      window = appendOlderPage(window, chain[index]!.cursor, chain[index]!.olderCursor, 12);
    }
    // Cap reached with more history available.
    expect(atRetentionCap(window, 12)).toBe(true);
    expect(window.olderPages).toHaveLength(12);
    // The 13th load is REFUSED — nothing is evicted, nothing new is added.
    const before = window.olderPages;
    const after = appendOlderPage(window, 'cursor-12', 'cursor-13', 12);
    expect(after.olderPages).toHaveLength(12);
    expect(after.olderPages).toEqual(before);
    expect(nextBeforeCursor(after, 'live')).toBe('cursor-12');
  });

  it('a drained record (oldest olderCursor null) exits the cap state and reports no earlier pages', () => {
    let window: LoadedStreamWindow = emptyStreamWindow();
    const chain = syntheticChain(12, null);
    for (let index = 0; index < 12; index += 1) {
      window = appendOlderPage(window, chain[index]!.cursor, chain[index]!.olderCursor, 12);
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
    window = appendOlderPage(window, 'c1', 'c2', 12);
    window = appendOlderPage(window, 'c1', 'c2', 12);
    expect(window.olderPages).toHaveLength(1);
    // Before any page loads, the live edge's olderCursor is the fallback.
    expect(nextBeforeCursor(emptyStreamWindow(), 'live-cursor')).toBe('live-cursor');
    // Once one page is loaded, its olderCursor is authoritative.
    expect(nextBeforeCursor(window, 'live-cursor')).toBe('c2');
  });
});
