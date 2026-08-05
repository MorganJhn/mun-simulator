import { expect, test } from '@playwright/test';
import { createRun, views } from './helpers.js';

test.describe('accessibility (directive §20.7)', () => {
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
    // The sheet pulled focus in on open.
    await expect(page.evaluate(() => Boolean((document.activeElement as HTMLElement)?.closest('.side-sheet')))).resolves.toBe(true);
    // Wrap from the last focusable forward lands on the first focusable, inside the sheet.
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
    await page.keyboard.down('Control');
    await page.keyboard.press('k');
    await page.keyboard.up('Control');
    await expect(palette).toBeVisible();
    await expect(palette.getByText('Esc')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(palette).toBeHidden();
    // Active workspace tab is marked aria-current.
    await expect(views(page).getByRole('button', { name: 'Committee' })).toHaveAttribute('aria-current', 'page');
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
});
