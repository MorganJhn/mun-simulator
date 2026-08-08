import { test, expect } from '@playwright/test';
import { createRun } from './helpers.js';

/**
 * §20.2 live activity before commit: activity starts → the live row renders
 * with its running state while the step is NOT yet committed → the same row
 * transitions to completed → the step commits after. The e2e API boots with
 * MUN_E2E_HOLD_SEED=hold-e2e (playwright.config), so the deterministic mock
 * holds the first call of every activity in this run for 4s — no other run
 * is affected.
 */
test('a running activity renders live before its step commits, then the same rows settle (§20.2)', async ({ page }) => {
  const run = await createRun(page, 'hold-e2e');
  await expect(page.locator('.pbp__value').first()).toHaveText('No step committed yet');

  // Fire the command WITHOUT awaiting: the hold keeps step 1 uncommitted
  // while the request is in flight.
  const commandId = `e2e-live-${Date.now()}-${Math.random()}`;
  const commandPromise = page.request.post(`/api/v1/runs/${run.id}/commands`, {
    headers: { 'Idempotency-Key': commandId, Authorization: 'Bearer e2e-operator-token' },
    data: { commandId, type: 'advance_one_step' },
  });

  // In-flight: the activity rows render with their live running state.
  await expect(page.locator('.stream-bundle__dots').first()).toBeVisible({ timeout: 15000 });
  expect(await page.locator('.stream-bundle__text.is-running').count()).toBeGreaterThan(0);
  const rowsDuring = await page.locator('.stream-bundle').count();
  expect(rowsDuring).toBeGreaterThan(0);

  // The step has NOT committed yet — stepSeq unchanged.
  const during = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number };
  expect(during.stepSeq).toBe(0);

  // The command resolves only after the step commits; the same rows then
  // settle (no live dots, no duplicates) and the committed step section
  // exists. (The persisted run status stays paused for play_next by design
  // — the UI command path refreshes the panel on its own response; the
  // §20.2 subject is the live stream.)
  await commandPromise;
  await expect(page.locator('.stream-bundle__dots')).toHaveCount(0, { timeout: 20000 });
  await expect(page.locator('.stream-step-section[data-step="1"]')).toBeVisible({ timeout: 10000 });
  await expect(page.locator('.stream-bundle__status--completed').first()).toBeVisible({ timeout: 10000 });
  const after = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number };
  expect(after.stepSeq).toBe(1);
  expect(await page.locator('.stream-bundle').count()).toBe(rowsDuring);
});
