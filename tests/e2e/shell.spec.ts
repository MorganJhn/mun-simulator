import { expect, test } from '@playwright/test';
import { advance, completeRun, createRun, openMore, pbpButtons } from './helpers.js';

// e2e.ts sets this token for the API server; export listings are
// operator_audit and therefore invisible to unauthenticated callers.
const OPERATOR_HEADERS = { Authorization: 'Bearer e2e-operator-token', 'X-MUN-View': 'omniscient' };

/** Poll the export listing until the async export command lands on disk. */
async function waitForExports(page: import('@playwright/test').Page, runId: string): Promise<unknown[]> {
  for (let guard = 0; guard < 40; guard += 1) {
    const rows = (await (await page.request.get(`/api/v1/runs/${runId}/exports`, { headers: OPERATOR_HEADERS })).json()) as unknown[];
    if (rows.length > 0) return rows;
    await page.waitForTimeout(250);
  }
  return [];
}

test.describe('shell (corrective §4, §12-15)', () => {
  test('pins the three-column grid at 1600 and keeps shell heights', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await createRun(page);
    await expect(page.locator('.nav-link', { hasText: 'Workspace' })).toHaveClass(/is-active/);
    const grid = await page.locator('.workspace-grid').evaluate((el) => getComputedStyle(el).gridTemplateColumns);
    expect(grid.split(' ')[0]).toBe('336px');
    expect(grid.split(' ')[2]).toBe('432px');
    const center = await page.locator('.workspace-col--center').evaluate((el) => Math.round(el.getBoundingClientRect().width));
    expect(center).toBeGreaterThanOrEqual(680);
    const headerH = await page.locator('.app-header').evaluate((el) => Math.round(el.getBoundingClientRect().height));
    expect(headerH).toBe(76);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test('keeps 300/400 columns at 1440 and 300 + 440 px overlay inspector at 1100', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await page.setViewportSize({ width: 1440, height: 900 });
    let grid = await page.locator('.workspace-grid').evaluate((el) => getComputedStyle(el).gridTemplateColumns);
    expect(grid.split(' ')[0]).toBe('300px');
    expect(grid.split(' ')[2]).toBe('400px');
    await page.setViewportSize({ width: 1100, height: 900 });
    grid = await page.locator('.workspace-grid').evaluate((el) => getComputedStyle(el).gridTemplateColumns);
    expect(grid.split(' ')[0]).toBe('300px');
    expect(await page.locator('.workspace-col--right').count()).toBe(0);
    const headerH = await page.locator('.app-header').evaluate((el) => Math.round(el.getBoundingClientRect().height));
    expect(headerH).toBe(68);
    // Activity selection renders as a 440 px overlay sheet below 1322, and the
    // left rail collapses below 1180 while the inspector is open (§14).
    await page.locator('.stream-bundle').first().click();
    const sheet = page.locator('.side-sheet');
    await expect(sheet).toBeVisible();
    expect(await sheet.evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBe(440);
    await expect(page.locator('.workspace-col--left')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(page.locator('.workspace-col--left')).toBeVisible();
  });

  test('never wraps the app header at any supported width', async ({ page }) => {
    await createRun(page);
    for (const width of [1920, 1600, 1440, 1280, 1100, 960]) {
      await page.setViewportSize({ width, height: 900 });
      const ok = await page.locator('.app-header').evaluate((el) => {
        const bar = el.getBoundingClientRect();
        const identity = el.querySelector('.app-header__identity');
        const utilities = el.querySelector('.app-header__utilities');
        const inside = (node: Element | null) => !node || node.getBoundingClientRect().bottom <= bar.bottom + 0.5;
        return inside(identity) && inside(utilities);
      });
      expect(ok, `header content overflowed at ${width}`).toBe(true);
    }
  });

  test('reaches Diagnostics and Settings through the More menu', async ({ page }) => {
    const run = await createRun(page);
    await openMore(page, 'Diagnostics');
    await expect(page).toHaveURL(/#diagnostics$/);
    await expect(page.getByLabel('Diagnostics sections').getByRole('button', { name: 'State', exact: true })).toBeVisible();
    await page.goto('/#workspace');
    await openMore(page, 'Settings');
    await expect(page).toHaveURL(/#settings$/);
    await expect(page.getByRole('button', { name: 'Provider', exact: true })).toBeVisible();
    await page.goto('/#workspace');
    await openMore(page, 'Export run');
    // The UI issues the export command asynchronously; wait for the artifact
    // listing instead of racing the command.
    const exports = await waitForExports(page, run.id);
    expect(exports.length).toBeGreaterThan(0);
  });
});

test.describe('play-by-play (corrective §22-25)', () => {
  test('shows the paused-state matrix with honest disabled states', async ({ page }) => {
    await createRun(page);
    const buttons = pbpButtons(page);
    await expect(buttons).toHaveCount(4);
    await expect(buttons.nth(0)).toHaveText('Pause after current step');
    await expect(buttons.nth(1)).toHaveText('Run next step');
    await expect(buttons.nth(2)).toHaveText('Stop now');
    await expect(buttons.nth(3)).toHaveText('Auto-run');
    // Paused/idle: Run next + Auto enabled; Pause/Stop disabled (nothing is
    // in flight, addendum §3 matrix).
    await expect(buttons.nth(0)).toBeDisabled();
    await expect(buttons.nth(1)).toBeEnabled();
    await expect(buttons.nth(2)).toBeDisabled();
    await expect(buttons.nth(3)).toBeEnabled();
    await expect(page.locator('.header-status')).toHaveText('PAUSED');
  });

  test('Run next step advances exactly one step and stays paused', async ({ page }) => {
    const run = await createRun(page);
    await expect(page.locator('.pbp__value').first()).toHaveText('No step committed yet');
    await page.getByRole('button', { name: 'Run next step' }).click();
    await expect(page.locator('.pbp__value').first()).not.toHaveText('No step committed yet', { timeout: 20000 });
    await expect(page.locator('.header-status')).toHaveText('PAUSED');
    const step = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number };
    expect(step.stepSeq).toBe(1);
  });

  test('run_to_pause queues and stops at a pause boundary', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await expect(page.locator('.pbp__value').first()).not.toHaveText('No step committed yet', { timeout: 20000 });
    await expect(page.locator('.header-status')).toHaveText('PAUSED');
    const step = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number };
    expect(step.stepSeq).toBeGreaterThan(0);
  });

  test('a completed run disables every button and shows No further step', async ({ page }) => {
    const run = await createRun(page);
    await completeRun(page, run.id);
    await page.reload();
    const buttons = pbpButtons(page);
    for (let i = 0; i < 4; i += 1) await expect(buttons.nth(i)).toBeDisabled();
    await expect(page.locator('.pbp__value').nth(1)).toHaveText('No further step');
    await expect(page.locator('.header-status')).toHaveText('COMPLETED');
  });

  test('a completed run shows a compact terminal summary with Rewind and Export', async ({ page }) => {
    const run = await createRun(page);
    await completeRun(page, run.id);
    await page.reload();
    await expect(page.locator('.pbp__terminal-summary')).toContainText(/Run completed · \d+ steps · \d+:\d+/);
    const rewind = page.getByRole('button', { name: 'Rewind to step' });
    await expect(rewind).toBeVisible();
    await rewind.click();
    await expect(page.getByRole('listbox', { name: 'Rewind to step' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'Step 1', exact: true })).toBeVisible();
    await page.getByRole('option', { name: 'Step 1', exact: true }).click();
    await expect(page.locator('.stream-step-section[data-step="1"] .is-flash')).toHaveCount(1);
    // Export record issues the export command; an artifact lands on disk.
    await page.getByRole('button', { name: 'Export record' }).click();
    const exports = await waitForExports(page, run.id);
    expect(exports.length).toBeGreaterThan(0);
  });
});
