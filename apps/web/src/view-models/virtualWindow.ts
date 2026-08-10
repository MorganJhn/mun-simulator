/**
 * §41: pure visible-range computation over the FLAT proceedings row list.
 *
 * The ProceedingsStream virtualizer mounts only a window of rows (visible
 * range + overscan) so a large run never materializes thousands of DOM
 * nodes. Before per-row dynamic measurements exist (first paint), the
 * window is computed from the scroll offset with a uniform row-height
 * estimate; @tanstack/react-virtual then refines it with measured sizes.
 * This pure function is the deterministic floor of that window — and the
 * unit-tested contract for the bounded-mount guarantee (§43.4: window size
 * ≪ row count with overscan).
 */
export type VisibleRange = { start: number; end: number };

export function visibleRange(
  rowCount: number,
  scrollTop: number,
  viewportHeight: number,
  estimateHeight: number,
  overscan: number,
): VisibleRange {
  if (rowCount <= 0) return { start: 0, end: -1 };
  if (viewportHeight <= 0 || estimateHeight <= 0) {
    // Container not laid out yet: render a small initial chunk only, never
    // the whole list.
    return { start: 0, end: Math.min(rowCount - 1, Math.max(0, overscan * 2 - 1)) };
  }
  const start = Math.max(0, Math.floor(scrollTop / estimateHeight) - overscan);
  const end = Math.min(rowCount - 1, Math.ceil((scrollTop + viewportHeight) / estimateHeight) + overscan);
  return { start, end };
}
