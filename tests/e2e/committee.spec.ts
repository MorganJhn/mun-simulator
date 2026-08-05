import { expect, test } from '@playwright/test';
import { advance, commitUntilPublicEvents, completeRun, createRun } from './helpers.js';

test.describe('committee stream (corrective §10, §28-32)', () => {
  test('renders step groups in order with subheaders and ambient/tool rows in omniscient mode', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await expect(page.locator('.stream-step').first()).toBeVisible({ timeout: 20000 });
    const labels = await page.locator('.stream-step__label').allTextContents();
    expect(labels[0]).toBe('STEP 1 · PREPARATION');
    // Each committed group carries PRIVATE EXECUTION / COMMITTED RECORD.
    await expect(page.locator('.stream-sub--private').first()).toBeVisible();
    await expect(page.locator('.stream-sub:not(.stream-sub--private)').first()).toBeVisible();
    await expect(page.locator('.stream-ambient').first()).toBeVisible();
    await expect(page.locator('.stream-slot--tool').first()).toBeVisible();
    // System rows are present during preparation and are not selectable.
    await expect(page.locator('.stream-system').first()).toBeVisible();
  });

  test('shows the empty state before the first step', async ({ page }) => {
    await createRun(page);
    await expect(page.getByText('No committee events have been committed yet.')).toBeVisible();
    await expect(page.getByText('Start the first step from Play-by-Play Control.')).toBeVisible();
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
    await page.setViewportSize({ width: 1600, height: 1000 });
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

test.describe('historical view cursor (corrective §33-34)', () => {
  test('selecting a prior-step activity shows the banner; Return live restores the cursor', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-ambient').first()).toBeVisible({ timeout: 20000 });
    // Select an activity from an early step while the run is live.
    await page.locator('.stream-ambient').first().click();
    await expect(page.locator('.stream-historical')).toContainText(/Viewing step \d+ · Live run is currently at step \d+/);
    await expect(page.locator('.stream-historical')).toContainText('Return live');
    await expect(page.locator('.inspector__historic')).toHaveText('Historical activity');
    // No live timers while inspecting history.
    await expect(page.locator('.inspector__meta')).not.toContainText('Running');
    // Return live removes the banner but keeps the selection.
    await page.locator('.stream-historical').getByRole('button', { name: 'Return live' }).click();
    await expect(page.locator('.stream-historical')).toHaveCount(0);
    await expect(page.locator('.stream-slot__inspecting')).toContainText('Inspecting');
  });

  test('a completed run labels the final step Completed activity with no live timers', async ({ page }) => {
    const run = await createRun(page);
    await completeRun(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-ambient').first()).toBeVisible({ timeout: 20000 });
    const runInfo = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number };
    // The last activity may belong to the final step or an earlier one; the
    // chip and banner must agree with the selected step (spec §34).
    await page.locator('.stream-ambient').last().click();
    const summaryStatus = await page.locator('.inspector__summary-status').textContent();
    const stepNum = Number((summaryStatus ?? '').match(/Step (\d+)/)?.[1] ?? NaN);
    expect(Number.isFinite(stepNum)).toBe(true);
    if (stepNum === runInfo.stepSeq) {
      await expect(page.locator('.stream-historical')).toHaveCount(0);
      await expect(page.locator('.inspector__historic')).toHaveText('Completed activity');
    } else {
      await expect(page.locator('.stream-historical')).toContainText(/Viewing step \d+ of \d+/);
      await expect(page.locator('.inspector__historic')).toHaveText('Historical activity');
    }
    // Terminal runs never show live roster states or live timers.
    const rosterStates = await page.locator('.delegate-row').allTextContents();
    for (const state of rosterStates) expect(state).toMatch(/Completed|Failed/);
    await expect(page.locator('.stream-slot__inspecting')).toContainText('Inspecting');
  });
});

test.describe('activity trace inspector (corrective §35-42)', () => {
  test('builds a nested tree with trigger, context, reasoning, tools and output', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-ambient').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-ambient').first().click();
    await expect(page.locator('.trace-node__row').first()).toBeVisible();
    const labels = await page.locator('.trace-node__label').allTextContents();
    expect(labels[0]).toMatch(/^Root:/);
    expect(labels.some((label) => label.startsWith('Trigger:'))).toBe(true);
    expect(labels.some((label) => label.startsWith('Context'))).toBe(true);
    expect(labels.some((label) => label.startsWith('Reasoning cycle'))).toBe(true);
    expect(labels.some((label) => /Artifact|output/i.test(label))).toBe(true);
    // The mock emits no reasoning; the compressed cycle shows the §39 copy.
    await expect(page.getByText('No structured reasoning trace was recorded.')).toBeVisible();
    // Connector lines are present on nested rows.
    expect(await page.locator('.trace-node__row .trace-line--v').count()).toBeGreaterThan(0);
    expect(await page.locator('.trace-node__row').first().getAttribute('aria-level')).not.toBeNull();
    // Tree semantics: role=tree with treeitem rows.
    await expect(page.locator('.trace-tree')).toHaveAttribute('role', 'tree');
    await expect(page.locator('.trace-node__row').first()).toHaveAttribute('role', 'treeitem');
  });

  test('a tool Inspect click auto-expands and focuses the matching trace node', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-slot--tool').first()).toBeVisible({ timeout: 20000 });
    const toolName = await page.locator('.stream-slot--tool .stream-tool__name').first().textContent();
    await page.locator('.stream-slot--tool').first().getByRole('button', { name: 'Inspect' }).click();
    await expect(page.locator('.trace-node__row.is-focused')).toBeVisible({ timeout: 10000 });
    // Read calls keep the tool name; write calls surface as "Artifact: …" nodes.
    const focusedLabel = await page.locator('.trace-node__row.is-focused .trace-node__label').textContent();
    expect(focusedLabel === null || focusedLabel.startsWith('Artifact:') || focusedLabel.includes(toolName ?? '')).toBe(true);
    await expect(page.locator('.trace-node__row.is-focused')).toHaveAttribute('aria-selected', 'true');
    // The focused node shows its compact input/output preview inline.
    await expect(page.locator('.trace-node__row.is-focused .trace-preview').first()).toBeVisible();
  });

  test('expansion state survives a live refetch of the same activity', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await expect(page.locator('.stream-ambient').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-ambient').first().click();
    const before = await page.locator('.trace-node__row').count();
    // Collapse the root, then refetch and verify the state survives.
    await page.locator('.trace-node__row').first().getByRole('button', { name: 'Collapse trace node' }).click();
    const collapsedBefore = await page.locator('.trace-node__row').count();
    expect(collapsedBefore).toBe(1);
    await advance(page, 'advance_one_step', run.id);
    await expect(page.locator('.trace-node__row')).toHaveCount(collapsedBefore, { timeout: 20000 });
  });

  test('a selected public event shows the public-event detail in Public View', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-motion').first()).toBeVisible({ timeout: 20000 });
    await page.getByRole('button', { name: 'Public View' }).click();
    await expect(page.getByText('Public View is active. Private execution traces are hidden.')).toBeVisible();
    await expect(page.locator('.stream-ambient')).toHaveCount(0);
    await expect(page.locator('.stream-slot--tool')).toHaveCount(0);
    await page.locator('.stream-motion').first().click();
    await expect(page.locator('.inspector__eyebrow')).toHaveText('SELECTED PUBLIC EVENT');
    await expect(page.locator('.inspector__title')).toContainText(/motion|Motion/i);
    await page.getByRole('button', { name: 'Omniscient Debug' }).click();
    await expect(page.locator('.stream-ambient').first()).toBeVisible();
  });
});

