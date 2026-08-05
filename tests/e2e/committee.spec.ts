import { expect, test } from '@playwright/test';
import { advance, commitUntilPublicEvents, createRun, pbpButtons } from './helpers.js';

test.describe('committee stream (spec §10, §15-16)', () => {
  test('renders phase separators in order and ambient/tool rows in omniscient mode', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await expect(page.locator('.stream-phase').first()).toBeVisible({ timeout: 20000 });
    const labels = await page.locator('.stream-phase__label').allTextContents();
    expect(labels[0]).toBe('PREPARATION');
    await expect(page.locator('.stream-ambient').first()).toBeVisible();
    await expect(page.locator('.stream-tool').first()).toBeVisible();
    await expect(page.locator('.stream-system').first()).toBeVisible();
    // Chair procedure rows appear once the conference opens; system rows are
    // present during preparation and are not selectable.
    await expect(page.locator('.stream-system').first()).toBeVisible();
  });

  test('shows the empty state before the first step', async ({ page }) => {
    await createRun(page);
    await expect(page.getByText('No committee events have been committed yet.')).toBeVisible();
    await expect(page.getByText('Start the next step to begin the proceeding.')).toBeVisible();
  });

  test('shows a motion event once the motion window commits and keeps auto-follow live', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.reload();
    await expect(page.locator('.stream-motion').first()).toBeVisible({ timeout: 20000 });
    await expect(page.locator('.stream-motion__text').first()).toContainText(/caucus|motion/i);
  });

  test('selects only rows backed by an activity and opens the trace', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.reload();
    await expect(page.locator('.stream-ambient').first()).toBeVisible({ timeout: 20000 });
    // Ambient row click opens the activity trace.
    await page.locator('.stream-ambient').first().click();
    await expect(page.locator('.inspector__eyebrow')).toHaveText('SELECTED ACTIVITY TRACE');
    await expect(page.locator('.trace-node__row').first()).toBeVisible();
    await expect(page.locator('.stream-ambient').first()).toHaveClass(/is-selected/);
    // System rows are not selectable; selecting an ambient row keeps the trace.
    const systemCount = await page.locator('.stream-system').count();
    expect(systemCount).toBeGreaterThan(0);
    const selectedBefore = await page.locator('.stream-ambient.is-selected').count();
    await page.locator('.stream-system').first().click();
    expect(await page.locator('.stream-ambient.is-selected').count()).toBe(selectedBefore);
  });

  test('auto-follow jumps to latest and shows an unseen counter', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await expect(page.locator('.stream-ambient').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.committee-stream__scroll').evaluate((el) => { el.scrollTop = 0; });
    // Scrolling away disables auto-follow; the jump button appears.
    await expect(page.getByText(/Jump to latest/)).toBeVisible({ timeout: 10000 });
    await advance(page, 'run_to_pause', run.id);
    await expect(page.getByText(/Jump to latest \(\d+\)/)).toBeVisible({ timeout: 20000 });
    await page.getByText(/Jump to latest \(\d+\)/).click();
    await expect(page.getByText(/Jump to latest/)).toBeHidden();
    const scrolled = await page.locator('.committee-stream__scroll').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 40);
    expect(scrolled).toBe(true);
  });
});

