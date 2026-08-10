import { expect, test } from '@playwright/test';
import { advance, apiGet, commitUntilPublicEvents, completeRun, createRun, openConference } from './helpers.js';

// The app was redesigned around two surfaces: the preparation desk
// (new-run landing) and the conference room (proceedings stream). Creation
// lands on #preparation; the stream only renders once the run leaves
// preparation. openConference() drives the run out of preparation and
// switches to the conference surface.

test.describe('committee stream (instructions-v5.md §6-13)', () => {
  test('renders committed steps with phase labels and outcome content', async ({ page }) => {
    const run = await createRun(page);
    await openConference(page, run.id);
    await page.reload();
    await expect(page.locator('.stream-step').first()).toBeVisible({ timeout: 20000 });
    // Step headers carry the phase label, not the old STEP N · PHASE band.
    const labels = await page.locator('.stream-step__label').allTextContents();
    expect(labels[0]).toBe('Research continues');
    // Step separators carry the phase context for assistive tech.
    await expect(page.locator('.stream-step').first()).toHaveAttribute('aria-label', /Preparation:/);
    // Steps render their committed rows.
    await expect(page.locator('.stream-step-section[data-step="1"] .stream-slot').first()).toBeVisible();
    // The repeated full-width bands are gone.
    await expect(page.locator('.stream-sub')).toHaveCount(0);
  });

  test('shows the empty state on the preparation desk before the first turn', async ({ page }) => {
    await createRun(page);
    await expect(page.getByText('Waiting for the first preparation turn.').first()).toBeVisible();
    await expect(page.getByText('Conference locked')).toBeVisible();
  });

  test('shows a motion moment once the motion window commits', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await openConference(page, run.id);
    await page.reload();
    await expect(page.locator('.stream-motion').first()).toBeVisible({ timeout: 20000 });
    await expect(page.locator('.stream-motion__text').first()).toContainText(/caucus|motion/i);
  });

  test('motion cards render type-specific fields from the generic motion API', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await openConference(page, run.id);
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
    await openConference(page, run.id);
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
    await openConference(page, run.id);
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
    await openConference(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-bundle').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-bundle').first().click();
    // The activity inspector opens in resources mode with the summary.
    await expect(page.locator('.inspector__eyebrow')).toHaveText('Selected activity');
    await expect(page.locator('.stream-bundle').first()).toHaveClass(/is-selected/);
    // The trace view is a tab in the activity inspector; the tabs only render
    // once the activity shell has loaded. The embedded trace repeats no
    // header — the tree itself is the marker.
    await expect(page.locator('.activity-context__tabs')).toBeVisible();
    await page.getByRole('button', { name: 'Trace', exact: true }).click();
    await expect(page.locator('.trace-tree')).toBeVisible();
    await expect(page.locator('.trace-node__row').first()).toBeVisible();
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
    await openConference(page, run.id);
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

test.describe('moment content (instructions-v5.md §7-10)', () => {
  test('private work is summarized in operation bundles with facts and local timing', async ({ page }) => {
    const run = await createRun(page);
    await openConference(page, run.id);
    await page.reload();
    await expect(page.locator('.stream-step-section').first()).toBeVisible({ timeout: 20000 });
    await expect(page.locator('.stream-bundle').first()).toBeVisible();
    // Aggregated semantic facts, not raw tool rows, in the default mode.
    await expect(page.locator('.stream-bundle__text').first()).not.toHaveText('');
    await expect(page.locator('.stream-bundle__timing').first()).toContainText(/Executed/);
    if (await page.locator('.stream-bundle__facts').count() > 0) {
      await expect(page.locator('.stream-bundle__facts').first()).not.toHaveText('');
    }
  });

  test('a completed run renders every committed step through the final completion step', async ({ page }) => {
    const run = await createRun(page);
    await completeRun(page, run.id);
    await openConference(page, run.id);
    await page.reload();
    await expect(page.locator('.stream-step').first()).toBeVisible({ timeout: 20000 });
    const runInfo = (await apiGet<{ stepSeq: number }>(page, `/api/v1/runs/${run.id}`));
    // §35: NO automatic history walk — the completed run initially renders
    // only the live page. Drain the explicit "Load earlier" affordance until
    // it disappears, then every committed step must render.
    const loadEarlier = page.getByRole('button', { name: /Load earlier/i });
    for (let guard = 0; guard < 40 && (await loadEarlier.count()) > 0; guard += 1) {
      await loadEarlier.first().click();
      // Wait until the button is re-enabled (another page available) or
      // GONE (the stream drained) — the final click may do either.
      await expect
        .poll(async () => (await loadEarlier.count()) === 0 || !(await loadEarlier.first().isDisabled()), { timeout: 10000 })
        .toBe(true);
    }
    await expect(loadEarlier).toHaveCount(0);
    // Every committed step renders; nothing is collapsed by default and the
    // final step carries the completion phase label.
    await expect(page.locator('.stream-step-section')).toHaveCount(runInfo.stepSeq);
    const lastLabel = await page.locator('.stream-step__label').last().textContent();
    expect(lastLabel).toMatch(/Conference complete|Committee closed/);
  });
});

test.describe('historical view cursor (corrective §33-34, kept)', () => {
  test('selecting a prior-step activity shows the banner; Return live restores the cursor', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await openConference(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-step-section').first()).toBeVisible({ timeout: 20000 });
    // The proceedings cursor moves when a prior step is selected (clicking a
    // bundle no longer moves the cursor — only the step does).
    await page.locator('.stream-step-section[data-step="1"] .stream-step').click();
    await expect(page.locator('.stream-historical')).toContainText(/Viewing step \d+ · Live run is currently at step \d+/);
    await expect(page.locator('.stream-historical')).toContainText('Return live');
    // Activities inspected inside the historical snapshot are labeled
    // historical and carry no live timers.
    await expect(page.locator('.stream-step-section[data-step="1"] .stream-bundle').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-step-section[data-step="1"] .stream-bundle').first().click();
    await expect(page.locator('.inspector__historic')).toHaveText('Historical activity');
    await expect(page.locator('.inspector__summary-status')).not.toContainText('Running');
    await page.locator('.stream-historical').getByRole('button', { name: 'Return live' }).click();
    await expect(page.locator('.stream-historical')).toHaveCount(0);
    await expect(page.locator('.stream-bundle.is-selected')).toHaveCount(1);
  });

  test('a completed run labels the final step Completed activity with no live timers', async ({ page }) => {
    const run = await createRun(page);
    await completeRun(page, run.id);
    await openConference(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-step-section').first()).toBeVisible({ timeout: 20000 });
    // The last committed step has a selectable floor card or bundle.
    const lastSection = page.locator('.stream-step-section').last();
    const row = lastSection.locator('.stream-slot--bundle, .stream-motion, .stream-speech, .stream-procedure').last();
    await expect(row.first()).toBeVisible({ timeout: 20000 });
    await row.click();
    await expect(page.locator('.stream-historical')).toHaveCount(0);
    await expect(page.locator('.inspector__historic')).toHaveText('Completed activity');
    const rosterStates = await page.locator('.delegate-row').allTextContents();
    for (const state of rosterStates) expect(state).toMatch(/Completed|Failed/);
  });
});

test.describe('activity trace inspector (corrective §35-42, kept)', () => {
  test('builds a nested tree with trigger, context, reasoning, tools and output', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await openConference(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-bundle').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-bundle').first().click();
    await expect(page.locator('.activity-context__tabs')).toBeVisible();
    await page.getByRole('button', { name: 'Trace', exact: true }).click();
    await expect(page.locator('.trace-node__row').first()).toBeVisible();
    const labels = await page.locator('.trace-node__label').allTextContents();
    expect(labels[0]).toMatch(/^Root:/);
    expect(labels.some((label) => label.startsWith('Triggered by'))).toBe(true);
    expect(labels.some((label) => label.startsWith('Context'))).toBe(true);
    // The invocation node (Context) collapses by default; expand it to reveal
    // the nested tool/artifact/reasoning rows (§9, §41).
    await page.locator('.trace-node__row', { hasText: 'Context read / state inspection' }).getByRole('button', { name: 'Expand trace node' }).click();
    const nestedLabels = await page.locator('.trace-node__label').allTextContents();
    expect(nestedLabels.some((label) => /Model response|^Result from|Action completed|Considers the next move/i.test(label))).toBe(true);
    // §9: the mock emits no reasoning — the honest absence row is the label,
    // never a fabricated success row.
    expect(nestedLabels.some((label) => label === 'No structured reasoning was provided by the model.')).toBe(true);
    await expect(page.getByText('No structured reasoning trace was recorded.')).toBeVisible();
    expect(await page.locator('.trace-node__row .trace-line--v').count()).toBeGreaterThan(0);
    expect(await page.locator('.trace-node__row').first().getAttribute('aria-level')).not.toBeNull();
    await expect(page.locator('.trace-tree')).toHaveAttribute('role', 'tree');
    await expect(page.locator('.trace-node__row').first()).toHaveAttribute('role', 'treeitem');
  });

  test('a tool row click auto-expands and focuses the matching trace node', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await openConference(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-slot--tool').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-slot--tool').first().click();
    // The tool click selects the activity with the tool call focused; the
    // trace view is a tab in the activity inspector.
    await expect(page.locator('.activity-context__tabs')).toBeVisible();
    await page.getByRole('button', { name: 'Trace', exact: true }).click();
    await expect(page.locator('.trace-node__row.is-focused')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('.trace-node__row.is-focused')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.trace-node__row.is-focused .trace-preview').first()).toBeVisible();
  });

  test('expansion state survives a live refetch of the same activity', async ({ page }) => {
    const run = await createRun(page);
    await commitUntilPublicEvents(page, run.id);
    await openConference(page, run.id);
    await page.reload();
    await expect(page.locator('.stream-bundle').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-bundle').first().click();
    await expect(page.locator('.activity-context__tabs')).toBeVisible();
    await page.getByRole('button', { name: 'Trace', exact: true }).click();
    await expect(page.locator('.trace-node__row').first()).toBeVisible();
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
    await openConference(page, run.id);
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
    await commitUntilPublicEvents(page, run.id);
    await openConference(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.stream-bundle .delegate-identity').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-bundle .delegate-identity').first().click();
    await expect(page.getByLabel(/delegate panel$/).first()).toBeVisible();
    await expect(page.locator('.delegate-panel__identity h3').first()).toBeVisible();
    await expect(page.locator('.inspector__eyebrow')).toHaveText('Delegate record');
    await expect(page.locator('.stream-bundle.is-selected')).toHaveCount(0);
    // The delegate panel exposes its own sections, not the activity trace.
    await expect(page.getByLabel('Delegate information sections')).toBeVisible();
  });

  test('a roster row selects the delegate', async ({ page }) => {
    const run = await createRun(page);
    await openConference(page, run.id);
    await page.reload();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await expect(page.locator('.delegate-row').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.delegate-row').first().click();
    await expect(page.locator('.delegate-row').first()).toHaveClass(/is-selected/);
    await expect(page.locator('.inspector__eyebrow')).toHaveText('Delegate record');
  });
});

test.describe('workspace responsive behavior (corrective §12-15, kept)', () => {
  test('left column becomes a Workspace controls sheet below 960 px', async ({ page }) => {
    const run = await createRun(page);
    await openConference(page, run.id);
    await page.setViewportSize({ width: 860, height: 900 });
    await page.reload();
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
