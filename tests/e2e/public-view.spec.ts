import { expect, test, type Page } from '@playwright/test';
import { advance, commitUntilPublicEvents, createRun, observerPosition, views } from './helpers.js';

test.describe('Public View gating (directive §20.4)', () => {
  const PRIVATE_PATTERNS = /\/runs\/[^/]+\/(context|invocations|provider-calls|tool-calls|traces)(\?|$)/;
  const PRIVATE_LABELS = /(call count|calls|context tokens|utilization)/i;

  test('removes private tabs and metrics in Public View', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await views(page).getByRole('button', { name: 'Delegates' }).click();
    await expect(page.locator('.delegate-row').first()).toBeVisible({ timeout: 20000 });
    // Omniscient: all four tabs.
    const tabs = page.locator('.local-tabs');
    await expect(tabs.getByRole('button', { name: 'Overview' })).toBeVisible();
    for (const name of ['Memory', 'Context', 'Calls']) {
      await expect(tabs.getByRole('button', { name: new RegExp(`^${name}`) })).toBeVisible();
    }
    // Public View: Overview only, one inline notice, no private metrics.
    await page.getByRole('button', { name: 'Public View' }).click();
    await expect(tabs.getByRole('button', { name: 'Overview' })).toBeVisible();
    await expect(tabs.getByRole('button', { name: /Memory|Context|Calls/ })).toHaveCount(0);
    await expect(page.getByText('Private memory, context telemetry, and provider calls are not loaded in this mode.')).toBeVisible();
    const metricText = await page.locator('.metric-strip').textContent();
    expect(metricText).toContain('Speeches');
    expect(metricText).not.toMatch(PRIVATE_LABELS);
    // Roster secondary line shows speeches only.
    const rosterText = await page.locator('.delegate-row').first().textContent();
    expect(rosterText).toContain('speech');
    expect(rosterText!.toLowerCase()).not.toContain('call');
  });

  test('stops requesting private endpoints after switching to Public View', async ({ page }) => {
    const run = await createRun(page);
    // The initial omniscient load fetches private data before the listener
    // below; wait for that wave to settle, then count only post-switch traffic.
    await expect(observerPosition(page)).toContainText('Step 0 of 0');
    await page.waitForTimeout(1000);
    const privateRequests: string[] = [];
    const publicRequests: string[] = [];
    let counting = false;
    page.on('request', (request) => {
      if (!counting) return;
      const url = request.url();
      if (PRIVATE_PATTERNS.test(url)) privateRequests.push(url);
      if (/\/runs\/[^/]+\/(transcript|delegates)(\?|$)/.test(url)) publicRequests.push(url);
    });
    await page.getByRole('button', { name: 'Public View' }).click();
    counting = true;
    // A command invalidates every query; with omniscient off, the private
    // queries are disabled and must not re-fetch.
    await advance(page, 'advance_one_step', run.id);
    await views(page).getByRole('button', { name: 'Delegates' }).click();
    await expect(page.locator('.delegate-row').first()).toBeVisible({ timeout: 20000 });
    await expect(page.getByText('Private memory, context telemetry, and provider calls are not loaded in this mode.')).toBeVisible();
    expect(publicRequests.length).toBeGreaterThan(0);
    expect(privateRequests).toEqual([]);
  });

  test('keeps the public roster and transcript visible in Public View', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.getByRole('button', { name: 'Public View' }).click();
    await views(page).getByRole('button', { name: 'Delegates' }).click();
    await expect(page.locator('.delegate-row').first()).toBeVisible({ timeout: 20000 });
    await views(page).getByRole('button', { name: 'Transcript' }).click();
    await expect(page.getByRole('heading', { name: 'Transcript' })).toBeVisible();
    await expect(page.locator('.transcript-row').first()).toBeVisible();
  });
});
