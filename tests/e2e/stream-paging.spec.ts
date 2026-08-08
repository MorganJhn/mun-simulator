/**
 * §20.11 / §audit PERF-15 paged stream e2e: the default proceedings screen
 * loads only the LATEST page of stream moments (STREAM_PAGE_SIZE = 200);
 * "Load earlier events" prepends the previous page; repeated loads never
 * duplicate the run's step sections (one `data-step` section per step — the
 * observable that catches overlapping-page duplicates). The SSE live edge
 * must not re-expand to the full history either: the oldest moment's row
 * appears only after load-earlier.
 */
import { expect, test, type Page } from '@playwright/test';
import { advance, createSubstreamRun } from './helpers.js';

const OPERATOR_HEADERS = { 'X-MUN-View': 'omniscient', Authorization: 'Bearer e2e-operator-token' };

/** Advance steps until the run's projected moment count exceeds one page.
 * The scripted substream scenario is used because its completed run projects
 * ~270 moments (comfortably two pages); the plain paros seed lands at the
 * 200 boundary and flips below it under wall-clock variance. */
async function exceedOnePage(page: Page, id: string, pageSize: number): Promise<void> {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const stream = (await (await page.request.get(`/api/v2/runs/${id}/stream?limit=1`, { headers: OPERATOR_HEADERS })).json()) as { total: number };
    if (stream.total > pageSize) return;
    await advance(page, 'advance_one_step', id);
    await page.waitForTimeout(500);
  }
  throw new Error('run did not exceed one stream page');
}

/** The oldest moment's id: walk `before` cursors to the oldest page
 * (§corrective F2 — pages are keyset-addressed, never offset-anchored). */
async function oldestMomentId(page: Page, id: string): Promise<string> {
  let pageResult = (await (await page.request.get(`/api/v2/runs/${id}/stream?limit=200`, { headers: OPERATOR_HEADERS })).json()) as { moments: Array<{ id: string }>; hasEarlier: boolean; olderCursor: string | null };
  while (pageResult.hasEarlier && pageResult.olderCursor !== null) {
    pageResult = (await (await page.request.get(`/api/v2/runs/${id}/stream?before=${encodeURIComponent(pageResult.olderCursor)}&limit=200`, { headers: OPERATOR_HEADERS })).json()) as { moments: Array<{ id: string }>; hasEarlier: boolean; olderCursor: string | null };
  }
  return pageResult.moments[0]!.id;
}

/** Each re-anchor/load re-renders the feed; wait for two consecutive stable
 * snapshots before measuring. */
async function settled(page: Page): Promise<{ stepSections: string[]; rows: string[] }> {
  let previous = '';
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const stepSections = await page.locator('.stream-step-section').evaluateAll((sections) => sections.map((section) => section.getAttribute('data-step') ?? ''));
    const rows = await page.locator('[data-row-key]').evaluateAll((rowNodes) => rowNodes.map((rowNode) => rowNode.getAttribute('data-row-key') ?? ''));
    const snapshot = `${stepSections.join(',')}|${rows.length}`;
    if (rows.length > 0 && snapshot === previous) return { stepSections, rows };
    previous = snapshot;
    await page.waitForTimeout(400);
  }
  throw new Error('stream did not settle');
}

test('paged stream: latest page only initially; load-earlier prepends without duplicates', async ({ page }) => {
  const { id } = await createSubstreamRun(page, 'paging-e2e');
  await exceedOnePage(page, id, 200);

  // The workspace has already re-anchored on the new total via SSE; wait for
  // the load-earlier affordance (hasEarlier ⇒ total > page size).
  const loadEarlier = page.getByRole('button', { name: 'Load earlier events' });
  await expect(loadEarlier).toBeVisible({ timeout: 15_000 });

  // Initial render: every step section appears exactly once (the live edge
  // is a page of moments, not the full history), and the row count is
  // bounded by one page plus one header row per step.
  const initial = await settled(page);
  expect(initial.stepSections.length).toBeGreaterThan(0);
  expect(new Set(initial.stepSections).size).toBe(initial.stepSections.length);
  expect(initial.rows.length).toBeGreaterThan(0);
  expect(initial.rows.length).toBeLessThanOrEqual(260);

  // The OLDEST moment is not rendered until its page is loaded on demand.
  const oldestKey = `notice-${await oldestMomentId(page, id)}`;
  expect(initial.rows).not.toContain(oldestKey);

  // Load earlier: the first page prepends — the oldest moment appears, the
  // step sections stay unique, and the row count grows by the page size at
  // most.
  await loadEarlier.click();
  const after = await settled(page);
  expect(after.rows).toContain(oldestKey);
  expect(after.rows.length).toBeGreaterThan(initial.rows.length);
  expect(after.rows.length).toBeLessThanOrEqual(initial.rows.length + 200);
  expect(new Set(after.stepSections).size).toBe(after.stepSections.length);

  // Loading until the button disappears covers the whole run; step sections
  // never duplicate across page boundaries.
  for (let round = 0; round < 10; round += 1) {
    const visible = await loadEarlier.isVisible().catch(() => false);
    if (!visible) break;
    await loadEarlier.click();
    const snapshot = await settled(page);
    expect(new Set(snapshot.stepSections).size).toBe(snapshot.stepSections.length);
  }
  await expect(loadEarlier).toHaveCount(0, { timeout: 15_000 });
});
