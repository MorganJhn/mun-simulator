/**
 * Narrow workspace navigation e2e (corrective revision §6, §11.3): below the
 * rail breakpoint the conference surface keeps the shared Workspace controls
 * trigger; opening the sheet never stacks another modal, and the trigger
 * disappears at and above the rail breakpoint (960 px / max-width: 959px).
 * The preparation desk has its own command bar and no controls sheet.
 */
import { expect, test } from '@playwright/test';
import { createRun, openConference } from './helpers.js';

test.describe('narrow workspace navigation (§6)', () => {
  test('workspace controls open on the conference surface; no stacked sheets', async ({ page }) => {
    const run = await createRun(page);

    // Preparation desk (new-run landing): its own command bar, no modal
    // sheets — nothing can stack here, and there is no controls trigger.
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Open workspace controls' })).toHaveCount(0);

    // Conference surface: below the rail breakpoint the shared trigger opens
    // the Workspace controls sheet with the play-by-play and the roster.
    await openConference(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 900, height: 700 });
    const trigger = page.getByRole('button', { name: 'Open workspace controls' });
    await expect(trigger).toBeVisible();
    await trigger.click();
    const controlsSheet = page.getByRole('dialog', { name: 'Workspace controls' });
    await expect(controlsSheet).toBeVisible();
    await expect(controlsSheet.locator('.pbp')).toBeVisible();
    await expect(controlsSheet.locator('.roster')).toBeVisible();
    // Closing the sheet leaves no other dialog behind — never stacked.
    await controlsSheet.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(trigger).toBeVisible();
    // The sheet can be reopened and dismissed with Escape as well.
    await trigger.click();
    await expect(controlsSheet).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(trigger).toBeVisible();
  });

  test('the left rail returns as the controls entry at the 960 px breakpoint', async ({ page }) => {
    const run = await createRun(page);
    await openConference(page, run.id);
    await page.reload();
    // Below the breakpoint the rail hides and a controls trigger is shown.
    await page.setViewportSize({ width: 900, height: 700 });
    await expect(page.locator('.workspace-col--left')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Open workspace controls' }).first()).toBeVisible();
    // At and above 960 px (the CSS max-width: 959px rail breakpoint) the
    // left rail is the entry point again.
    await page.setViewportSize({ width: 960, height: 800 });
    await expect(page.locator('.workspace-col--left')).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.locator('.workspace-col--left')).toBeVisible();
  });
});
