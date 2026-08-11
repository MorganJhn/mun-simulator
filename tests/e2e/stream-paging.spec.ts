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

test('crossing the retention cap shows the limit notice and never drops the near-live page (§post-remediation Revision B)', async ({ page }) => {
  // Scale the paging budget down for THIS spec only (page size 5, cap 3
  // older pages): the localStorage override is read at app module load, so
  // the production default (200 moments / 12 pages) is untouched everywhere
  // else. A mock run cannot produce the 2600+ moments a 13-page drain of
  // the default budget would need.
  await page.addInitScript(() => {
    localStorage.setItem('munStreamPageSize', '5');
    localStorage.setItem('munMaxRetainedOlderPages', '3');
  });
  const run = await createRun(page);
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
  await page.reload();
  await expect(page.locator('.stream-step').first()).toBeVisible({ timeout: 20000 });

  const beforeRequests: string[] = [];
  page.on('request', (request) => {
    if (BEFORE_STREAM.test(request.url())) beforeRequests.push(request.url());
  });

  // Settle the SSE replay: the connect replay emits step.committed /
  // run.status_changed signals that invalidate the stream-page family — with
  // no pages loaded yet that is harmless, but counting must start after the
  // invalidation storm settles.
  await page.waitForTimeout(2500);

  // Load exactly the cap (3 older pages): one page per click.
  const loadEarlier = page.getByRole('button', { name: 'Load earlier events', exact: true });
  await expect(loadEarlier).toBeVisible();
  for (let index = 0; index < 3; index += 1) {
    await loadEarlier.click();
    await expect(page.getByRole('button', { name: 'Loading earlier events…', exact: true })).toHaveCount(0, { timeout: 15000 });
  }
  // THREE DISTINCT older pages loaded — the count is by cursor because a
  // late signal invalidation may legitimately REFETCH an already-loaded
  // page in place (same cursor); the 4th distinct page must never load.
  await expect.poll(() => new Set(beforeRequests).size, { timeout: 15000 }).toBe(3);

  // The Load-earlier button is GONE — replaced by the explicit limit
  // notice. No interior page was evicted; the omitted range is named.
  await expect(loadEarlier).toHaveCount(0);
  await expect(page.getByRole('note', { name: 'Historical window limit reached' })).toBeVisible();
  await expect(page.locator('.committee-stream__limit-note')).toContainText(/Historical window limit reached/);

  // The near-live page (load-order index 0 — the page the OLD eviction
  // policy dropped) still renders: scroll to the bottom and the newest
  // loaded content must be present.
  await page.locator('.committee-stream__scroll').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(page.locator('.stream-slot').first()).toBeVisible({ timeout: 15000 });
  // The cap is stable: no further DISTINCT page loads fire on their own.
  await page.waitForTimeout(1500);
  expect(new Set(beforeRequests).size).toBe(3);
});

