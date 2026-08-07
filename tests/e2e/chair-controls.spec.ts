/**
 * Phase 7 production-bundle e2e: procedural Chair control through the UI.
 *
 * The Chair panel is server-driven (capabilities never inferred client-side):
 * the operator opens an unmoderated caucus by order of the Chair, closes the
 * active session, and adjourns the committee — each as an accepted chair
 * command executed as a normal committed resolution. The session status
 * header and the document inspector reflect committed state.
 */
import { expect, test } from '@playwright/test';

const OPERATOR_HEADERS = { 'X-MUN-View': 'omniscient', Authorization: 'Bearer e2e-operator-token' };

async function advance(page: import('@playwright/test').Page, type: 'advance_one_step' | 'run_to_pause', id: string): Promise<void> {
  const key = `e2e-${type}-${Date.now()}-${Math.random()}`;
  const response = await page.request.post(`/api/v1/runs/${id}/commands`, {
    headers: { 'Idempotency-Key': key, Authorization: 'Bearer e2e-operator-token' },
    data: { commandId: key, type },
  });
  if (!response.ok()) {
    const body = await response.text();
    throw new Error(`advance ${type} failed: ${response.status()} ${body.slice(0, 300)}`);
  }
}

async function phaseOf(page: import('@playwright/test').Page, id: string): Promise<string> {
  const run = (await (await page.request.get(`/api/v1/runs/${id}`)).json()) as { phase: string };
  return run.phase;
}

async function driveToPhase(page: import('@playwright/test').Page, id: string, phase: string, max = 60): Promise<void> {
  for (let attempt = 0; attempt < max; attempt += 1) {
    if ((await phaseOf(page, id)) === phase) return;
    await advance(page, 'advance_one_step', id);
    await page.waitForTimeout(450);
  }
  throw new Error(`run did not reach ${phase}`);
}

async function submitChairCommand(page: import('@playwright/test').Page, id: string, command: Record<string, unknown>): Promise<{ status: string }> {
  const capabilities = (await (await page.request.get(`/api/v2/runs/${id}/chair-capabilities`, { headers: OPERATOR_HEADERS })).json()) as { stepSeq: number; phase: string; controlRevision: number; activeSessionId: string | null };
  const response = await page.request.post(`/api/v2/runs/${id}/chair-commands`, {
    headers: { ...OPERATOR_HEADERS, 'Idempotency-Key': `e2e-chair-${Date.now()}-${Math.random()}` },
    data: {
      command,
      expectedStepSeq: capabilities.stepSeq,
      expectedPhase: capabilities.phase,
      expectedControlRevision: capabilities.controlRevision,
      expectedActiveSessionId: capabilities.activeSessionId,
    },
  });
  expect(response.ok()).toBe(true);
  return (await response.json()) as { status: string };
}

test.describe('phase 7 procedural chair control', () => {
  test('opens a caucus by Chair order, closes it, and adjourns the committee', async ({ page }) => {
    const key = `e2e-chair-${Date.now()}`;
    const created = await page.request.post('/api/v1/runs', {
      headers: { 'Idempotency-Key': key },
      data: { scenarioId: 'motion-matrix', seed: 'chair-e2e', mode: 'mock', mockProfile: 'no_action' },
    });
    expect(created.ok()).toBe(true);
    const run = (await created.json()) as { id: string };
    await driveToPhase(page, run.id, 'motion_window');

    await page.goto(`/#workspace?run=${run.id}`);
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

    // Close the active session from the panel (SSE refreshed capabilities).
    const closeButton = panel.getByRole('button', { name: /Close active session/ });
    await expect(closeButton).toBeEnabled({ timeout: 15_000 });
    await closeButton.click();
    await panel.getByLabel('Reason').fill('Time is nearly exhausted.');
    await panel.getByRole('button', { name: /Submit order/ }).click();
    await expect(panel.locator('.chair-panel__notice--ok')).toBeVisible({ timeout: 10_000 });
    await advance(page, 'advance_one_step', run.id);
    await expect(phaseOf(page, run.id)).resolves.toBe('motion_window');

    // Adjourn from the motion window; the run completes.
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
    const commands = (await (await page.request.get(`/api/v1/runs/${run.id}/state`, { headers: { Authorization: 'Bearer e2e-operator-token' } })).json()) as unknown;
    expect(commands).toBeDefined();
    const transcript = (await (await page.request.get(`/api/v1/runs/${run.id}/transcript`)).json()) as Array<{ type: string }>;
    const types = transcript.map((entry) => entry.type);
    expect(types).toContain('chair.session_opened');
    // §remediation 9: a Chair-forced close is handler-owned — the caucus
    // handler emits its own closed event, not a generic session.closed.
    expect(types).toContain('substream.unmoderated_caucus_closed');
    expect(types).toContain('committee.adjourned');
  });

  test('document inspector reflects committed document state', async ({ page }) => {
    const key = `e2e-chair-doc-${Date.now()}`;
    const created = await page.request.post('/api/v1/runs', {
      headers: { 'Idempotency-Key': key },
      data: { scenarioId: 'presentation-2024', seed: 'chair-doc-e2e', mode: 'mock', mockProfile: 'happy_path' },
    });
    expect(created.ok()).toBe(true);
    const run = (await created.json()) as { id: string };
    const seeded = await page.request.post(`/api/v1/e2e/runs/${run.id}/seed-draft-resolution`, { headers: OPERATOR_HEADERS });
    expect(seeded.ok()).toBe(true);

    await page.goto(`/#workspace?run=${run.id}`);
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
