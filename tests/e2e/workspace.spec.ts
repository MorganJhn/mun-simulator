import { expect, test, type Page } from '@playwright/test';

async function createRun(page: Page, seed = 'e2e-seed'): Promise<{ id: string; seed: string }> {
  await page.goto('/#runs');
  await page.getByRole('button', { name: 'Create run' }).first().click();
  const sheet = page.getByRole('dialog', { name: 'Create run' });
  await expect(sheet).toBeVisible();
  await sheet.getByRole('textbox', { name: 'Seed' }).fill(seed);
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

function views(page: Page) {
  return page.getByLabel('Workspace views');
}

function observerPosition(page: Page) {
  return page.locator('.ws-step');
}

test('shows the four-destination workspace shell at 1440x900 without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createRun(page);
  await expect(views(page).getByRole('button', { name: 'Committee' })).toHaveClass(/is-active/);
  for (const name of ['Delegates', 'Transcript', 'Diagnostics']) {
    await expect(views(page).getByRole('button', { name })).toBeVisible();
  }
  // The old seven-tab inspector surface is gone: no Overview/State/Stage top-level views.
  await expect(views(page).getByRole('button', { name: 'Overview' })).toHaveCount(0);
  await expect(views(page).getByRole('button', { name: 'Stage' })).toHaveCount(0);
  // Committee is the default destination and the activity rail is pinned there.
  await expect(page.getByRole('heading', { name: 'Activity' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Advance event' })).toBeEnabled();
  await expect(page.locator('.drawer-scrim')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('shows the compact observer at 1024x768 with the activity overlay', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await createRun(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  // Below 1180 the rail is never pinned, even on Committee.
  await expect(page.locator('.activity-slot .event-row').first()).toHaveCount(0);
  await page.keyboard.press('a');
  const overlay = page.getByRole('dialog', { name: 'Activity' });
  await expect(overlay).toBeVisible();
  expect(await overlay.evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBeLessThanOrEqual(320);
  await page.keyboard.press('Escape');
  await expect(overlay).toBeHidden();
});

test('switches between the four destinations without drawer overlays', async ({ page }) => {
  await createRun(page);
  await views(page).getByRole('button', { name: 'Delegates' }).click();
  await expect(views(page).getByRole('button', { name: 'Delegates' })).toHaveClass(/is-active/);
  // Tabs render only after the roster query lands (first delegate auto-selected).
  await expect(page.locator('.delegate-row').first()).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole('button', { name: 'Overview' })).toBeVisible();
  await expect(page.locator('.drawer-scrim')).toHaveCount(0);
  await views(page).getByRole('button', { name: 'Transcript' }).click();
  await expect(page.getByRole('heading', { name: 'Transcript' })).toBeVisible();
  await views(page).getByRole('button', { name: 'Diagnostics' }).click();
  await expect(page.getByRole('button', { name: 'State', exact: true })).toBeVisible();
  await expect(page.locator('.drawer-scrim')).toHaveCount(0);
  await views(page).getByRole('button', { name: 'Committee' }).click();
  await expect(page.getByRole('button', { name: 'Advance event' })).toBeVisible();
  await page.setViewportSize({ width: 1100, height: 900 });
  await expect(views(page).getByRole('button', { name: 'Diagnostics' })).toBeVisible();
});

test('supports historical navigation, disabled execution, and return to live', async ({ page }) => {
  const run = await createRun(page);
  await advance(page, 'advance_one_step', run.id);
  await advance(page, 'advance_one_step', run.id);
  await page.reload();
  await expect(observerPosition(page)).toContainText('Step 2 of 2');
  await page.locator('.event-row').last().click();
  await expect(observerPosition(page)).toContainText('Historical - Step 1 of 2');
  await expect(page.getByRole('button', { name: 'Advance Event' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Run to pause' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Return live' })).toBeEnabled();
  await page.getByRole('button', { name: 'Return live' }).click();
  await expect(observerPosition(page)).toContainText('Step 2 of 2 · Live');
  await page.getByRole('button', { name: 'Back one committed step' }).click();
  await expect(observerPosition(page)).toContainText('Historical - Step 1 of 2');
  await page.getByRole('button', { name: 'Return live' }).click();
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
  await expect(observerPosition(page)).toContainText('Historical');
  // Future events are not hidden: every row stays in the list. The pane keeps
  // its scroll position (the clicked card was scrolled into view to click it).
  await expect(page.locator('.event-row')).toHaveCount(rowsBefore);
  await expect(page.locator('.event-row').first()).toHaveAttribute('aria-label', newestLabel ?? '');
  const scrollTop = await page.locator('.activity__list').evaluate((el) => el.scrollTop);
  expect(scrollTop).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Return live' }).click();
  await expect(observerPosition(page)).toContainText('Live');
  expect(await page.locator('.activity__list').evaluate((el) => el.scrollTop)).toBe(0);
});

test('navigates activity cards vertically with arrows and centers the highlight', async ({ page }) => {
  const run = await createRun(page);
  for (let i = 0; i < 3; i += 1) await advance(page, 'run_to_pause', run.id);
  await page.reload();
  await expect(page.locator('.event-row').first()).toBeVisible();
  await page.locator('.event-row').last().click();
  await expect(observerPosition(page)).toContainText('Historical');
  await expect(page.locator('.event-row.is-selected')).toHaveCount(1);
  const clickedLabel = await page.locator('.event-row.is-selected').getAttribute('aria-label');
  const list = page.locator('.activity__list');
  const scrollBefore = await list.evaluate((el) => el.scrollTop);
  await page.keyboard.press('ArrowUp');
  await expect(page.locator('.event-row.is-selected')).toHaveCount(1);
  expect(await page.locator('.event-row.is-selected').getAttribute('aria-label')).not.toBe(clickedLabel);
  expect(await list.evaluate((el) => el.scrollTop)).toBe(scrollBefore);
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
  await views(page).getByRole('button', { name: 'Delegates' }).click();
  await expect(page.getByText(/Private delegate data is hidden/).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Omniscient Debug' })).toBeVisible();
  await page.getByRole('button', { name: 'Omniscient Debug' }).click();
  await views(page).getByRole('button', { name: 'Delegates' }).click();
  await expect(page.getByText(/Private delegate data is hidden/)).toHaveCount(0);
});

test('advances with Space, runs to pause with Shift+Enter, and pauses with P', async ({ page }) => {
  const run = await createRun(page);
  await expect(page.getByRole('button', { name: 'Advance event' })).toBeVisible();
  // Wait until the run object has loaded and the run is commandable before sending keys.
  await expect(observerPosition(page)).toContainText('Step 0 of 0');
  await page.keyboard.press(' ');
  await expect(observerPosition(page)).toContainText('Step 1 of 1', { timeout: 30000 });
  await expect(page.getByRole('button', { name: 'Advance Event' })).toBeEnabled();
  await page.keyboard.down('Shift');
  await page.keyboard.press('Enter');
  await page.keyboard.up('Shift');
  await expect(observerPosition(page)).not.toContainText('Step 1 of 1', { timeout: 30000 });
  await expect(observerPosition(page)).toContainText('Live');
  await page.keyboard.press('p');
  await expect(observerPosition(page)).toContainText('Live');
  await advance(page, 'run_to_pause', run.id);
});

test('shows the Committee paused surface with the latest public record excerpt', async ({ page }) => {
  await createRun(page);
  await expect(page.locator('.committee__eyebrow')).toHaveText('Paused');
  await expect(page.locator('.committee__headline')).toContainText(/ready for the next observer command|next observer command/);
  await expect(page.getByRole('button', { name: 'Advance event' })).toBeEnabled();
});

test('shows API-backed diagnostics on a paused run', async ({ page }) => {
  const run = await createRun(page);
  await advance(page, 'run_to_pause', run.id);
  await views(page).getByRole('button', { name: 'Diagnostics' }).click();
  const tabs = page.getByLabel('Diagnostics sections');
  await expect(tabs.getByRole('button', { name: 'State', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Procedure' })).toBeVisible();
  await tabs.getByRole('button', { name: 'Context' }).click();
  await expect(page.getByText('Highest utilization', { exact: false }).first()).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Utilization' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Threshold state' })).toBeVisible();
  await tabs.getByRole('button', { name: 'Calls' }).click();
  await expect(page.locator('.diag-call-row').first()).toBeVisible();
  await page.locator('.diag-call-row').first().click();
  const detail = page.locator('.diag-calls__detail');
  await expect(detail).toBeVisible();
  await expect(detail.getByRole('button', { name: 'Summary', exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: 'Messages' })).toBeVisible();
  await expect(detail.getByRole('button', { name: 'Tools' })).toBeVisible();
  await expect(detail.getByRole('button', { name: 'Raw' })).toBeVisible();
  await detail.getByRole('button', { name: 'Summary' }).click();
  await expect(detail.getByText('Context estimate', { exact: false })).toBeVisible();
});

test('shows the completed state with export actions after running a mock to completion', async ({ page }) => {
  const run = await createRun(page);
  for (let i = 0; i < 12; i += 1) {
    await advance(page, 'run_to_pause', run.id);
    const status = await (await page.request.get(`/api/v1/runs/${run.id}`)).json() as { status: string };
    if (status.status === 'completed') break;
  }
  await page.reload();
  await expect(page.locator('.committee__eyebrow')).toHaveText('Complete');
  await expect(page.locator('.committee__headline')).toHaveText('Moderated caucus concluded');
  await expect(page.locator('.committee__support')).toContainText('committed steps');
  // The completion body shows the final public entry once; no duplicated excerpt, no progress bar.
  await expect(page.locator('.committee__excerpt')).toHaveCount(0);
  await expect(page.locator('.committee__block')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open run summary' })).toBeVisible();
});

test('synchronizes activity selection with the observer step', async ({ page }) => {
  const run = await createRun(page);
  for (let i = 0; i < 3; i += 1) await advance(page, 'run_to_pause', run.id);
  await page.reload();
  await page.locator('.event-row').last().click();
  await expect(page.locator('.event-row.is-selected').first()).toBeVisible();
  await expect(observerPosition(page)).toContainText('Historical');
  await expect(page.getByRole('button', { name: 'Return live' })).toBeVisible();
});

test('opens the command palette with Ctrl+K and closes with Escape', async ({ page }) => {
  await createRun(page);
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyK');
  await page.keyboard.up('Control');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette).toBeVisible();
  await expect(palette.getByRole('button', { name: /Open delegates/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();
});

test('keeps keyboard shortcuts inert inside text fields', async ({ page }) => {
  await page.goto('/#runs');
  await page.getByRole('button', { name: 'Create run' }).first().click();
  const input = page.getByRole('textbox', { name: 'Seed' });
  await input.focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('p');
  await expect(page).toHaveURL(/#runs$/);
  await expect(input).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Create run' })).toHaveCount(0);
});

test('shows the run details sheet with configuration and audit state', async ({ page }) => {
  await page.goto('/#runs');
  await page.getByRole('button', { name: 'Create run' }).first().click();
  await page.getByRole('dialog', { name: 'Create run' }).getByRole('button', { name: 'Create run' }).click();
  await page.waitForURL(/#workspace$/);
  await page.goto('/#runs');
  await page.getByRole('button', { name: 'More actions' }).first().click();
  await page.getByRole('menuitem', { name: 'Details' }).click();
  const sheet = page.getByRole('dialog', { name: 'Run details' });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole('heading', { name: 'Scenario snapshot' })).toBeVisible();
  await expect(sheet.getByRole('heading', { name: 'Audit & integrity' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
});
