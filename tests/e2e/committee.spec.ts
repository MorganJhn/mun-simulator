/** Ensure the first step section is expanded (live runs default-open all
 * steps; completed runs collapse earlier ones). */
async function expandStep1(page: import('@playwright/test').Page): Promise<void> {
  const toggle = page.locator('.stream-step-section').first().getByRole('button', { name: /Collapse step 1|Expand step 1/ });
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
}

import { expect, test } from '@playwright/test';
import { advance, commitUntilPublicEvents, completeRun, createRun } from './helpers.js';

test.describe('committee stream (instructions-v5.md §6-13)', () => {
  test('renders moment steps with summaries; steps collapse and expand', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await expect(page.locator('.stream-step').first()).toBeVisible({ timeout: 20000 });
    const labels = await page.locator('.stream-step__label').allTextContents();
    expect(labels[0]).toBe('STEP 1 · PREPARATION');
    // Step headers carry one concise outcome summary.
    await expect(page.locator('.stream-step__summary').first()).not.toHaveText('');
    // The repeated full-width bands are gone.
    await expect(page.locator('.stream-sub')).toHaveCount(0);
    // Paused runs keep every step visible; collapsing hides its rows.
    const step1Toggle = page.locator('.stream-step-section').first().getByRole('button', { name: /Collapse step 1/ });
    await expect(step1Toggle).toBeVisible();
    await expect(page.locator('.stream-step-section[data-step="1"] .stream-slot').first()).toBeVisible();
    await step1Toggle.click();
    await expect(page.locator('.stream-step-section[data-step="1"] .stream-slot')).toHaveCount(0);
    await page.locator('.stream-step-section').first().getByRole('button', { name: /Expand step 1/ }).click();
    await expect(page.locator('.stream-step-section[data-step="1"] .stream-slot').first()).toBeVisible();
  });

  test('shows the empty state before the first step', async ({ page }) => {
    await createRun(page);
    await expect(page.getByText('No committee events have been committed yet.')).toBeVisible();
    await expect(page.getByText('Start the first step from Play-by-Play Control.')).toBeVisible();
  });

  test('shows a motion moment once the motion window commits and keeps auto-follow live', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.reload();
    await expect(page.locator('.stream-motion').first()).toBeVisible({ timeout: 20000 });
    await expect(page.locator('.moment-card--motion').first()).toBeVisible();
    await expect(page.locator('.stream-motion__text').first()).toContainText(/caucus|motion/i);
  });

  test('motion cards render type-specific fields from the generic motion API', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.reload();
    const card = page.locator('.stream-motion').first();
    await expect(card).toBeVisible({ timeout: 20000 });
    // The card enriches the public event with the v2 motions payload:
    // moderated caucus fields — total and speaker seconds — plus the ruling
    // line for invalid motions (absent here).
    await expect(card.locator('[data-testid="motion-fields"]')).toContainText('Moderated caucus', { timeout: 10000 });
    await expect(card.locator('[data-testid="motion-fields"]')).toContainText('300 s total');
    await expect(card.locator('[data-testid="motion-fields"]')).toContainText('60 s speaker');
    await expect(card.locator('.stream-motion__ruling')).toHaveCount(0);
  });

  test('an invalid motion displays its ruling on the card', async ({ page }) => {
    // Fault injection raises an out-of-bounds moderated motion (60 s/15 s);
    // the card must show the chair's ruling from the generic payload.
    const run = await createRun(page, 'e2e-fault', 'fault_injection');
    await commitUntilPublicEvents(page, run.id);
    await page.reload();
    // The lead delegate's out-of-bounds motion is rejected; its procedural
    // row shows the chair's ruling from the committed event text.
    const card = page.locator('.stream-procedure').filter({ hasText: 'out of order' }).first();
    await expect(card).toBeVisible({ timeout: 30000 });
    await expect(card.locator('.stream-procedure__text')).toContainText(/rules .* out of order/);
  });

  test('the ballot moment references the generic motion payload', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    // The ballot needs the validation and vote steps (motion window closes at
    // step 13; the ballot opens at 15-16).
    for (let index = 0; index < 4; index += 1) await advance(page, 'advance_one_step', run.id);
    await page.reload();
    const card = page.locator('.stream-motion').first();
    await expect(card.locator('[data-testid="motion-fields"]')).toContainText('Moderated caucus', { timeout: 20000 });
    // Ballot rows render after the vote; the passed motion keeps its
    // payload-driven fields (topic text matches the submitted motion).
    const ballot = page.locator('.stream-procedure').filter({ hasText: 'Ballot' }).first();
    await expect(ballot).toBeVisible({ timeout: 20000 });
    await expect(page.locator('.stream-motion__text').first()).toContainText(/Transparency and verification/i);
  });

  test('selects rows backed by an activity and opens the trace', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    // Open the first preparation step to reach its private bundles.
    await expandStep1(page);
    await expect(page.locator('.stream-bundle').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-bundle').first().click();
    await expect(page.locator('.inspector__eyebrow')).toHaveText('SELECTED ACTIVITY TRACE');
    await expect(page.locator('.trace-node__row').first()).toBeVisible();
    await expect(page.locator('.stream-bundle').first()).toHaveClass(/is-selected/);
    // System notices are not selectable.
    const systemCount = await page.locator('.stream-system').count();
    if (systemCount > 0) {
      const selectedBefore = await page.locator('.stream-bundle.is-selected').count();
      await page.locator('.stream-system').first().click();
      expect(await page.locator('.stream-bundle.is-selected').count()).toBe(selectedBefore);
    }
  });

  test('auto-follow jumps to latest and shows an unseen counter', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await expect(page.locator('.stream-step-section').first()).toBeVisible({ timeout: 20000 });
    // (A late SSE catch-up batch can otherwise re-trigger the live-edge
    // auto-scroll and fight the manual scroll position.)
    await page.locator('.committee-stream__follow').click();
    await expect(page.getByText(/Jump to latest/)).toBeVisible({ timeout: 10000 });
    await page.locator('.committee-stream__scroll').evaluate((el) => { el.scrollTop = 0; });
    await advance(page, 'run_to_pause', run.id);
    await expect(page.getByText(/Jump to latest \(\d+\)/)).toBeVisible({ timeout: 20000 });
    await page.getByText(/Jump to latest \(\d+\)/).click();
    await expect(page.getByText(/Jump to latest/)).toBeHidden();
    const scrolled = await page.locator('.committee-stream__scroll').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 40);
    expect(scrolled).toBe(true);
  });
});

