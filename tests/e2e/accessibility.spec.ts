import { expect, test } from '@playwright/test';
import { advance, createRun, openPalette } from './helpers.js';

test.describe('accessibility (spec §23)', () => {
  test('gives every icon-only control an accessible name', async ({ page }) => {
    await createRun(page);
    await page.goto('/#runs');
    const unnamed = await page.evaluate(() => {
      const offenders: string[] = [];
      for (const button of Array.from(document.querySelectorAll('button'))) {
        const hasText = (button.textContent ?? '').trim() !== '';
        const label = button.getAttribute('aria-label') ?? button.getAttribute('title');
        if (!hasText && !label) offenders.push(String(button.className));
      }
      return offenders;
    });
    expect(unnamed).toEqual([]);
  });

  test('traps focus in side sheets and restores it to the trigger on Escape', async ({ page }) => {
    await page.goto('/#runs');
    const trigger = page.getByRole('button', { name: 'Create run' }).first();
    await trigger.click();
    const sheet = page.getByRole('dialog', { name: 'Create run' });
    await expect(sheet).toBeVisible();
    await expect(page.evaluate(() => Boolean((document.activeElement as HTMLElement)?.closest('.side-sheet')))).resolves.toBe(true);
    const focusables = await page.locator('.side-sheet button, .side-sheet input, .side-sheet select').evaluateAll((els) => els.map((el) => el.id || el.className));
    expect(focusables.length).toBeGreaterThan(2);
    const lastFocusable = page.locator('.side-sheet button, .side-sheet input, .side-sheet select').last();
    await lastFocusable.focus();
    await page.keyboard.press('Tab');
    const afterTab = await page.evaluate(() => (document.activeElement as HTMLElement)?.closest('.side-sheet') !== null);
    expect(afterTab).toBe(true);
    const firstFocusable = page.locator('.side-sheet button, .side-sheet input, .side-sheet select').first();
    await firstFocusable.focus();
    await page.keyboard.down('Shift');
    await page.keyboard.press('Tab');
    await page.keyboard.up('Shift');
    const afterShiftTab = await page.evaluate(() => (document.activeElement as HTMLElement)?.closest('.side-sheet') !== null);
    expect(afterShiftTab).toBe(true);
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('closes the command palette with Escape and keeps tab semantics correct', async ({ page }) => {
    await createRun(page);
    const palette = page.getByRole('dialog', { name: 'Command palette' });
    await openPalette(page);
    await expect(palette).toBeVisible();
    await expect(palette.getByText('Esc')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(palette).toBeHidden();
    await expect(page.locator('.nav-link', { hasText: 'Workspace' })).toHaveClass(/is-active/);
  });

  test('navigates the workspace with keyboard shortcuts', async ({ page }) => {
    const run = await createRun(page);
    // Space runs the next step on the workspace page.
    await page.keyboard.press('Space');
    await expect(page.locator('.pbp__value').first()).not.toHaveText('No step committed yet', { timeout: 20000 });
    // Shift+Enter queues a pause after the current step.
    await page.keyboard.press('Shift+Enter');
    await expect(page.locator('.header-status')).toHaveText('PAUSED', { timeout: 20000 });
    // Ctrl/Cmd+K opens the palette; click the registry command to navigate.
    await openPalette(page);
    await page.getByRole('dialog', { name: 'Command palette' }).getByText('Open run registry', { exact: true }).click();
    await expect(page).toHaveURL(/#runs$/);
  });

  test('keeps table rows keyboard accessible', async ({ page }) => {
    await createRun(page);
    await page.goto('/#runs');
    const row = page.locator('.runs-page .data-table__row').first();
    await expect(row).toBeVisible();
    await row.focus();
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('dialog', { name: 'Run details' });
    await expect(sheet).toBeVisible();
  });

  test('stream rows are keyboard focusable and Enter selects', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-slot[tabindex="0"]').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-slot[tabindex="0"]').first().focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.inspector__eyebrow')).toHaveText('SELECTED ACTIVITY TRACE', { timeout: 10000 });
  });
});
