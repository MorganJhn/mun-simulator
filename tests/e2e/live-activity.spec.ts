import { test, expect } from '@playwright/test';
import { createRun, openConference } from './helpers.js';

/**
 * §20.2 live activity before commit: activity starts → the live row renders
 * with its running state while the step is NOT yet committed → the same row
 * transitions to completed → the step commits after. The e2e API boots with
 * MUN_E2E_HOLD_SEED=hold-e2e (playwright.config), so the deterministic mock
 * holds the first call of every activity in this run for 4s — no other run
 * is affected.
 *
 * Post-redesign the proceedings stream renders only on the conference
 * surface, so the test first drives the held run out of preparation (each
 * delegate's first preparation step is held once — bounded, not per-step)
 * and observes the in-flight step on the conference stream.
 */
test('a running activity renders live before its step commits, then the same rows settle (§20.2)', async ({ page }) => {
  const run = await createRun(page, 'hold-e2e');
  await openConference(page, run.id);
  await page.reload();
  await expect(page.locator('.stream-step-section').first()).toBeVisible({ timeout: 20000 });

  // Fire the command WITHOUT awaiting: the hold keeps the next step
  // uncommitted while the request is in flight.
  const commandId = `e2e-live-${Date.now()}-${Math.random()}`;
  const commandPromise = page.request.post(`/api/v1/runs/${run.id}/commands`, {
    headers: { 'Idempotency-Key': commandId, Authorization: 'Bearer e2e-operator-token' },
    data: { commandId, type: 'advance_one_step' },
  });

  // In-flight: the activity rows render with their live running state.
  await expect(page.locator('.stream-bundle__dots').first()).toBeVisible({ timeout: 15000 });
  expect(await page.locator('.stream-bundle__text.is-running').count()).toBeGreaterThan(0);
  const keysDuring = await page.locator('.stream-bundle').evaluateAll((els) => els.map((el) => el.closest('[data-row-key]')?.getAttribute('data-row-key') ?? ''));
  expect(keysDuring.length).toBeGreaterThan(0);

  // The step has NOT committed yet — stepSeq unchanged.
  const during = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number };

  // The command resolves only after the step commits; the SAME rows then
  // settle (no live dots, no duplicates — the running rows become the
  // committed rows) and the committed step section exists. Tool rows render
  // settled — no running spinner remains.
  await commandPromise;
  await expect(page.locator('.stream-bundle__dots')).toHaveCount(0, { timeout: 20000 });
  await expect(page.locator(`.stream-step-section[data-step="${during.stepSeq + 1}"]`)).toBeVisible({ timeout: 10000 });
  await expect(page.locator('.stream-bundle__status--completed').first()).toBeVisible({ timeout: 10000 });
  await expect(page.locator('.stream-tool__spinner')).toHaveCount(0, { timeout: 10000 });
  const keysAfter = await page.locator('.stream-bundle').evaluateAll((els) => els.map((el) => el.closest('[data-row-key]')?.getAttribute('data-row-key') ?? ''));
  for (const key of keysDuring) expect(keysAfter).toContain(key);
  expect(new Set(keysAfter).size).toBe(keysAfter.length);
  const after = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { stepSeq: number };
  expect(after.stepSeq).toBe(during.stepSeq + 1);
});