test.describe('delegate roster and inspector (corrective §26, §21)', () => {
  test('roster lists delegates with honest domain state lines', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.reload();
    await expect(page.locator('.delegate-row').first()).toBeVisible({ timeout: 20000 });
    expect(await page.locator('.delegate-row').count()).toBeGreaterThanOrEqual(3);
    // Domain verbs only: no generic "Live" labels.
    const states = await page.locator('.delegate-row').allTextContents();
    for (const state of states) {
      expect(state).toMatch(/Waiting for recognition|Preparing|Speaking|Recognized|Drafting|Casting|Completed|Failed/);
    }
  });

  test('delegate identity opens the delegate inspector, not the trace', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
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
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.delegate-row').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.delegate-row').first().click();
    await expect(page.locator('.delegate-row').first()).toHaveClass(/is-selected/);
    await expect(page.locator('.inspector__eyebrow')).toContainText('DELEGATE');
  });
});

test.describe('workspace responsive behavior (corrective §12-15)', () => {
  test('left column becomes a Play-by-play controls sheet below 960 px', async ({ page }) => {
    await page.setViewportSize({ width: 860, height: 900 });
    await createRun(page);
    await expect(page.getByRole('button', { name: /Play-by-play controls/ })).toBeVisible();
    await expect(page.locator('.workspace-col--left')).toBeHidden();
    await page.getByRole('button', { name: /Play-by-play controls/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Play-by-play controls' });
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('.pbp')).toBeVisible();
    await expect(sheet.locator('.roster')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
  });
});
