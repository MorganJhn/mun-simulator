import { expect, test } from '@playwright/test';
import { advance, completeRun, createRun, openMore, pbpButtons } from './helpers.js';

test.describe('shell (spec §4, §24)', () => {
  test('pins the three-column grid at 1600 and keeps shell heights', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await createRun(page);
    await expect(page.locator('.nav-link', { hasText: 'Workspace' })).toHaveClass(/is-active/);
    const grid = await page.locator('.workspace-grid').evaluate((el) => getComputedStyle(el).gridTemplateColumns);
    expect(grid.split(' ')[0]).toBe('408px');
    expect(grid.split(' ')[2]).toBe('396px');
    const center = await page.locator('.workspace-col--center').evaluate((el) => Math.round(el.getBoundingClientRect().width));
    expect(center).toBeGreaterThanOrEqual(700);
    const headerH = await page.locator('.app-header').evaluate((el) => Math.round(el.getBoundingClientRect().height));
    expect(headerH).toBe(76);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test('keeps 340/360 columns at 1440 and 300 + overlay inspector at 1100', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await page.setViewportSize({ width: 1440, height: 900 });
    let grid = await page.locator('.workspace-grid').evaluate((el) => getComputedStyle(el).gridTemplateColumns);
    expect(grid.split(' ')[0]).toBe('340px');
    expect(grid.split(' ')[2]).toBe('360px');
    await page.setViewportSize({ width: 1100, height: 900 });
    grid = await page.locator('.workspace-grid').evaluate((el) => getComputedStyle(el).gridTemplateColumns);
    expect(grid.split(' ')[0]).toBe('300px');
    expect(await page.locator('.workspace-col--right').count()).toBe(0);
    const headerH = await page.locator('.app-header').evaluate((el) => Math.round(el.getBoundingClientRect().height));
    expect(headerH).toBe(68);
    // Activity selection renders as a 420 px overlay sheet below 1180.
    await page.locator('.stream-ambient').first().click();
    const sheet = page.locator('.side-sheet');
    await expect(sheet).toBeVisible();
    expect(await sheet.evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBe(420);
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
    const exports = (await (await page.request.get(`/api/v1/runs/${run.id}/exports`)).json()) as unknown[];
    expect(exports.length).toBeGreaterThan(0);
  });
});

test.describe('play-by-play (spec §12, §13)', () => {
  test('shows the paused-state matrix with honest disabled states', async ({ page }) => {
    await createRun(page);
    const buttons = pbpButtons(page);
    await expect(buttons).toHaveCount(4);
    await expect(buttons.nth(0)).toHaveText('Pause after step');
    await expect(buttons.nth(1)).toHaveText('Run next step');
    await expect(buttons.nth(2)).toHaveText('Stop now');
    await expect(buttons.nth(3)).toHaveText('Auto-run');
    // Paused: Pause/Next enabled (run_to_pause is the queue mechanism, §A4),
    // Stop disabled (the mock never exposes a running step, §A3), Auto
    // disabled (no runtime support, §A2).
    await expect(buttons.nth(0)).toBeEnabled();
    await expect(buttons.nth(1)).toBeEnabled();
    await expect(buttons.nth(2)).toBeDisabled();
    await expect(buttons.nth(3)).toBeDisabled();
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

  test('Pause after step queues and stops at a pause boundary', async ({ page }) => {
    const run = await createRun(page);
    await page.getByRole('button', { name: 'Pause after step' }).click();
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
});
