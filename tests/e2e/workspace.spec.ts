import { expect, test, type Page } from '@playwright/test';

async function createRun(page: Page, seed = 'e2e-seed'): Promise<{ id: string; seed: string }> {
  await page.goto('/#runs');
  await page.getByRole('button', { name: 'Create run' }).click();
  const sheet = page.getByRole('dialog', { name: 'Create run' });
  await expect(sheet).toBeVisible();
  await sheet.getByLabel('Seed').fill(seed);
  const created = page.waitForResponse((response) => response.url().endsWith('/api/v1/runs') && response.request().method() === 'POST' && response.status() === 201);
  await sheet.getByRole('button', { name: 'Create run' }).click();
  const response = await created;
  expect(response.ok()).toBe(true);
  await expect(page).toHaveURL(/#workspace$/);
  return response.json() as Promise<{ id: string; seed: string }>;
}

async function advance(page: Page, type: 'advance_one_step' | 'run_to_pause', id: string) {
  const response = await page.request.post(`/api/v1/runs/${id}/commands`, { headers: { 'Idempotency-Key': `e2e-${type}-${Date.now()}` }, data: { commandId: `e2e-${type}-${Date.now()}`, type } });
  expect(response.ok()).toBe(true);
}

test('shows the focused observatory shell at 1440x900 without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createRun(page);
  await expect(page.getByRole('heading', { name: 'Activity' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Transcript' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Advance Event' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Public View' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('shows the compact observer at 1024x768 with the activity overlay', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await createRun(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.keyboard.press('a');
  await expect(page.getByRole('heading', { name: 'Activity' })).toBeVisible();
  const pane = page.locator('.activity-pane');
  await expect(pane).toBeVisible();
  expect(await pane.evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBeLessThanOrEqual(320);
  await page.keyboard.press('Escape');
  await expect(pane).toBeHidden();
});

test('docks the inspector into the main UI at wide widths, overlay below', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await createRun(page);
  await expect(page.getByRole('complementary', { name: 'Inspector' })).toBeVisible();
  await expect(page.locator('.inspector')).toHaveClass(/is-docked/);
  await expect(page.locator('.drawer-scrim')).toHaveCount(0);
  await expect(page.getByLabel('Inspector views').getByRole('button', { name: 'Overview' })).toBeVisible();
  await page.setViewportSize({ width: 1100, height: 900 });
  await expect(page.locator('.inspector.is-docked')).toHaveCount(0);
  await expect(page.getByRole('complementary', { name: 'Inspector' })).toHaveCount(0);
  await page.keyboard.press('i');
  await expect(page.getByRole('complementary', { name: 'Inspector' })).toBeVisible();
  await expect(page.locator('.inspector.is-overlay')).toBeVisible();
  await expect(page.locator('.drawer-scrim')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('complementary', { name: 'Inspector' })).toHaveCount(0);
});
  await createRun(page);
  await page.keyboard.press('i');
  await expect(page.getByRole('complementary', { name: 'Inspector' })).toBeVisible();
  await page.getByRole('button', { name: 'Pin inspector' }).click();
  await expect(page.locator('.workspace')).toHaveClass(/workspace--pinned/);
  await expect(page.locator('.drawer-scrim')).toHaveCount(0);
  await page.getByRole('button', { name: 'Pin inspector' }).click();
  await expect(page.locator('.workspace')).not.toHaveClass(/workspace--pinned/);
  await expect(page.locator('.drawer-scrim')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('complementary', { name: 'Inspector' })).toHaveCount(0);
});

test('supports historical navigation, disabled execution, and return to live', async ({ page }) => {
  const run = await createRun(page);
  await advance(page, 'advance_one_step', run.id);
  await advance(page, 'advance_one_step', run.id);
  await page.reload();
  await expect(page.locator('.observer-pos')).toContainText('Step 2 of 2');
  await page.locator('.event-row').last().click();
  await expect(page.getByText('HISTORICAL VIEW', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Advance Event' })).toBeDisabled();
  await page.getByRole('button', { name: 'Return Live' }).click();
  await expect(page.getByText('HISTORICAL VIEW', { exact: false })).toHaveCount(0);
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByText('HISTORICAL VIEW', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Return Live' }).click();
});

test('keeps future events in the activity list when navigating historically', async ({ page }) => {
  const run = await createRun(page);
  for (let i = 0; i < 3; i += 1) await advance(page, 'run_to_pause', run.id);
  await page.reload();
  await expect(page.locator('.event-row').first()).toBeVisible();
  const rowsBefore = await page.locator('.event-row').count();
  expect(rowsBefore).toBeGreaterThan(4);
  const newestLabel = await page.locator('.event-row').first().getAttribute('aria-label');
  await page.locator('.event-row').last().click();
  await expect(page.getByText('HISTORICAL VIEW', { exact: false })).toBeVisible();
  // Future events are not hidden: every row stays in the list. The pane keeps
  // its scroll position (the clicked card was scrolled into view to click it).
  await expect(page.locator('.event-row')).toHaveCount(rowsBefore);
  await expect(page.locator('.event-row').first()).toHaveAttribute('aria-label', newestLabel ?? '');
  const scrollTop = await page.locator('.activity__list').evaluate((el) => el.scrollTop);
  expect(scrollTop).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Return Live' }).click();
  await expect(page.getByText('HISTORICAL VIEW', { exact: false })).toHaveCount(0);
  expect(await page.locator('.activity__list').evaluate((el) => el.scrollTop)).toBe(0);
});

test('navigates activity cards vertically with arrows and centers the highlight', async ({ page }) => {
  const run = await createRun(page);
  for (let i = 0; i < 3; i += 1) await advance(page, 'run_to_pause', run.id);
  await page.reload();
  await expect(page.locator('.event-row').first()).toBeVisible();
  // Click the oldest card; Playwright scrolls it into view first and leaves DOM focus on it.
  await page.locator('.event-row').last().click();
  await expect(page.getByText('HISTORICAL VIEW', { exact: false })).toBeVisible();
  await expect(page.locator('.event-row.is-selected')).toHaveCount(1);
  const clickedLabel = await page.locator('.event-row.is-selected').getAttribute('aria-label');
  const list = page.locator('.activity__list');
  const scrollBefore = await list.evaluate((el) => el.scrollTop);
  // ArrowUp onto a fully visible card: the highlight moves one row, the pane does not scroll.
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('.event-row.is-selected')).toHaveCount(1);
  expect(await page.locator('.event-row.is-selected').getAttribute('aria-label')).not.toBe(clickedLabel);
  expect(await list.evaluate((el) => el.scrollTop)).toBe(scrollBefore);
  // Home jumps to the newest card, far above the fold: the pane scrolls so the
  // highlighted card is fully visible again.
  await page.keyboard.press('Home');
  await expect(page.locator('.event-row.is-selected')).toHaveCount(1);
  expect(await list.evaluate((el) => el.scrollTop)).toBeLessThan(scrollBefore);
  const visible = await page.locator('.event-row.is-selected').evaluate((el) => {
    const pane = el.closest('.activity__list');
    if (!pane) return false;
    const paneRect = pane.getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    return rect.top >= paneRect.top && rect.bottom <= paneRect.bottom;
  });
  expect(visible).toBe(true);
});

test('separates Public View from Omniscient Debug in queries and DOM', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await createRun(page);
  const publicResponse = page.waitForResponse((response) => response.url().includes('/transcript') && response.status() === 200);
  await page.getByRole('button', { name: 'Public View' }).click();
  const body = await (await publicResponse).json() as Array<{ visibility: string }>;
  expect(body.every((event) => event.visibility === 'public')).toBe(true);
  const privateMarkers = await page.evaluate(() => ['inv_', 'reasoning', 'context_'].filter((marker) => (document.body.textContent ?? '').includes(marker)).length);
  expect(privateMarkers).toBe(0);
  await page.keyboard.press('i');
  await expect(page.getByRole('complementary', { name: 'Inspector' })).toBeVisible();
  await page.getByLabel('Inspector views').getByRole('button', { name: 'Delegates' }).click();
  await expect(page.getByText(/Public View omits/).first()).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Omniscient Debug' }).click();
  await page.keyboard.press('i');
  await page.getByLabel('Inspector views').getByRole('button', { name: 'Delegates' }).click();
  await expect(page.getByText(/Public View omits/)).toHaveCount(0);
});

test('advances with Space, runs to pause with Shift+Enter, and pauses with P', async ({ page }) => {
  const run = await createRun(page);
  // Wait for the workspace to load the run before the keyboard shortcut can act on it.
  await expect(page.getByRole('button', { name: /Advance Event/ })).toBeVisible();
  await page.keyboard.press(' ');
  await expect(page.locator('.observer-pos')).toContainText('Step 1 of 1');
  await expect(page.getByRole('button', { name: 'Advance Event' })).toBeEnabled();
  await page.keyboard.down('Shift');
  await page.keyboard.press('Enter');
  await page.keyboard.up('Shift');
  await expect(page.locator('.observer-pos')).not.toContainText('Step 1 of 1');
  await expect(page.locator('.observer-pos')).toContainText('Live');
  await page.keyboard.press('p');
  await expect(page.locator('.observer-pos')).toContainText('Live');
  await page.getByRole('button', { name: /Advance Event|Advancing/ }).click();
  await expect(page.locator('.observer-pos')).toContainText('Live');
  await advance(page, 'run_to_pause', run.id);
});

test('shows API-backed inspector views on a real run', async ({ page }) => {
  const run = await createRun(page);
  await advance(page, 'run_to_pause', run.id);
  await page.keyboard.press('i');
  const views = page.getByLabel('Inspector views');
  await views.getByRole('button', { name: 'State' }).click();
  await expect(page.getByRole('heading', { name: 'Procedure' })).toBeVisible();
  await views.getByRole('button', { name: 'Delegates' }).click();
  await expect(page.getByRole('button', { name: /China/ }).first()).toBeVisible();
  await views.getByRole('button', { name: 'Context' }).click();
  await expect(page.getByText('Estimated count', { exact: false }).first()).toBeVisible();
  await views.getByRole('button', { name: 'Calls' }).click();
  await expect(page.locator('.call-row').first()).toBeVisible();
  await expect(page.getByText(/continuations/).first()).toBeVisible();
  // Structured trace wiring: parsed def rows present, no provider reasoning on a mock run.
  await page.locator('.call-row__summary').first().click();
  await expect(page.locator('.call-row__body')).toBeVisible();
  await expect(page.locator('.call-row__body')).toContainText('Context estimate');
  await expect(page.locator('.call-row__body')).toContainText('tokens · normal');
  await expect(page.locator('.exp-telemetry')).toHaveCount(0);
  // Traces are coupled to their committed step: the row shows the step and can jump the observer to it.
  await expect(page.locator('.call-row__metrics').first()).toContainText('Step');
  const jump = page.getByRole('button', { name: /Jump to Step \d+/ });
  await expect(jump).toBeVisible();
  await jump.click();
  await expect(page.locator('.history-banner')).toContainText('HISTORICAL VIEW');
});

test('shows the completed state with export actions after running a mock to completion', async ({ page }) => {
  const run = await createRun(page);
  for (let i = 0; i < 12; i += 1) {
    await advance(page, 'run_to_pause', run.id);
    const status = await (await page.request.get(`/api/v1/runs/${run.id}`)).json() as { status: string };
    if (status.status === 'completed') break;
  }
  await page.reload();
  await expect(page.locator('.stage')).toHaveClass(/stage--completed/);
  await expect(page.getByRole('button', { name: 'Export', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Run summary' })).toBeVisible();
  await expect(page.locator('.stage')).toContainText('committed steps');
});

test('synchronizes activity selection with the transcript and stage', async ({ page }) => {
  const run = await createRun(page);
  for (let i = 0; i < 3; i += 1) await advance(page, 'run_to_pause', run.id);
  await page.reload();
  await page.locator('.event-row').last().click();
  await expect(page.locator('.event-row.is-selected').first()).toBeVisible();
  await expect(page.getByText('HISTORICAL VIEW', { exact: false })).toBeVisible();
});

test('keeps keyboard shortcuts inert inside text fields', async ({ page }) => {
  await page.goto('/#runs');
  await page.getByRole('button', { name: 'Create run' }).click();
  const input = page.getByLabel('Seed');
  await input.focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('p');
  await expect(page).toHaveURL(/#runs$/);
  await expect(input).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Create run' })).toHaveCount(0);
});

test('shows the run details drawer with configuration and audit state', async ({ page }) => {
  await page.goto('/#runs');
  await page.getByRole('button', { name: 'Create run' }).click();
  await page.getByRole('dialog', { name: 'Create run' }).getByRole('button', { name: 'Create run' }).click();
  await page.waitForURL(/#workspace$/);
  await page.goto('/#runs');
  await page.getByRole('button', { name: /Details/ }).first().click();
  await expect(page.getByRole('dialog', { name: 'Run details' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Resolved configuration' })).toBeVisible();
  await expect(page.getByText('Audit state', { exact: false })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Run details' })).toHaveCount(0);
});
