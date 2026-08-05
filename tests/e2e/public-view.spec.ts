import { expect, test, type Page } from '@playwright/test';
import { advance, commitUntilPublicEvents, createRun } from './helpers.js';

test.describe('Public View gating (spec §22)', () => {
  const PRIVATE_PATTERNS = /\/runs\/[^/]+\/(context|invocations|provider-calls|tool-calls|traces)(\?|$)/;

  test('hides ambient and tool rows and shows the private-trace explanation', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.reload();
    await expect(page.locator('.stream-ambient').first()).toBeVisible({ timeout: 20000 });
    await page.getByRole('button', { name: 'Public View' }).click();
    await expect(page.locator('.stream-ambient')).toHaveCount(0);
    await expect(page.locator('.stream-tool')).toHaveCount(0);
    // Public floor events remain.
    await expect(page.locator('.stream-motion, .stream-speech, .stream-chair').first()).toBeVisible();
    // Selecting a public activity explains that the trace is private.
    await page.locator('.stream-speech, .stream-motion').first().click();
    await expect(page.getByText('Private execution traces are unavailable in Public View.')).toBeVisible();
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
