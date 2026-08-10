/**
 * Corrective revision C (§4.7): during MANUAL execution (play_next) the run
 * status is runtime lifecycle, not mode — the Run details header, the
 * context bar and the Play-by-Play panel must AGREE that the run is running
 * while the manual attempt executes, and all must settle to paused at the
 * checkpoint.
 *
 * Before the revision the coordinator suppressed run status transitions for
 * manual mode: the header stayed PAUSED while an authoritative attempt was
 * executing. This spec pins the agreement end-to-end over the real UI.
 *
 * The run is seeded 'hold-e2e' (playwright.config boots the e2e API with
 * MUN_E2E_HOLD_SEED=hold-e2e): the deterministic mock holds the first call
 * of every activity for 4s, giving the in-flight window a deterministic
 * duration long enough for the SSE → refetch → render chain.
 */
import { expect, test } from '@playwright/test';
import { apiGet, createRun, openConference } from './helpers.js';

test('manual step shows Running in the header AND Play-by-Play while it executes, then Paused on settle (§post-remediation Revision C)', async ({ page }) => {
  const run = await createRun(page, 'hold-e2e');
  await openConference(page, run.id);
  await page.reload();
  await expect(page.locator('.stream-step').first()).toBeVisible({ timeout: 20000 });

  const headerStatus = page.locator('.header-status');
  const contextBar = page.locator('.app-context-bar__state');
  const pbpStatus = page.locator('.pbp__block--current .pbp__status .status-ind__label');
  const stopNow = page.getByRole('button', { name: 'Stop now' });
  await expect(headerStatus).toHaveText('PAUSED', { timeout: 20000 });
  await expect(contextBar).toContainText('Paused');
  await expect(pbpStatus).toHaveText('Paused');

  const stepBefore = (await apiGet<{ stepSeq: number }>(page, `/api/v1/runs/${run.id}`)).stepSeq;
  // Manual execution: exactly one next step (play_next). The hold keeps the
  // attempt in flight for ~4s, so the running window is observable.
  await page.getByRole('button', { name: 'Run next step' }).click();

  // THE revision C agreement: while the attempt is in flight EVERY surface
  // renders running (header/context bar derive from runs.status; Play-by-Play
  // derives the same status through deriveLifecycleState) and the stop
  // control is enabled by the running lifecycle.
  await expect(headerStatus).toHaveText('LIVE RUN', { timeout: 20000 });
  await expect(contextBar).toContainText('Live');
  await expect(pbpStatus).toHaveText('Running');
  await expect(stopNow).toBeEnabled();

  // The checkpoint: every surface settles to paused; exactly one step
  // committed; the API agrees.
  await expect(headerStatus).toHaveText('PAUSED', { timeout: 20000 });
  await expect(contextBar).toContainText('Paused');
  await expect(pbpStatus).toHaveText('Paused');
  const after = await apiGet<{ status: string; stepSeq: number }>(page, `/api/v1/runs/${run.id}`);
  expect(after.status).toBe('paused');
  expect(after.stepSeq).toBe(stepBefore + 1);
});
