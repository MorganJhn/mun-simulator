import { expect, test, type Page } from '@playwright/test';

async function createRun(page: Page): Promise<void> {
  await page.goto('/#runs');
  await page.getByRole('button', { name: 'Create run' }).click();
  const created = page.waitForResponse((response) => response.url().endsWith('/api/v1/runs') && response.request().method() === 'POST' && response.status() === 201);
  await page.getByRole('dialog', { name: 'Create run' }).getByRole('button', { name: 'Create run' }).click();
  await created;
  await page.waitForURL(/#workspace$/);
}

async function selectedRunId(page: Page): Promise<string> {
  const value = await page.evaluate(() => {
    const raw = sessionStorage.getItem('mun-harness:selected-run');
    if (!raw) return '';
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && 'id' in parsed && typeof parsed.id === 'string' ? parsed.id : '';
    } catch {
      return '';
    }
  });
  return value;
}

async function runUntil(page: Page, id: string, predicate: (status: string) => boolean): Promise<void> {
  for (let i = 0; i < 14; i += 1) {
    const response = await page.request.post(`/api/v1/runs/${id}/commands`, { headers: { 'Idempotency-Key': `e2e-vis-${i}-${Date.now()}` }, data: { commandId: `e2e-vis-${i}-${Date.now()}`, type: 'run_to_pause' } });
    expect(response.ok()).toBe(true);
    const body = await (await page.request.get(`/api/v1/runs/${id}`)).json() as { status: string };
    if (predicate(body.status)) return;
  }
}

test('captures the production desktop surfaces at 1440x900', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#runs');
  await expect(page.getByRole('heading', { name: 'Runs', exact: true })).toBeVisible();
  await page.screenshot({ path: 'output/playwright/runs-desktop.png', fullPage: true });
  await createRun(page);
  const id = await selectedRunId(page);
  await runUntil(page, id, (status) => status === 'completed');
  await page.reload();
  await expect(page.locator('.stage')).toHaveClass(/stage--completed/);
  await page.screenshot({ path: 'output/playwright/workspace-desktop.png' });
  await page.keyboard.press('i');
  await expect(page.getByRole('complementary', { name: 'Inspector' })).toBeVisible();
  await page.screenshot({ path: 'output/playwright/inspector-desktop.png' });
  await page.getByLabel('Inspector views').getByRole('button', { name: 'Delegates' }).click();
  await expect(page.locator('.delegate-detail')).toBeVisible();
  await page.screenshot({ path: 'output/playwright/inspector-delegates.png' });
});

test('captures the compact observer at 1024x768', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await createRun(page);
  await expect(page.locator('.stage')).toBeVisible();
  await page.screenshot({ path: 'output/playwright/workspace-compact.png' });
  await page.keyboard.press('i');
  await expect(page.getByRole('complementary', { name: 'Inspector' })).toBeVisible();
  await page.waitForTimeout(250);
  await page.screenshot({ path: 'output/playwright/workspace-compact-inspector.png' });
});

test('captures the historical view and public view', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createRun(page);
  const id = await selectedRunId(page);
  await runUntil(page, id, (status) => status === 'completed');
  await page.reload();
  await page.locator('.event-row').nth(5).click();
  await expect(page.getByText('HISTORICAL VIEW', { exact: false })).toBeVisible();
  await page.screenshot({ path: 'output/playwright/workspace-historical.png' });
  await page.getByRole('button', { name: 'Return Live' }).click();
  await page.getByRole('button', { name: 'Public View' }).click();
  await expect(page.getByRole('button', { name: 'Public View' })).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({ path: 'output/playwright/workspace-public-view.png' });
});
