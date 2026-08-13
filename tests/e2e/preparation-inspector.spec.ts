import { expect, test } from '@playwright/test';
import { createRun } from './helpers.js';

test.describe('preparation delegate inspector', () => {
  test('opens the inspector when a delegate is selected from the roster', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await createRun(page, 'preparation-roster-inspector');

    const roster = page.locator('.prep-roster');
    await expect(roster).toBeVisible();
    const china = roster.locator('.prep-delegate-row', { hasText: 'China' });
    await expect(china).toHaveCount(1);
    await china.click();

    const inspector = page.locator('.prep-inspector');
    await expect(inspector).toHaveClass(/is-open/);
    await expect(inspector).toBeVisible();
  });
});
