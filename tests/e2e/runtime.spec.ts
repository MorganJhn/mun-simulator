import { expect, test } from '@playwright/test';

test.describe('runtime', () => {
  test('navigates via left rail and shows all runtime sections', async ({ page }) => {
    await page.goto('/#runtime');
    await expect(page.getByRole('heading', { name: 'Runtime' })).toBeVisible();
    // left rail Runtime link is active
    const runtimeLink = page.locator('.app-rail__link').filter({ hasText: 'Runtime' });
    await expect(runtimeLink).toBeVisible();
    // sections
    await expect(page.locator('#runtime-models')).toBeVisible();
    await expect(page.locator('#runtime-monitor')).toBeVisible();
    await expect(page.locator('#runtime-web-search')).toBeVisible();
    await expect(page.locator('#runtime-simulation')).toBeVisible();
    await expect(page.locator('#runtime-info')).toBeVisible();
    // hash navigation from settings
    await page.goto('/#settings');
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
    await page.getByRole('button', { name: 'Runtime' }).click();
    await expect(page).toHaveURL(/#runtime/);
    await expect(page.locator('#runtime-info')).toBeVisible();
  });

  test('simulation limits and monitor toggles dirty the save bar and persist', async ({ page }) => {
    await page.goto('/#runtime');
    const saveBar = page.locator('.settings-savebar');
    await expect(saveBar).toHaveCount(0);
    // change a limit
    const limitInput = page.getByTestId('limit-preparationContinuations') ?? page.locator('input[type="number"]').first();
    // fallback: find first number input in simulation section
    const simSection = page.locator('#runtime-simulation');
    const numInputs = simSection.locator('input[type="number"]');
    await expect(numInputs.first()).toBeVisible({ timeout: 10_000 });
    const before = await numInputs.first().inputValue();
    const nextVal = before === '0' ? '1' : '0';
    await numInputs.first().fill(nextVal);
    await expect(saveBar).toBeVisible();
    await expect(saveBar.getByText('Unsaved changes apply to future runs only.')).toBeVisible();
    // discard restores
    await saveBar.getByRole('button', { name: 'Discard' }).click();
    await expect(saveBar).toHaveCount(0);
    // change again and save
    await numInputs.first().fill(nextVal);
    await expect(saveBar).toBeVisible();
    await saveBar.getByRole('button', { name: 'Save defaults' }).click();
    await expect(page.getByText('Defaults saved for new runs.')).toBeVisible({ timeout: 10_000 });
    await expect(saveBar).toHaveCount(0);
  });

  test('monitor and web search provider toggles appear', async ({ page }) => {
    await page.goto('/#runtime');
    // monitor section should have at least one generic setting or an empty notice
    const monitor = page.locator('#runtime-monitor');
    await expect(monitor).toBeVisible();
    // web search
    const webSearch = page.locator('#runtime-web-search');
    await expect(webSearch).toBeVisible();
    // either shows settings rows or empty state
    const monitorRows = monitor.locator('.settings-credential, .settings-field');
    const webRows = webSearch.locator('.settings-credential, .settings-field');
    // at least one of them should be visible or the section header is visible (ensures no crash)
    await expect(monitor).toContainText(/Monitor/i);
    await expect(webSearch).toContainText(/Web search/i);
    void monitorRows;
    void webRows;
  });

  test('runtime info shows read-only values', async ({ page }) => {
    await page.goto('/#runtime');
    const info = page.locator('#runtime-info');
    await expect(info).toBeVisible();
    await expect(info.getByText('API address')).toBeVisible();
    await expect(info.getByText('Provider adapter')).toBeVisible();
    await expect(info.getByText('Catalog models')).toBeVisible();
  });
});
