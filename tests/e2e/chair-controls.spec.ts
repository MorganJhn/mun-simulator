/**
 * Phase 7 production-bundle e2e: procedural Chair control through the UI.
 *
 * The Chair panel is server-driven (capabilities never inferred client-side):
 * the operator opens an unmoderated caucus by order of the Chair, closes the
 * active session, and adjourns the committee — each as an accepted chair
 * command executed as a normal committed resolution. The session status
 * header and the document inspector reflect committed state.
 *
 * The redesigned app hosts the Chair sheet on the CONFERENCE surface: the
 * run must leave preparation first (openConference), then the rail trigger
 * ("Chair actions") opens the sheet with the server-provided panel.
 */
import { expect, test, type Page } from '@playwright/test';
import { advance, openConference } from './helpers.js';

const OPERATOR_HEADERS = { 'X-MUN-View': 'omniscient', Authorization: 'Bearer e2e-operator-token' };

/** Create a run via the sheet with an explicit scenario (the helpers'
 *  createRun keeps the sheet default). */
async function createRunForScenario(page: Page, scenarioId: string, seed: string, mockProfile: 'happy_path' | 'no_action' | 'fault_injection'): Promise<{ id: string; seed: string }> {
  await page.goto('/#runs');
  await page.getByRole('button', { name: 'Create run' }).first().click();
  const sheet = page.getByRole('dialog', { name: 'Create run' });
  await expect(sheet).toBeVisible();
  await sheet.getByRole('combobox', { name: 'Scenario' }).selectOption(scenarioId);
  await sheet.getByRole('textbox', { name: 'Seed' }).fill(seed);
  if (mockProfile !== 'happy_path') {
    await sheet.getByRole('radio', { name: mockProfile === 'fault_injection' ? 'Fault injection' : 'No action' }).check();
  }
  const created = page.waitForResponse((response) => response.url().endsWith('/api/v1/runs') && response.request().method() === 'POST' && response.status() === 201);
  await sheet.getByRole('button', { name: 'Create run' }).click();
  const response = await created;
  expect(response.ok()).toBe(true);
  await expect(page).toHaveURL(/#preparation$/);
  return response.json() as Promise<{ id: string; seed: string }>;
}

async function phaseOf(page: Page, id: string): Promise<string> {
  const run = (await (await page.request.get(`/api/v1/runs/${id}`)).json()) as { phase: string };
  return run.phase;
}

test.describe('phase 7 procedural chair control', () => {
  test('opens a caucus by Chair order, closes it, and adjourns the committee', async ({ page }) => {
    // The motion-matrix scenario with a no-action mock keeps the floor idle
    // so every procedural change comes from the Chair's orders alone.
    const run = await createRunForScenario(page, 'motion-matrix', 'chair-e2e', 'no_action');
    await openConference(page, run.id);
    // The chair's caucus order is only available while the run sits in the
    // motion window with no active session; run_to_pause skips past that
    // phase to the first pause boundary, so walk single steps to it.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const runView = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { phase: string };
      if (runView.phase === 'motion_window') break;
      await advance(page, 'advance_one_step', run.id);
      await page.waitForTimeout(400);
    }
    await page.reload();

    // The rail exposes one trigger; the sheet hosts the server-driven panel
    // and stays open across commands (capabilities refresh on SSE).
    await page.locator('.chair-trigger__button').click();
    const panel = page.locator('.chair-panel');
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('button', { name: /Open unmoderated caucus/ })).toBeVisible();

    // Open a caucus from the panel (the panel submits the command itself).
    await panel.getByRole('button', { name: /Open unmoderated caucus/ }).click();
    await panel.getByLabel('Purpose').fill('Draft the verification annex');
    await panel.getByLabel('Duration (seconds)').fill('300');
    await panel.getByRole('button', { name: /Submit order/ }).click();
    await expect(panel.locator('.chair-panel__notice--ok')).toBeVisible({ timeout: 10_000 });

    // The engine executes the command on the next advance.
    await advance(page, 'advance_one_step', run.id);
    await expect(phaseOf(page, run.id)).resolves.toBe('session_execution');
    await expect(page.locator('.session-bar')).toContainText('Unmoderated caucus');

    // Adjournment while the session is live force-closes it (§remediation
    // 9.6: the caucus teardown runs first) and completes the run. A
    // no-action mock has nothing left after the caucus, so a standalone
    // 'Close active session' would end the run before the Chair can
    // adjourn — the adjourn order is the single closing act here.
    const adjourn = panel.getByRole('button', { name: /Adjourn committee/ });
    await expect(adjourn).toBeEnabled();
    await adjourn.click();
    await panel.getByLabel('Reason').fill('The agenda is exhausted.');
    await panel.getByRole('button', { name: /Submit order/ }).click();
    await expect(panel.locator('.chair-panel__notice--ok')).toBeVisible({ timeout: 10_000 });
    await advance(page, 'advance_one_step', run.id);
    const runView = (await (await page.request.get(`/api/v1/runs/${run.id}`)).json()) as { status: string; phase: string };
    expect(runView.status).toBe('completed');
    expect(runView.phase).toBe('run_complete');

    // The three commands committed with their chair origins and statuses.
    const transcript = (await (await page.request.get(`/api/v1/runs/${run.id}/transcript`)).json()) as Array<{ type: string }>;
    const types = transcript.map((entry) => entry.type);
    expect(types).toContain('chair.session_opened');
    // §remediation 9: a Chair-forced close is handler-owned — the caucus
    // handler emits its own closed event, not a generic session.closed.
    expect(types).toContain('substream.unmoderated_caucus_closed');
    expect(types).toContain('committee.adjourned');
  });

  test('document inspector reflects committed document state', async ({ page }) => {
    const run = await createRunForScenario(page, 'presentation-2024', 'chair-doc-e2e', 'happy_path');
    const seeded = await page.request.post(`/api/v1/e2e/runs/${run.id}/seed-draft-resolution`, { headers: OPERATOR_HEADERS });
    expect(seeded.ok()).toBe(true);
    await openConference(page, run.id);
    await page.reload();

    // The left rail's resource navigation switches to the documents surface.
    await page.locator('.ws-resource-nav__item', { hasText: 'Documents' }).click();
    const entry = page.locator('.documents-surface__row');
    await expect(entry.first()).toBeVisible({ timeout: 15_000 });
    await entry.first().click();
    const surface = page.locator('.ws-surface--document');
    await expect(surface).toBeVisible();
    await expect(surface).toContainText('Approved and frozen');
    await expect(surface).toContainText('Transparency and verification measures');
  });
});