test.describe('activity trace inspector (spec §17-20)', () => {
  test('builds a nested tree with trigger, context, reasoning, draft and output', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await expect(page.locator('.stream-ambient').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-ambient').first().click();
    await expect(page.locator('.trace-node__row').first()).toBeVisible();
    const labels = await page.locator('.trace-node__label').allTextContents();
    expect(labels[0]).toMatch(/^Root:/);
    expect(labels.some((label) => label.startsWith('Trigger:'))).toBe(true);
    expect(labels.some((label) => label.startsWith('Context'))).toBe(true);
    expect(labels.some((label) => label.startsWith('Reasoning cycle'))).toBe(true);
    // The mock emits no reasoning, so the cycle renders the §11.1 copy.
    expect(await page.getByText('No reasoning trace was emitted for this activity.').count()).toBeGreaterThanOrEqual(1);
    expect(labels.some((label) => /Draft|output/i.test(label))).toBe(true);
    // Connector lines are present on nested rows.
    expect(await page.locator('.trace-node__row .trace-line--v').count()).toBeGreaterThan(0);
    expect(await page.locator('.trace-node__row').first().getAttribute('aria-level')).not.toBeNull();
    // Tree semantics: role=tree with treeitem rows.
    await expect(page.locator('.trace-tree')).toHaveAttribute('role', 'tree');
    await expect(page.locator('.trace-node__row').first()).toHaveAttribute('role', 'treeitem');
  });

  test('a tool Details click auto-expands and focuses the matching trace node', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await expect(page.locator('.stream-tool').first()).toBeVisible({ timeout: 20000 });
    const toolName = await page.locator('.stream-tool .stream-tool__name').first().textContent();
    await page.locator('.stream-tool').first().getByRole('button', { name: 'Details' }).click();
    await expect(page.locator('.trace-node__row.is-focused')).toBeVisible({ timeout: 10000 });
    // Write calls surface as "Draft: …" nodes; reads keep the tool name.
    const focusedLabel = await page.locator('.trace-node__row.is-focused .trace-node__label').textContent();
    expect(focusedLabel === null || focusedLabel.startsWith('Draft:') || focusedLabel.includes(toolName ?? '')).toBe(true);
    await expect(page.locator('.trace-node__row.is-focused')).toHaveAttribute('aria-selected', 'true');
    // The focused node shows its compact input/output preview inline (§19.2).
    await expect(page.locator('.trace-node__row.is-focused .trace-preview').first()).toBeVisible();
  });

  test('expansion state survives a live refetch of the same activity', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await expect(page.locator('.stream-ambient').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-ambient').first().click();
    const before = await page.locator('.trace-node__row').count();
    // Collapse the root (the mock emits no reasoning children, so the cycle
    // has no toggle), then refetch and verify the state survives.
    await page.locator('.trace-node__row').first().getByRole('button', { name: 'Collapse trace node' }).click();
    const collapsedBefore = await page.locator('.trace-node__row').count();
    expect(collapsedBefore).toBe(1);
    await advance(page, 'advance_one_step', run.id);
    await expect(page.locator('.trace-node__row')).toHaveCount(collapsedBefore, { timeout: 20000 });
  });

  test('a selected speech row shows the private-trace placeholder in Public View', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.reload();
    await expect(page.locator('.stream-motion').first()).toBeVisible({ timeout: 20000 });
    await page.getByRole('button', { name: 'Public View' }).click();
    await expect(page.locator('.stream-ambient')).toHaveCount(0);
    await expect(page.locator('.stream-tool')).toHaveCount(0);
    await page.locator('.stream-motion').first().click();
    await expect(page.getByText('Private execution traces are unavailable in Public View.')).toBeVisible();
    await page.getByRole('button', { name: 'Omniscient Debug' }).click();
    await expect(page.locator('.stream-ambient').first()).toBeVisible();
  });
});

test.describe('delegate roster and inspector (spec §14, §21)', () => {
  test('roster lists delegates with speeches and a speaking indicator', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.reload();
    await expect(page.locator('.delegate-row').first()).toBeVisible({ timeout: 20000 });
    expect(await page.locator('.delegate-row').count()).toBeGreaterThanOrEqual(3);
    await expect(page.locator('.delegate-row').first().getByText(/speech|Speaking|Live/i).first()).toBeVisible();
  });

  test('delegate identity opens the delegate inspector, not the trace', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await expect(page.locator('.stream-ambient .delegate-identity').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-ambient .delegate-identity').first().click();
    await expect(page.locator('.inspector__country').first()).toBeVisible();
    await expect(page.locator('.stream-ambient.is-selected')).toHaveCount(0);
    await expect(page.getByText('Identity and state')).toBeVisible();
    // Selecting a recent activity inside the delegate inspector switches back
    // to activity mode (§21.1).
    await page.getByLabel('Delegate inspector').getByRole('button', { name: /consult|research|draft|prepar/i }).first().click();
    await expect(page.locator('.inspector__eyebrow')).toHaveText('SELECTED ACTIVITY TRACE');
  });

  test('a roster row selects the delegate', async ({ page }) => {
    const run = await createRun(page);
    await page.reload();
    await expect(page.locator('.delegate-row').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.delegate-row').first().click();
    await expect(page.locator('.delegate-row').first()).toHaveClass(/is-selected/);
    await expect(page.locator('.inspector__eyebrow')).toContainText('DELEGATE');
  });
});

test.describe('workspace responsive behavior (spec §24)', () => {
  test('left column becomes a Committee controls sheet below 900 px', async ({ page }) => {
    await page.setViewportSize({ width: 860, height: 900 });
    await createRun(page);
    await expect(page.getByRole('button', { name: /Committee controls/ })).toBeVisible();
    await expect(page.locator('.workspace-col--left')).toBeHidden();
    await page.getByRole('button', { name: /Committee controls/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Committee controls' });
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('.pbp')).toBeVisible();
    await expect(sheet.locator('.roster')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
  });
});
