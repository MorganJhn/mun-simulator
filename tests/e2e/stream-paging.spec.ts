/**
 * §35/§43.2/§43.3 paged stream e2e — bounded web runtime contract:
 *
 * 1. NO automatic full-history walk. The proceedings initially render ONLY
 *    the live page (≤200 moments); older history loads exclusively via the
 *    explicit "Load earlier events" button — one keyset page per click, and
 *    the button disappears once the record is drained.
 * 2. The run-wide v1 record layer (traces / invocations / tool-calls) never
 *    loads for the default proceedings surface — not on mount, not while
 *    steps advance (SSE invalidations fire, but the queries are disabled).
 *
 * The backend stream contract (§20.11/§audit PERF-15) is unchanged: pages
 * stay ≤200 moments with opaque `before` cursors.
 */
import { expect, test } from '@playwright/test';
import { advance, apiGet, createRun, openConference } from './helpers.js';

const BEFORE_STREAM = /\/api\/v2\/runs\/[^/]+\/stream\?before=/;
const RUN_WIDE_RECORD = /\/api\/v1\/runs\/[^/]+\/(traces|invocations|tool-calls)/;

test('no automatic history walk: older pages load only on explicit demand (§35/§43.2)', async ({ page }) => {
  const run = await createRun(page);

  // Drive the run until the live page (≤200 moments) no longer covers the
  // whole record — only then does `hasEarlier` become true.
  let stepSeq = 0;
  for (let attempt = 0; attempt < 70; attempt += 1) {
    const info = (await apiGet<{ status: string; stepSeq: number }>(page, `/api/v1/runs/${run.id}`));
    stepSeq = info.stepSeq;
    if (info.status === 'completed' || info.status === 'failed') break;
    if (stepSeq >= 38) break;
    await advance(page, 'run_to_pause', run.id);
    await page.waitForTimeout(500);
  }
  expect(stepSeq).toBeGreaterThanOrEqual(38);

  await openConference(page, run.id);

  const beforeRequests: string[] = [];
  const runWideRequests: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (BEFORE_STREAM.test(url)) beforeRequests.push(url);
    if (RUN_WIDE_RECORD.test(url)) runWideRequests.push(url);
  });

  // Mount the proceedings surface fresh (reload clears any paging state).
  await page.reload();
  await expect(page.locator('.stream-step').first()).toBeVisible({ timeout: 20000 });
  await expect(page.locator('.committee-stream__count')).toContainText(/entries/);
  // Settle window: any (wrong) auto-walk would fire a before= request here.
  await page.waitForTimeout(800);

  // (a) The stream NEVER walks older pages on its own.
  expect(beforeRequests).toHaveLength(0);

  // (b) The explicit Load-earlier affordance is visible.
  const loadEarlier = page.getByRole('button', { name: 'Load earlier events', exact: true });
  await expect(loadEarlier).toBeVisible();

  // (c) One click loads exactly ONE older page and the older content appears
  // (the entries counter grows by one page).
  const countBefore = await page.locator('.committee-stream__count').textContent();
  await loadEarlier.click();
  await expect.poll(() => beforeRequests.length, { timeout: 15000 }).toBe(1);
  await expect(page.getByRole('button', { name: 'Loading earlier events…', exact: true })).toHaveCount(0, { timeout: 15000 });
  await expect.poll(async () => (await page.locator('.committee-stream__count').textContent()) ?? '').not.toBe(countBefore);

  // (d) Drain the record: clicking repeatedly loads the remaining pages and
  // the button disappears once the stream has no earlier history.
  // Turn follow-latest off first so the follow auto-scroll does not fight
  // the drain clicks.
  await page.locator('.committee-stream__follow').click();
  for (let index = 0; index < 8; index += 1) {
    const button = page.getByRole('button', { name: 'Load earlier events', exact: true });
    if ((await button.count()) === 0) break;
    await button.click();
    await expect(page.getByRole('button', { name: 'Loading earlier events…', exact: true })).toHaveCount(0, { timeout: 15000 });
  }
  await expect(page.getByRole('button', { name: 'Load earlier events', exact: true })).toHaveCount(0, { timeout: 15000 });
  expect(beforeRequests.length).toBeGreaterThanOrEqual(1);

  // The oldest page's content is present: scroll to the top and assert the
  // first committed step's rows render.
  await page.locator('.committee-stream__scroll').evaluate((el) => { el.scrollTop = 0; });
  await expect(page.locator('.stream-step-section[data-step="1"] .stream-slot').first()).toBeVisible({ timeout: 15000 });

  // §43.3: the run-wide record layer never loaded for the proceedings.
  expect(runWideRequests).toHaveLength(0);
});

test('default proceedings never load the run-wide record layer (§43.3)', async ({ page }) => {
  const run = await createRun(page);
  await openConference(page, run.id);
  await page.reload();
  await expect(page.locator('.stream-step').first()).toBeVisible({ timeout: 20000 });

  const runWideRequests: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (RUN_WIDE_RECORD.test(url)) runWideRequests.push(url);
  });

  // Advance several steps while the proceedings are mounted: SSE signals
  // invalidate the record-layer keys, but the disabled queries must never
  // issue a request.
  for (let index = 0; index < 4; index += 1) {
    await advance(page, 'run_to_pause', run.id);
    await page.waitForTimeout(700);
  }
  await expect(page.locator('.stream-step').first()).toBeVisible();

  expect(runWideRequests).toHaveLength(0);
});
