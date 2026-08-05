import { expect, test } from '@playwright/test';

test.describe('settings (directive §20.6)', () => {
  test('renders no save bar when clean and shows one when dirty', async ({ page }) => {
    await page.goto('/#settings');
    await expect(page.getByRole('button', { name: 'Provider', exact: true })).toBeVisible();
    await expect(page.locator('.settings-savebar')).toHaveCount(0);
    const input = page.locator('.settings-form input').first();
    // Wait for the runtime settings to load; filling before that gets
    // overwritten when the draft is seeded from the server.
    await expect(input).toHaveValue(/https?:\/\//);
    await input.focus();
    await input.fill('changed-value');
    const bar = page.locator('.settings-savebar');
    await expect(bar).toBeVisible();
    await expect(bar.getByText('Unsaved changes apply to future runs only.')).toBeVisible();
    await expect(bar.getByRole('button', { name: 'Discard' })).toBeEnabled();
    await expect(bar.getByRole('button', { name: 'Save defaults' })).toBeEnabled();
    // The bar sits inside the content column, not across the viewport.
    const barWidth = await bar.evaluate((el) => Math.round(el.getBoundingClientRect().width));
    const columnWidth = await page.locator('.settings-form').evaluate((el) => Math.round(el.getBoundingClientRect().width));
    expect(barWidth).toBeLessThanOrEqual(columnWidth);
  });

  test('saving clears the bar and shows inline success; discard restores values', async ({ page }) => {
    await page.goto('/#settings');
    const input = page.locator('.settings-form input').first();
    await expect(input).toHaveValue(/https?:\/\//);
    const original = (await input.inputValue()) as string;
    const bar = page.locator('.settings-savebar');
    // Save flow.
    await input.fill('changed-value');
    await expect(bar).toBeVisible();
    await bar.getByRole('button', { name: 'Save defaults' }).click();
    await expect(bar).toHaveCount(0);
    await expect(page.getByText('Defaults saved for new runs.')).toBeVisible();
    // Discard flow.
    await input.fill('another-value');
    await expect(bar).toBeVisible();
    await bar.getByRole('button', { name: 'Discard' }).click();
    await expect(bar).toHaveCount(0);
    await expect(input).toHaveValue(original);
  });
});