test.describe('moment content and density (instructions-v5.md §7-10)', () => {
  test('private work is summarized in operation bundles with facts and local timing', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await expect(page.locator('.stream-step-section').first()).toBeVisible({ timeout: 20000 });
    await expandStep1(page);
    await expect(page.locator('.stream-bundle').first()).toBeVisible();
    // Aggregated semantic facts, not raw tool rows, in the default mode.
    await expect(page.locator('.stream-bundle__facts').first()).not.toHaveText('');
    await expect(page.locator('.stream-tool')).toHaveCount(0);
    // Private/public semantics are encoded locally on the bundle.
    await expect(page.locator('.stream-bundle__private').first()).toHaveText('Private operation');
    await expect(page.locator('.stream-bundle__timing').first()).toContainText(/Executed/);
  });

  test('density control: story hides private work, full detail shows tool calls', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await expect(page.locator('.stream-density')).toBeVisible({ timeout: 20000 });
    await expandStep1(page);
    await expect(page.locator('.stream-bundle').first()).toBeVisible();
    await page.getByRole('button', { name: 'Story', exact: true }).click();
    await expect(page.locator('.stream-bundle')).toHaveCount(0);
    // Story mode keeps the step scaffold; private bundles are gone.
    await expect(page.locator('.stream-step-section').first()).toBeVisible();
    await page.getByRole('button', { name: 'Full detail', exact: true }).click();
    await expect(page.locator('.stream-tool').first()).toBeVisible();
    await page.getByRole('button', { name: 'Story + activity', exact: true }).click();
    await expect(page.locator('.stream-tool')).toHaveCount(0);
    await expect(page.locator('.stream-bundle').first()).toBeVisible();
  });

  test('a completed run opens at the latest substantive step with earlier steps collapsed', async ({ page }) => {
    const run = await createRun(page);
    await completeRun(page, run.id);
    await page.reload();
    await expect(page.locator('.stream-step').first()).toBeVisible({ timeout: 20000 });
    // §audit PERF-15: the stream loads the latest page first — load the
    // remaining pages so the whole committed range is inspectable.
    const loadEarlier = page.getByRole('button', { name: 'Load earlier events' });
    for (let round = 0; round < 10 && (await loadEarlier.isVisible().catch(() => false)); round += 1) {
      await loadEarlier.click();
      await page.waitForTimeout(600);
    }
    const openToggles = page.locator('.stream-step__toggle[aria-expanded="true"]');
    expect(await openToggles.count()).toBe(1);
    const openStep = await openToggles.first().evaluate((el) => Number(el.closest('.stream-step-section')?.getAttribute('data-step')));
    // The open step is the latest substantive one, never the earliest
    // preparation step; every earlier step is collapsed.
    expect(openStep).toBeGreaterThan(1);
    const earlierExpanded = await page.locator(`.stream-step-section[data-step="${openStep - 1}"] .stream-step__toggle`).getAttribute('aria-expanded');
    expect(earlierExpanded).toBe('false');
    // Earlier steps are collapsed but expandable.
    await expandStep1(page);
    await expect(page.locator('.stream-step-section[data-step="1"] .stream-slot').first()).toBeVisible();
  });
});

