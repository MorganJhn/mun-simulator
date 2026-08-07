/**
 * Narrow workspace navigation e2e (corrective revision §6, §11.3): below the
 * rail breakpoint every center surface keeps the shared Workspace controls
 * trigger in the workspace header; navigating between Proceedings /
 * Documents / Substreams never strands the user, and no modal sheets stack.
 */
import { expect, test } from '@playwright/test';
import { createRun } from './helpers.js';

test.describe('narrow workspace navigation (§6)', () => {
  test('shared header trigger opens Workspace controls on every surface; no stacked sheets', async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 700 });
    await createRun(page);

    const trigger = page.getByRole('button', { name: 'Open workspace controls' });
    await expect(trigger).toBeVisible();
    const surfaceTitle = (name: string) => page.getByRole('heading', { name, exact: true });

    // Proceedings → Documents through the sheet.
    await trigger.click();
    const controlsSheet = page.getByRole('dialog', { name: 'Workspace controls' });
    await expect(controlsSheet).toBeVisible();
    await controlsSheet.getByRole('tab', { name: 'Documents' }).click();
    await expect(surfaceTitle('Committee documents')).toBeVisible();
    // Selecting a destination closed the sheet — never a stacked drawer.
    await expect(controlsSheet).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    // The shared trigger remains available on the new surface.
    await expect(trigger).toBeVisible();

    // Documents → Proceedings.
    await trigger.click();
    await expect(controlsSheet).toBeVisible();
    await controlsSheet.getByRole('tab', { name: 'Proceedings' }).click();
    await expect(surfaceTitle('Committee proceedings')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(trigger).toBeVisible();

    // Proceedings → Substreams.
    await trigger.click();
    await expect(controlsSheet).toBeVisible();
    await controlsSheet.getByRole('tab', { name: 'Substreams' }).click();
    await expect(surfaceTitle('Deliberation substreams')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(trigger).toBeVisible();

    // The sheet can be reopened after being closed without a selection.
    await trigger.click();
    await expect(controlsSheet).toBeVisible();
    await controlsSheet.getByRole('button', { name: 'Close' }).click();
    await expect(controlsSheet).toHaveCount(0);
    await expect(trigger).toBeVisible();
  });

  test('narrow trigger is hidden above the rail breakpoint', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await createRun(page);
    await expect(page.locator('.ws-header__controls-trigger')).toBeHidden();
  });
});
