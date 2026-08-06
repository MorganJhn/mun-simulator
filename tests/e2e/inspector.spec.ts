/**
 * Addendum §19.6: inspector and historical-state correctness.
 *
 * One shared ViewCursor drives every historical consumer: stream position,
 * procedural-state query, activity classification, selected step, delegate
 * inspector, control enablement, and transcript cursor.
 */
import { expect, test, type Page } from '@playwright/test';
import { createRun } from './helpers.js';

// e2e.ts sets this token for the API server; private diagnostics require it.
const E2E_OPERATOR_TOKEN = 'e2e-operator-token';
const VIEW = { 'X-MUN-View': 'omniscient', Authorization: `Bearer ${E2E_OPERATOR_TOKEN}` };

async function playNext(page: Page, runId: string): Promise<void> {
  const commandId = `e2e-play-next-${Date.now()}-${Math.random()}`;
  const response = await page.request.post(`/api/v2/runs/${runId}/control`, {
    headers: { 'Idempotency-Key': commandId, ...VIEW },
    data: { action: 'play_next' },
  });
  expect(response.status()).toBe(202);
  await page.waitForTimeout(600);
}

/** Drive a paused run to a step count, returning the paused run view. */
async function runTo(page: Page, runId: string, steps: number): Promise<{ stepSeq: number }> {
  let current = (await (await page.request.get(`/api/v1/runs/${runId}`)).json()) as { stepSeq: number };
  for (let guard = 0; guard < 40 && current.stepSeq < steps; guard += 1) {
    await playNext(page, runId);
    current = (await (await page.request.get(`/api/v1/runs/${runId}`)).json()) as { stepSeq: number };
  }
  return current;
}

/** Find the first committed step whose v2 detail carries a random draw. */
async function findDrawStep(page: Page, runId: string): Promise<{ stepId: string; stepSeq: number; purpose: string; result: string } | undefined> {
  const steps = (await (await page.request.get(`/api/v1/runs/${runId}/steps`, { headers: VIEW })).json()) as Array<{ id: string; stepSeq: number }>;
  for (const step of steps) {
    const detail = (await (await page.request.get(`/api/v2/runs/${runId}/steps/${step.id}`, { headers: VIEW })).json()) as { randomDraws: Array<{ purpose: string; result: string }> };
    if (detail.randomDraws.length > 0) return { stepId: step.id, stepSeq: step.stepSeq, purpose: detail.randomDraws[0]!.purpose, result: detail.randomDraws[0]!.result };
  }
  return undefined;
}

async function expandStep(page: Page, step: number): Promise<void> {
  const section = page.locator(`.stream-step-section[data-step="${step}"]`);
  const toggle = section.getByRole('button', { name: new RegExp(`Collapse step ${step}|Expand step ${step}`) });
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
}

