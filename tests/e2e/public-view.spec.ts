import { expect, test, type Page } from '@playwright/test';
import { advance, commitUntilPublicEvents, createRun } from './helpers.js';

test.describe('Public View gating (corrective §16, §47-49)', () => {
  const PRIVATE_PATTERNS = /\/runs\/[^/]+\/(context|invocations|provider-calls|tool-calls|traces)(\?|$)/;

  test('hides private rows, shows the toast, and opens the public-event detail', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-ambient').first()).toBeVisible({ timeout: 20000 });
    await page.getByRole('button', { name: 'Public View' }).click();
    await expect(page.getByText('Public View is active. Private execution traces are hidden.')).toBeVisible();
    await expect(page.locator('.stream-ambient')).toHaveCount(0);
    await expect(page.locator('.stream-slot--tool')).toHaveCount(0);
    // The right column collapses unless a public event is selected.
    await expect(page.locator('.workspace-col--right')).toHaveCount(0);
    // Public floor events remain and open the public-event detail.
    await expect(page.locator('.stream-motion, .stream-speech, .stream-public').first()).toBeVisible();
    await page.locator('.stream-motion').first().click();
    await expect(page.locator('.inspector__eyebrow')).toHaveText('SELECTED PUBLIC EVENT');
    await expect(page.locator('.workspace-col--right')).toHaveCount(1);
  });

  test('stops requesting private endpoints after switching to Public View', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    // Let the initial omniscient wave settle before counting.
    await page.waitForTimeout(1500);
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
    const transcriptResp = page.waitForResponse((response) => /\/runs\/[^/]+\/transcript$/.test(response.url()));
    await advance(page, 'advance_one_step', run.id);
    await transcriptResp;
    expect(publicRequests.length).toBeGreaterThan(0);
    expect(privateRequests).toEqual([]);
  });

  test('keeps the roster and public stream visible in Public View', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.getByRole('button', { name: 'Public View' }).click();
    await expect(page.locator('.delegate-row').first()).toBeVisible({ timeout: 20000 });
    await expect(page.locator('.stream-motion').first()).toBeVisible();
  });
});
