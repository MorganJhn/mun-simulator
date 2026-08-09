/**
 * §20.11 / §audit PERF-15 paged stream e2e: the proceedings screen is
 * composed from keyset-paged stream moments (STREAM_PAGE_SIZE = 200) with
 * opaque `before` cursors; the paged view keeps loading earlier pages until
 * the complete record is present, and repeated page loads never duplicate
 * the run's step sections (one `data-step` section per step — the observable
 * that catches overlapping-page duplicates).
 *
 * Post-redesign: the manual "Load earlier events" button is gone — the
 * conference surface auto-loads the earlier pages on mount (the request
 * stays keyset-bounded). A completed run (~64 steps) is the terminal
 * contract: every committed step renders exactly once and the whole record
 * is present without any pagination affordance.
 */
import { expect, test } from '@playwright/test';
import { completeRun, createRun, openConference } from './helpers.js';

test('paged stream: a completed run renders every committed step exactly once (§20.11/PERF-15)', async ({ page }) => {
  const run = await createRun(page);
  await completeRun(page, run.id);
  await openConference(page, run.id);
  await page.reload();
  await expect(page.locator('.stream-step').first()).toBeVisible({ timeout: 20000 });

  const runInfo = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number };

  // The auto-paged stream fills in the complete record: one step section per
  // committed step — the duplicate-catching observable. (The run's ~411
  // moments span several 200-moment pages; page boundaries must never
  // repeat a `data-step` section.)
  await expect(page.locator('.stream-step-section')).toHaveCount(runInfo.stepSeq, { timeout: 20000 });
  const stepSections = await page.locator('.stream-step-section').evaluateAll((sections) => sections.map((section) => section.getAttribute('data-step') ?? ''));
  expect(new Set(stepSections).size).toBe(stepSections.length);

  // The oldest page's content is present (auto-load reached the record's
  // start), and the header reports the full row set.
  await expect(page.locator('.stream-step-section[data-step="1"] .stream-slot').first()).toBeVisible({ timeout: 20000 });
  await expect(page.locator('.committee-stream__count')).toContainText(/^\d+ entries$/);

  // The manual load-earlier affordance is gone: pages fill in automatically
  // and the run fits no deferred history.
  await expect(page.getByRole('button', { name: 'Load earlier events' })).toHaveCount(0);
});
