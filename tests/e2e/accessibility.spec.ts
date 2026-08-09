import { expect, test } from '@playwright/test';
import { createRun, openConference, openPalette } from './helpers.js';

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
    // The rail keeps the active surface highlighted after the palette closes.
    await expect(page.locator('.app-rail__link[aria-current="page"]')).toHaveText('Preparation');
  });

  test('navigates the workspace with keyboard shortcuts', async ({ page }) => {
    const run = await createRun(page);
    // The shortcuts drive the proceedings run, so they live on the
    // conference surface (the preparation desk has its own command bar).
    await openConference(page, run.id);
    await page.reload();
    await expect(page.locator('.pbp')).toBeVisible();
    // Space runs the next step on the conference surface.
    const before = await page.locator('.pbp__value').first().textContent();
    await page.keyboard.press('Space');
    await expect.poll(() => page.locator('.pbp__value').first().textContent(), { timeout: 20000 }).not.toBe(before);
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
    await openConference(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    // Step headers are interactive rows: role=button, tabIndex 0, and
    // Enter/Space opens the step (moves the proceedings cursor).
    const stepHeader = page.locator('.stream-step[role="button"][tabindex="0"]').first();
    await expect(stepHeader).toBeVisible({ timeout: 20000 });
    await stepHeader.focus();
    await page.keyboard.press('Enter');
    // Enter on a prior step selects it: the historical banner appears and
    // the step inspector opens in the activity column.
    await expect(page.locator('.stream-historical')).toContainText(/Viewing step \d+/);
    await expect(page.locator('.inspector__eyebrow')).toHaveText('COMMITTED STEP', { timeout: 10000 });
    // Activity rows are keyboard-selectable too: Enter opens the activity
    // inspector in resources mode.
    await page.locator('.stream-historical').getByRole('button', { name: 'Return live' }).click();
    const bundle = page.locator('.stream-slot--bundle').first();
    await bundle.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.inspector__eyebrow')).toHaveText('Selected activity', { timeout: 10000 });
    await expect(page.locator('.stream-slot--bundle.is-selected')).toHaveCount(1);
  });
});