test.describe('inspector and historical-state correctness (addendum §19.6)', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
  });

  test('step inspector shows the correct actor and activity type (§19.6.1)', async ({ page }) => {
    const run = await createRun(page, 'inspector-actor');
    await runTo(page, run.id, 4);
    await page.reload();
    await page.locator('.stream-step-section[data-step="1"]').getByRole('button', { name: 'Inspect step 1' }).click();
    await expect(page.locator('.inspector__eyebrow')).toHaveText('COMMITTED STEP');
    await expect(page.locator('.inspector__title')).toHaveText('Step 1');
    // The activities list pairs an actor (delegate country) with an activity type.
    await expect(page.locator('.inspector__list-row').first()).toBeVisible();
    const label = await page.locator('.inspector__list-row').first().locator('.inspector__list-label').textContent();
    const type = await page.locator('.inspector__list-row').first().locator('.inspector__list-text').textContent();
    expect(label?.trim().length ?? 0).toBeGreaterThan(0);
    expect(type?.match(/^[a-z_]+$/)).not.toBeNull();
  });

  test('random draw result renders as parsed fields, never result_json (§19.3/§19.6.2)', async ({ page }) => {
    const run = await createRun(page, 'inspector-draw');
    // Drive until a step with a recorded draw exists (caucus speaker selection).
    let draw: { stepId: string; stepSeq: number; purpose: string; result: string } | undefined;
    for (let guard = 0; guard < 30 && draw === undefined; guard += 1) {
      await playNext(page, run.id);
      draw = await findDrawStep(page, run.id);
    }
    expect(draw).toBeDefined();
    await page.reload();
    await page.locator(`.stream-step-section[data-step="${draw!.stepSeq}"]`).getByRole('button', { name: `Inspect step ${draw!.stepSeq}` }).click();
    const section = page.locator('.inspector__section', { hasText: 'Random draws' });
    await expect(section).toBeVisible();
    await expect(section.locator('.inspector__list-label')).toHaveText(draw!.purpose);
    await expect(section.locator('.inspector__list-text')).toHaveText(draw!.result);
  });

  test('selecting an old activity updates the procedural state to that step (§19.6.3)', async ({ page }) => {
    const run = await createRun(page, 'inspector-history');
    await runTo(page, run.id, 3);
    await page.reload();
    await expandStep(page, 1);
    await expect(page.locator('.stream-bundle').first()).toBeVisible({ timeout: 20000 });
    const stateAtStep = page.waitForResponse((response) => response.url().includes(`/api/v1/runs/${run.id}/state?stepSeq=1`) && response.status() === 200);
    await page.locator('.stream-bundle').first().click();
    await stateAtStep;
    // The shared cursor drives the historical banner too.
    await expect(page.locator('.stream-historical__text')).toContainText('Viewing step 1');
  });

  test('delegate memory reflects the selected historical step (§19.5/§19.6.4)', async ({ page }) => {
    const run = await createRun(page, 'inspector-memory');
    await runTo(page, run.id, 3);
    await page.reload();
    await expandStep(page, 1);
    await expect(page.locator('.stream-bundle').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-bundle').first().click();
    await expect(page.locator('.stream-historical__text')).toContainText('Viewing step 1');
    // Opening a delegate while historical bounds the memory query to step 1.
    const bounded = page.waitForResponse((response) => response.url().includes('/debug?stepSeq=1') && response.status() === 200);
    await page.locator('.delegate-row').first().click();
    const boundedResponse = await bounded;
    expect(boundedResponse.ok()).toBe(true);
    // API-level privacy: the memory at step 1 never exceeds the live revision.
    const delegateId = (await (await page.request.get(`/api/v1/runs/${run.id}/delegates`, { headers: VIEW })).json())[0].id as string;
    const live = (await (await page.request.get(`/api/v1/runs/${run.id}/delegates/${delegateId}/debug`, { headers: VIEW })).json()) as { research: { revision: number } };
    const atStep = (await (await page.request.get(`/api/v1/runs/${run.id}/delegates/${delegateId}/debug?stepSeq=1`, { headers: VIEW })).json()) as { research: { revision: number } };
    expect(atStep.research.revision).toBeLessThanOrEqual(live.research.revision);
  });

  test('returning live restores the current state and re-enables controls (§19.6.5)', async ({ page }) => {
    const run = await createRun(page, 'inspector-return');
    await runTo(page, run.id, 3);
    await page.reload();
    await expandStep(page, 1);
    await expect(page.locator('.stream-bundle').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-bundle').first().click();
    await expect(page.locator('.stream-historical__text')).toContainText('Viewing step 1');
    // §19.6.5: returning live restores the current view — the banner leaves
    // and the controls re-enable (the state query reverts to the live key,
    // served from the same single cursor).
    await page.getByRole('button', { name: 'Return live' }).click();
    await expect(page.locator('.stream-historical__text')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Run next step' })).toBeEnabled();
  });

  test('controls remain disabled while viewing history (§19.6.6)', async ({ page }) => {
    const run = await createRun(page, 'inspector-disabled');
    await runTo(page, run.id, 3);
    await page.reload();
    await expandStep(page, 1);
    await expect(page.locator('.stream-bundle').first()).toBeVisible({ timeout: 20000 });
    await page.locator('.stream-bundle').first().click();
    await expect(page.locator('.stream-historical__text')).toContainText('Viewing step 1');
    await expect(page.getByRole('button', { name: 'Run next step' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Auto-run' })).toBeDisabled();
    // Returning live re-enables execution controls.
    await page.getByRole('button', { name: 'Return live' }).click();
    await expect(page.getByRole('button', { name: 'Run next step' })).toBeEnabled();
  });
});
