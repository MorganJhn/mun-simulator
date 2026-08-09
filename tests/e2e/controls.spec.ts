/**
 * Addendum §20.2: required new E2E control tests.
 *
 * The v2 control plane is the single execution path. These tests drive it
 * through the conference surface (the play-by-play panel renders only once
 * the run leaves preparation) and verify durable behavior from the
 * persistent control row — never from local pending state. (Items 4 "stop
 * now aborts a blocked provider" and 7 "resume during a live worker" need a
 * controllable blocking provider and are covered in tests/integration/
 * provider-cancellation.test.ts and recovery.test.ts respectively; the e2e
 * API also supports a real in-flight hold via MUN_E2E_HOLD_SEED=hold-e2e
 * for runs seeded 'hold-e2e'.)
 */
import { expect, test, type Page } from '@playwright/test';
import { createRun, openConference } from './helpers.js';
import Database from 'better-sqlite3';

const E2E_DB = process.env.MUN_DB_PATH ?? 'var/playwright-4412.sqlite';

function db(): Database.Database {
  return new Database(E2E_DB);
}

async function runStatus(page: Page, id: string): Promise<{ status: string; stepSeq: number }> {
  return (await (await page.request.get(`/api/v1/runs/${id}`)).json()) as { status: string; stepSeq: number };
}

async function postControl(page: Page, id: string, action: string, executionMode?: string): Promise<{ status: number; body: unknown }> {
  const commandId = `e2e-ctl-${Date.now()}-${Math.random()}`;
  const response = await page.request.post(`/api/v2/runs/${id}/control`, {
    headers: { 'Idempotency-Key': commandId, 'X-MUN-View': 'omniscient', Authorization: 'Bearer e2e-operator-token' },
    data: executionMode === undefined ? { action } : { action, executionMode },
  });
  return { status: response.status(), body: (await response.json()) as unknown };
}

/** The durable error code from a v2 control error body (narrowed; the API
 *  response shape is only checked at the boundary). */
function errorCode(body: unknown): string | undefined {
  if (body !== null && typeof body === 'object' && 'error' in body) {
    const error = body.error;
    if (error !== null && typeof error === 'object' && 'code' in error) {
      const code = error.code;
      if (typeof code === 'string') return code;
    }
  }
  return undefined;
}