test.describe('historical view cursor (corrective §33-34, kept)', () => {
  test('selecting a prior-step activity shows the banner; Return live restores the cursor', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-step-section').first()).toBeVisible({ timeout: 20000 });
    await expandStep1(page);
    await expect(page.locator('.stream-bundle').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-bundle').first().click();
    await expect(page.locator('.stream-historical')).toContainText(/Viewing step \d+ · Live run is currently at step \d+/);
    await expect(page.locator('.stream-historical')).toContainText('Return live');
    await expect(page.locator('.inspector__historic')).toHaveText('Historical activity');
    await expect(page.locator('.inspector__meta')).not.toContainText('Running');
    await page.locator('.stream-historical').getByRole('button', { name: 'Return live' }).click();
    await expect(page.locator('.stream-historical')).toHaveCount(0);
    await expect(page.locator('.stream-bundle.is-selected')).toHaveCount(1);
  });

  test('a completed run labels the final step Completed activity with no live timers', async ({ page }) => {
    const run = await createRun(page);
    await completeRun(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-step-section').first()).toBeVisible({ timeout: 20000 });
    const runInfo = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number };
    const openStep = await page.locator('.stream-step__toggle[aria-expanded="true"]').first().evaluate((el) => Number(el.closest('.stream-step-section')?.getAttribute('data-step')));
    // The open step may end with technical-only content (listener batch);
    // walk back to the nearest step with a selectable bundle or floor card.
    let stepNum = Number.NaN;
    for (let candidate = openStep; candidate >= 1; candidate -= 1) {
      const section = page.locator(`.stream-step-section[data-step="${candidate}"]`);
      const toggle = section.getByRole('button', { name: /Collapse step \d+|Expand step \d+/ });
      if (await toggle.count() > 0 && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
      const row = section.locator(
        '.stream-slot--bundle, ' +
        '.stream-slot--event:has(.stream-speech), ' +
        '.stream-slot--event:has(.stream-motion), ' +
        '.stream-slot--event:has(.stream-point)',
      ).last();
      if (await row.count() === 0) continue;
      await row.click();
      const summaryStatus = await page.locator('.inspector__summary-status').textContent();
      stepNum = Number((summaryStatus ?? '').match(/Step (\d+)/)?.[1] ?? NaN);
      break;
    }
    expect(Number.isFinite(stepNum)).toBe(true);
    if (stepNum === runInfo.stepSeq) {
      await expect(page.locator('.stream-historical')).toHaveCount(0);
      await expect(page.locator('.inspector__historic')).toHaveText('Completed activity');
    } else {
      await expect(page.locator('.stream-historical')).toContainText(/Viewing step \d+ of \d+/);
      await expect(page.locator('.inspector__historic')).toHaveText('Historical activity');
    }
    const rosterStates = await page.locator('.delegate-row').allTextContents();
    for (const state of rosterStates) expect(state).toMatch(/Completed|Failed/);
  });
});

test.describe('activity trace inspector (corrective §35-42, kept)', () => {
  test('builds a nested tree with trigger, context, reasoning, tools and output', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expandStep1(page);
    await expect(page.locator('.stream-bundle').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-bundle').first().click();
    await expect(page.locator('.trace-node__row').first()).toBeVisible();
    const labels = await page.locator('.trace-node__label').allTextContents();
    expect(labels[0]).toMatch(/^Root:/);
    expect(labels.some((label) => label.startsWith('Trigger:'))).toBe(true);
    expect(labels.some((label) => label.startsWith('Context'))).toBe(true);
    // The invocation node (Context) collapses by default; expand it to reveal
    // the nested tool/artifact/reasoning rows (§9, §41).
    await page.locator('.trace-node__row', { hasText: 'Context read / state inspection' }).getByRole('button', { name: 'Expand trace node' }).click();
    const nestedLabels = await page.locator('.trace-node__label').allTextContents();
    expect(nestedLabels.some((label) => /Artifact|Tool:/i.test(label))).toBe(true);
    // §9: the mock emits no reasoning — the honest absence row is the label,
    // never a fabricated success row.
    expect(nestedLabels.some((label) => label === 'No structured reasoning was provided by the model.')).toBe(true);
    await expect(page.getByText('No structured reasoning trace was recorded.')).toBeVisible();
    expect(await page.locator('.trace-node__row .trace-line--v').count()).toBeGreaterThan(0);
    expect(await page.locator('.trace-node__row').first().getAttribute('aria-level')).not.toBeNull();
    await expect(page.locator('.trace-tree')).toHaveAttribute('role', 'tree');
    await expect(page.locator('.trace-node__row').first()).toHaveAttribute('role', 'treeitem');
  });

  test('a tool Inspect click auto-expands and focuses the matching trace node', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expandStep1(page);
    await page.locator('.stream-density__btn', { hasText: 'Full detail' }).click();
    await expect(page.locator('.stream-slot--tool').first()).toBeVisible({ timeout: 20000 });
    const toolName = await page.locator('.stream-slot--tool .stream-tool__name').first().textContent();
    await page.locator('.stream-slot--tool').first().getByRole('button', { name: 'Inspect' }).click();
    await expect(page.locator('.trace-node__row.is-focused')).toBeVisible({ timeout: 10000 });
    const focusedLabel = await page.locator('.trace-node__row.is-focused .trace-node__label').textContent();
    expect(focusedLabel === null || focusedLabel.startsWith('Artifact:') || focusedLabel.includes(toolName ?? '')).toBe(true);
    await expect(page.locator('.trace-node__row.is-focused')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.trace-node__row.is-focused .trace-preview').first()).toBeVisible();
  });

  test('expansion state survives a live refetch of the same activity', async ({ page }) => {
    const run = await createRun(page);
    await advance(page, 'run_to_pause', run.id);
    await page.reload();
    await expandStep1(page);
    await expect(page.locator('.stream-bundle').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-bundle').first().click();
    const before = await page.locator('.trace-node__row').count();
    await page.locator('.trace-node__row').first().getByRole('button', { name: 'Collapse trace node' }).click();
    const collapsedBefore = await page.locator('.trace-node__row').count();
    expect(collapsedBefore).toBe(1);
    await advance(page, 'advance_one_step', run.id);
    await expect(page.locator('.trace-node__row')).toHaveCount(collapsedBefore, { timeout: 20000 });
  });
});

test.describe('delegate roster and inspector (corrective §26, §21, kept)', () => {
  test('roster lists delegates with honest domain state lines', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await page.reload();
    await expect(page.locator('.delegate-row').first()).toBeVisible({ timeout: 20000 });
    expect(await page.locator('.delegate-row').count()).toBeGreaterThanOrEqual(3);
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
    await expandStep1(page);
    await expect(page.locator('.stream-bundle .delegate-identity').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-bundle .delegate-identity').first().click();
    await expect(page.locator('.inspector__country').first()).toBeVisible();
    await expect(page.locator('.stream-bundle.is-selected')).toHaveCount(0);
    await expect(page.getByText('Identity and state')).toBeVisible();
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

test.describe('workspace responsive behavior (corrective §12-15, kept)', () => {
  test('left column becomes a Workspace controls sheet below 960 px', async ({ page }) => {
    await page.setViewportSize({ width: 860, height: 900 });
    await createRun(page);
    // The rail hides; the shared workspace-header trigger is the only entry.
    await expect(page.getByRole('button', { name: 'Open workspace controls' })).toBeVisible();
    await expect(page.locator('.workspace-col--left')).toBeHidden();
    await page.getByRole('button', { name: 'Open workspace controls' }).click();
    const sheet = page.getByRole('dialog', { name: 'Workspace controls' });
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('.pbp')).toBeVisible();
    await expect(sheet.locator('.roster')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
  });
});
