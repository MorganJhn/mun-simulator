import { expect, test } from '@playwright/test';
import { advance, completeRun, createRun, observerPosition, views } from './helpers.js';

test.describe('shell (directive §20.1)', () => {
  test('pins the activity rail at exactly 304 px at 1600 and keeps shell heights', async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await createRun(page);
    await expect(views(page).getByRole('button', { name: 'Committee' })).toHaveClass(/is-active/);
    const slot = page.locator('.activity-slot');
    await expect(slot).toBeVisible();
    expect(await slot.evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBe(304);
    const grid = await page.locator('.ws-main').evaluate((el) => getComputedStyle(el).gridTemplateColumns);
    expect(grid.split(' ')[0]).toBe('304px');
    const headerH = await page.locator('.app-header').evaluate((el) => Math.round(el.getBoundingClientRect().height));
    const stripH = await page.locator('.workspace-strip').evaluate((el) => Math.round(el.getBoundingClientRect().height));
    const dockH = await page.locator('.command-bar').evaluate((el) => Math.round(el.getBoundingClientRect().height));
    expect([headerH, stripH, dockH]).toEqual([52, 40, 48]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test('keeps no rail gutter at 1280 and 1100 until Activity opens as a 344 px overlay', async ({ page }) => {
    await createRun(page);
    for (const width of [1280, 1100]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(page.locator('.activity-slot')).toHaveCount(0);
      const grid = await page.locator('.ws-main').evaluate((el) => getComputedStyle(el).gridTemplateColumns);
      expect(grid.split(' ')).toHaveLength(1);
      await page.keyboard.press('a');
      const overlay = page.getByRole('dialog', { name: 'Activity' });
      await expect(overlay).toBeVisible();
      expect(await overlay.evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBe(344);
      // One title only.
      expect(await overlay.locator('h2').count()).toBe(1);
      await page.keyboard.press('Escape');
      await expect(overlay).toBeHidden();
    }
  });

  test('swaps the header status cluster for the compact Run control at 1100', async ({ page }) => {
    await createRun(page);
    await page.setViewportSize({ width: 1100, height: 900 });
    await expect(page.locator('.app-header__compact-run')).toBeVisible();
    await expect(page.locator('.app-header__wide-status')).toBeHidden();
    await page.locator('.run-control').click();
    const menu = page.locator('.run-control__menu');
    await expect(menu).toBeVisible();
    await expect(menu.getByText('Public View')).toBeVisible();
    await expect(menu.getByText('Omniscient Debug')).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('never wraps the app header at any supported width', async ({ page }) => {
    await createRun(page);
    for (const width of [1600, 1440, 1280, 1100, 960]) {
      await page.setViewportSize({ width, height: 900 });
      // Nothing may extend below the fixed 52 px header bar (the two-line
      // committee identity is an intentional inner layout, not a wrap).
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
});

test.describe('command dock (directive §20.5)', () => {
  test('shows Advance event and Run to pause, never Pause, while paused', async ({ page }) => {
    await createRun(page);
    const dock = page.getByLabel('Run controls');
    await expect(dock.getByRole('button', { name: 'Advance event' })).toBeVisible();
    await expect(dock.getByRole('button', { name: 'Run to pause' })).toBeVisible();
    await expect(dock.getByRole('button', { name: 'Pause', exact: true })).toHaveCount(0);
  });

  test('replaces execution buttons with explanatory text in historical mode', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'advance_one_step', run.id);
    await advance(page, 'advance_one_step', run.id);
    await page.reload();
    await expect(observerPosition(page)).toContainText('Step 2 of 2');
    await page.getByRole('button', { name: 'Back one committed step' }).click();
    await expect(observerPosition(page)).toContainText('Historical · Step 1 of 2');
    const dock = page.getByLabel('Run controls');
    await expect(dock.getByText('Execution unavailable while viewing history')).toBeVisible();
    await expect(dock.getByRole('button', { name: 'Advance event' })).toHaveCount(0);
    await expect(dock.getByRole('button', { name: 'Run to pause' })).toHaveCount(0);
    await expect(dock.getByRole('button', { name: 'Pause' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Return live' }).click();
    await expect(observerPosition(page)).toContainText('Step 2 of 2 · Live');
  });

  test('leaves the completed dock empty because the page header owns the actions', async ({ page }) => {
    const run = await createRun(page);
    await completeRun(page, run.id);
    await page.reload();
    await expect(observerPosition(page)).toContainText('· Live');
    await expect(observerPosition(page)).toHaveText(/^Step \d+ of \d+ · Live$/);
    const dock = page.getByLabel('Run controls');
    await expect(dock.locator('.cmd-zone--right')).not.toContainText(/Export|Summary/);
    await expect(dock.locator('.cmd-zone--right button')).toHaveCount(0);
    // Committee page header owns them exactly once.
    const header = page.locator('.committee__header');
    await expect(header.getByRole('button', { name: 'Open run summary' })).toBeVisible();
    await expect(header.getByRole('button', { name: 'View transcript' })).toBeVisible();
    await expect(header.getByRole('button', { name: 'Export trace' })).toBeVisible();
    expect(await header.getByText('Export trace').count()).toBe(1);
  });
});