test.describe('v2 control through the UI (addendum §20.2)', () => {
  test('run next executes exactly one step (§20.2.1)', async ({ page }) => {
    const run = await createRun(page, 'e2e-one-step');
    await openConference(page, run.id);
    await page.reload();
    const before = await runStatus(page, run.id);
    await page.getByRole('button', { name: 'Run next step' }).click();
    await expect(page.locator('.header-status')).toHaveText('PAUSED', { timeout: 20000 });
    const after = await runStatus(page, run.id);
    expect(after.stepSeq).toBe(before.stepSeq + 1);
    expect(after.status).toBe('paused');
  });

  test('auto-run executes continuously until paused or complete (§20.2.2)', async ({ page }) => {
    const run = await createRun(page, 'e2e-auto');
    await openConference(page, run.id);
    await page.reload();
    const before = await runStatus(page, run.id);
    await page.getByRole('button', { name: 'Auto-run' }).click();
    // The e2e mock commits the continuous run synchronously on the API event
    // loop, so the workspace's initial query burst can fail behind it (the
    // UI recovers via the SSE reconnect + refetch intervals). Assert the
    // durable contract from the API first — advancement is the point of the
    // test — then that the header eventually reflects it.
    await expect.poll(async () => (await runStatus(page, run.id)).stepSeq, { timeout: 60000 }).toBeGreaterThan(before.stepSeq);
    const after = await runStatus(page, run.id);
    expect(after.stepSeq).toBeGreaterThan(before.stepSeq);
    await expect(page.locator('.header-status')).toHaveText(/COMPLETED|PAUSED/, { timeout: 60000 });
  });

  test('pause after current step is durable and the run stays paused (§20.2.3)', async ({ page }) => {
    // The deterministic mock commits its steps in milliseconds, so the
    // in-flight settle path (an attempt committing, then pause before the
    // next) is exercised with a gated provider in
    // tests/integration/control-plane.test.ts. Here we verify the same v2
    // action over HTTP: the pause intent persists and the run is not running.
    const run = await createRun(page, 'e2e-pause-after');
    await openConference(page, run.id);
    await page.reload();
    const started = await postControl(page, run.id, 'start_auto', 'continuous');
    expect(started.status).toBe(202);
    // The mock may already be complete; pause-after-step is accepted while
    // pausable and rejected only once the run is immutable.
    const paused = await postControl(page, run.id, 'pause_after_step');
    const status = await runStatus(page, run.id);
    if (paused.status === 409) {
      expect(errorCode(paused.body)).toBe('run_completed');
      expect(status.status).toBe('completed');
    } else {
      expect(paused.status).toBe(202);
      await expect(page.locator('.header-status')).toHaveText('PAUSED', { timeout: 60000 });
      // The pause settles once the in-flight step commits; the durable state
      // converges to paused, never running.
      await expect.poll(async () => (await runStatus(page, run.id)).status, { timeout: 60000 }).toBe('paused');
    }
  });

  test('reload during active work shows running from the persistent control (§20.2.5)', async ({ page }) => {
    const run = await createRun(page, 'e2e-reload');
    await openConference(page, run.id);
    await page.reload();
    // Simulate active work durably: a live worker lease + running intent.
    const database = db();
    database.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
    database.prepare("UPDATE run_control SET desired_state='running', execution_mode='continuous', worker_owner='e2e-worker', worker_epoch=1, lease_expires_at=? WHERE run_id=?").run(new Date(Date.now() + 60_000).toISOString(), run.id);
    database.close();
    await page.reload();
    // The header reflects the persisted run/control state, not local pending.
    await expect(page.locator('.header-status')).toHaveText('LIVE RUN', { timeout: 20000 });
  });

  test('failed run resumes to paused after recovery (§20.2.6)', async ({ page }) => {
    const run = await createRun(page, 'e2e-failed');
    await openConference(page, run.id);
    await page.reload();
    const database = db();
    database.prepare("UPDATE runs SET status='failed', error='simulated failure' WHERE id=?").run(run.id);
    database.close();
    await page.reload();
    await expect(page.locator('.header-status')).toHaveText('FAILED', { timeout: 20000 });
    await page.getByRole('button', { name: 'Run details' }).click();
    await page.getByRole('button', { name: 'Resume' }).click();
    await expect(page.locator('.header-status')).toHaveText('PAUSED', { timeout: 20000 });
    const after = await runStatus(page, run.id);
    expect(after.status).toBe('paused');
  });

  test('resume during a live worker is rejected (§20.2.7 — integration-covered)', async ({ page }) => {
    // A genuine live worker (running attempt + unexpired lease) is created in
    // tests/integration/recovery.test.ts; the e2e mock cannot hold a real
    // worker. Here we verify the same rejection surfaces over HTTP: lease
    // liveness is checked before the attempt pointer, so an unexpired lease
    // with no active attempt is still a live worker and resume must be
    // refused with run_worker_alive (never recovered).
    const run = await createRun(page, 'e2e-live-resume');
    await openConference(page, run.id);
    await page.reload();
    const database = db();
    database.prepare("UPDATE run_control SET desired_state='running', worker_owner='e2e-worker', worker_epoch=7, lease_expires_at=? WHERE run_id=?").run(new Date(Date.now() + 60_000).toISOString(), run.id);
    database.close();
    const resumed = await postControl(page, run.id, 'resume');
    expect(resumed.status).toBe(409);
    expect(errorCode(resumed.body)).toBe('run_worker_alive');
    // The run is untouched: still paused, no attempt abandoned.
    const runView = await runStatus(page, run.id);
    expect(runView.status).toBe('paused');
  });

  test('completed run rejects all mutating controls (§20.2.8)', async ({ page }) => {
    const run = await createRun(page, 'e2e-completed');
    await openConference(page, run.id);
    await page.reload();
    await postControl(page, run.id, 'start_auto', 'continuous');
    await expect(page.locator('.header-status')).toHaveText('COMPLETED', { timeout: 60000 });
    // Every mutating control is rejected with the same durable code.
    for (const action of ['play_next', 'start_auto', 'pause_after_step', 'stop_now', 'resume'] as const) {
      const result = await postControl(page, run.id, action);
      expect(result.status).toBe(409);
      expect(errorCode(result.body)).toBe('run_completed');
    }
  });
});