test('a loaded older page stays stable while live updates flow (§post-remediation Revision B)', async ({ page }) => {
  // Scaled paging budget (page size 5): with the default 200-moment pages
  // the mock run's whole record fits in the live page and no older page
  // exists to load.
  await page.addInitScript(() => {
    localStorage.setItem('munStreamPageSize', '5');
    localStorage.setItem('munMaxRetainedOlderPages', '3');
  });
  const run = await createRun(page);
  let stepSeq = 0;
  for (let attempt = 0; attempt < 70; attempt += 1) {
    const info = (await apiGet<{ status: string; stepSeq: number }>(page, `/api/v1/runs/${run.id}`));
    stepSeq = info.stepSeq;
    if (info.status === 'completed' || info.status === 'failed') break;
    if (stepSeq >= 30) break;
    await advance(page, 'run_to_pause', run.id);
    await page.waitForTimeout(500);
  }
  expect(stepSeq).toBeGreaterThanOrEqual(30);

  await openConference(page, run.id);
  await page.reload();
  await expect(page.locator('.stream-step').first()).toBeVisible({ timeout: 20000 });

  const beforeRequests: string[] = [];
  page.on('request', (request) => {
    if (BEFORE_STREAM.test(request.url())) beforeRequests.push(request.url());
  });

  // Load ONE older page and capture its oldest rendered step header.
  const loadEarlier = page.getByRole('button', { name: 'Load earlier events', exact: true });
  await expect(loadEarlier).toBeVisible();
  await loadEarlier.click();
  // ONE DISTINCT page loads. A late SSE-replay signal may legitimately
  // refetch the same page in place (same cursor), so count DISTINCT
  // cursors — the loaded page SET must stay exactly one.
  await expect.poll(() => new Set(beforeRequests).size, { timeout: 15000 }).toBe(1);
  await expect(page.getByRole('button', { name: 'Loading earlier events…', exact: true })).toHaveCount(0, { timeout: 15000 });
  const oldestSection = page.locator('.stream-step-section').first();
  const capturedLabel = await oldestSection.locator('.stream-step__label').first().textContent();

  // Live updates flow: advance the run several steps. The paging window
  // must NOT reset — no new before= requests, and the previously loaded
  // older section still renders with its content (SSE patches in place).
  for (let index = 0; index < 3; index += 1) {
    await advance(page, 'run_to_pause', run.id);
    await page.waitForTimeout(700);
  }
  await page.waitForTimeout(1500);
  // The paging WINDOW is stable: advancing emits step.committed signals
  // that may refetch the loaded page in place (same cursor), but the set of
  // loaded pages never grows or resets.
  expect(new Set(beforeRequests).size).toBe(1);
  await expect(oldestSection).toBeVisible();
  await expect(oldestSection.locator('.stream-step__label').first()).toHaveText(capturedLabel ?? '');
});

test('rewind beyond the retention cap resolves directly and returns live (§post-remediation Revision D)', async ({ page }) => {
  // Scaled paging budget (page size 5, cap 3 older pages): with 38+
  // committed steps the loaded window covers only the newest pages — the
  // rewind target is older than every retained page.
  await page.addInitScript(() => {
    localStorage.setItem('munStreamPageSize', '5');
    localStorage.setItem('munMaxRetainedOlderPages', '3');
  });
  const run = await createRun(page, 'rewind-beyond-cap');
  let stepSeq = 0;
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const info = (await apiGet<{ status: string; stepSeq: number }>(page, `/api/v1/runs/${run.id}`));
    stepSeq = info.stepSeq;
    if (info.status === 'completed') break;
    await advance(page, 'run_to_pause', run.id);
    await page.waitForTimeout(400);
  }
  expect(stepSeq).toBeGreaterThanOrEqual(38);

  await openConference(page, run.id);
  await page.reload();
  await expect(page.locator('.stream-step').first()).toBeVisible({ timeout: 20000 });

  const beforeRequests: string[] = [];
  const anchorRequests: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (BEFORE_STREAM.test(url)) beforeRequests.push(url);
    if (/\/api\/v2\/runs\/[^/]+\/stream-anchor/.test(url)) anchorRequests.push(url);
  });

  // Load earlier until the cap notice appears: 3 distinct live-window pages.
  for (let index = 0; index < 3; index += 1) {
    await page.getByRole('button', { name: 'Load earlier events', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Loading earlier events…', exact: true })).toHaveCount(0, { timeout: 15000 });
  }
  await expect(page.getByRole('note', { name: 'Historical window limit reached' })).toBeVisible();
  expect(new Set(beforeRequests).size).toBe(3);

  // Rewind to a committed step OLDER than every retained page (step 2).
  await page.getByRole('button', { name: 'Rewind to step' }).click();
  await page.getByRole('option', { name: 'Step 2', exact: true }).click();

  // The target resolves through a DIRECT historical lookup — never by
  // walking the capped live-window loader.
  await expect(page.locator('.stream-step-section[data-step="2"]')).toBeVisible({ timeout: 20000 });
  expect(anchorRequests.length).toBeGreaterThanOrEqual(1);
  // Bounded: the historical window adds at most its own cap of pages
  // (3 live-window + 5 historical), no sequential walk to the target.
  expect(new Set(beforeRequests).size).toBeLessThanOrEqual(3 + 5);

  // Return live restores the latest state.
  await page.getByRole('button', { name: 'Return live' }).click();
  await expect(page.locator(`.stream-step-section[data-step="${stepSeq}"]`).first()).toBeVisible({ timeout: 20000 });
});
