import { expect, type Page } from '@playwright/test';

/** Create a mock run via the sheet; returns after landing on the
 *  preparation surface (the new-run landing page). */
export async function createRun(page: Page, seed = 'e2e-seed', mockProfile: 'happy_path' | 'no_action' | 'fault_injection' = 'happy_path'): Promise<{ id: string; seed: string }> {
  await page.goto('/#runs');
  await page.getByRole('button', { name: 'Create run' }).first().click();
  const sheet = page.getByRole('dialog', { name: 'Create run' });
  await expect(sheet).toBeVisible();
  await sheet.getByRole('textbox', { name: 'Seed' }).fill(seed);
  if (mockProfile !== 'happy_path') {
    await sheet.getByRole('radio', { name: mockProfile === 'fault_injection' ? 'Fault injection' : 'No action' }).check();
  }
  const created = page.waitForResponse((response) => response.url().endsWith('/api/v1/runs') && response.request().method() === 'POST' && response.status() === 201);
  // Two-step sheet (CreateRunSheet): configure → Review run → Start preparation,
  // then the source-index preflight dialog → lexical-only (no embedding wait).
  await sheet.getByRole('button', { name: 'Review run' }).click();
  // The sheet retitles to 'Review run' on step change — re-scope (old locator dies with the old name).
  const review = page.getByRole('dialog', { name: 'Review run' });
  await review.getByRole('button', { name: 'Start preparation' }).click();
  // Preflight appears only when the scenario index is stale; ready index → direct POST.
  const preflight = page.getByRole('dialog', { name: 'Prepare source search' });
  if (await preflight.waitFor({ state: 'visible', timeout: 10_000 }).then(() => true).catch(() => false)) {
    await preflight.getByRole('button', { name: 'Start with lexical search only' }).click();
  }
  const response = await created;
  expect(response.ok()).toBe(true);
  await expect(page).toHaveURL(/#preparation$/);
  return response.json() as Promise<{ id: string; seed: string }>;
}

/** Advance the run out of preparation and open the Conference surface.
 *  Creation lands on the preparation desk; the proceedings stream only
 *  renders once the run leaves preparation/conference_reset. Drives the
 *  run with run_to_pause until the phase boundary, then clicks the rail.
 *  The app's run query lags the API drive, so wait for the rail to enable
 *  (the app catches up on its refetch/SSE cycle) before clicking. */
export async function openConference(page: Page, id: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const run = (await apiGet<{ phase: string; status: string }>(page, `/api/v1/runs/${id}`));
    if (run.status === 'completed' || run.status === 'failed') break;
    if (run.phase !== 'preparation' && run.phase !== 'conference_reset') break;
    await advance(page, 'run_to_pause', id);
    await page.waitForTimeout(800);
  }
  const rail = page.getByRole('button', { name: 'Conference', exact: true });
  await expect(rail).toBeEnabled({ timeout: 20_000 });
  await rail.click();
  await expect(page).toHaveURL(/#conference$/);
  // The proceedings surface is the default tab; its step sections render
  // once the stream materializes.
  await expect(page.locator('.stream-step-section').first()).toBeVisible({ timeout: 15_000 });
}

/** Send a run-motion signal over the canonical API (Phase 1: v2/control
 *  is the only run-motion signal; §17: body command ID must match the
 *  header key). `advance_one_step` = play_next; `run_to_pause` = start_auto
 *  to the next boundary. */
export async function advance(page: Page, type: 'advance_one_step' | 'run_to_pause', id: string): Promise<void> {
  const commandId = `e2e-${type}-${Date.now()}-${Math.random()}`;
  const body = type === 'run_to_pause' ? { action: 'start_auto', executionMode: 'boundary' } : { action: 'play_next' };
  await apiPost(page, `/api/v2/runs/${id}/control`, body, { 'Idempotency-Key': commandId });
}

/** Wait for the run to reach a terminal state, driving it with run_to_pause.
 *  A continuous run now spans two committee sessions (~60 steps); the budget
 *  must cover the whole procedure. */
export async function completeRun(page: Page, id: string): Promise<void> {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const run = (await apiGet<{ status: string }>(page, `/api/v1/runs/${id}`));
    if (run.status === 'completed' || run.status === 'failed') return;
    await advance(page, 'run_to_pause', id);
    await page.waitForTimeout(600);
  }
  throw new Error('run did not complete');
}

/** Advance single steps until the public transcript has entries (the mock
 *  scenario's preparation phase now spans 16 continuation steps; the first
 *  public event is the motion window at step ~27). */
export async function commitUntilPublicEvents(page: Page, id: string, max = 32): Promise<void> {
  for (let attempt = 0; attempt < max; attempt += 1) {
    const transcript = (await apiGet<unknown[]>(page, `/api/v1/runs/${id}/transcript`));
    if (transcript.length > 0) return;
    await advance(page, 'advance_one_step', id);
    await page.waitForTimeout(500);
  }
  throw new Error('no public events committed');
}

/** Open the header More menu and click an entry. */
export async function openMore(page: Page, label: string): Promise<void> {
  await page.getByRole('button', { name: 'More' }).click();
  await page.getByRole('menuitem', { name: label }).click();
}

/** Open the command palette with Ctrl/Cmd+K. */
export async function openPalette(page: Page): Promise<void> {
  await page.keyboard.down(process.platform === 'darwin' ? 'Meta' : 'Control');
  await page.keyboard.press('k');
  await page.keyboard.up(process.platform === 'darwin' ? 'Meta' : 'Control');
}

/** The workspace page header navigation (Runs | Workspace). */
export function nav(page: Page) {
  return page.locator('.app-header nav, .app-header__nav');
}

/** The four play-by-play buttons in DOM order. */
export function pbpButtons(page: Page) {
  return page.locator('.pbp__btn');
}

/** Create a scripted unmoderated-caucus run directly over the API
 *  (the create sheet has no scripting option). All 12 roster positions are
 *  scripted so the deterministic mock raises the unmoderated motion. */
export async function createSubstreamRun(page: Page, seed = 'substream-e2e'): Promise<{ id: string; seed: string }> {
  const motionByRosterPosition: Record<string, { motionType: string; purpose: string; totalDurationSeconds: number }> = {};
  for (let position = 1; position <= 12; position += 1) {
    motionByRosterPosition[String(position)] = { motionType: 'unmoderated_caucus', purpose: 'Draft the verification annex', totalDurationSeconds: 300 };
  }
  const key = `e2e-substream-${Date.now()}`;
  const run = await apiPost<{ id: string; seed: string }>(page, '/api/v1/runs', {
    scenarioId: 'undp-waste-trade-2025', seed, mode: 'mock', mockProfile: 'happy_path', mockScripting: { motionByRosterPosition },
  }, { 'Idempotency-Key': key });
  // The old `/#workspace?run=` goto is dead: hash routing ignores the query
  // and lands on Runs. The app restores the selected run from sessionStorage
  // (mun-harness:selected-run), so stash the API run view — the same shape
  // the app persists — and boot onto the preparation desk. Rooms only open
  // once the run leaves preparation, so drive it out and open the Conference
  // surface (openConference stops at the first non-preparation boundary; the
  // unmoderated motion and its rooms follow in the motion window).
  const runView = (await apiGet<Record<string, unknown>>(page, `/api/v1/runs/${run.id}`));
  // Set the selected-run before the app boots (the page starts opaque until
  // the first navigation, so sessionStorage must be written via an init
  // script that runs before the app's own code).
  await page.addInitScript((value) => { sessionStorage.setItem('mun-harness:selected-run', JSON.stringify(value)); }, runView);
  await page.goto('/#preparation');
  await openConference(page, run.id);
  return run;
}

/** Operator request headers: the dev operator token authenticates every
 *  run-data endpoint (e2e API boots with MUN_OPERATOR_TOKEN=e2e-operator-token).
 *  There is no X-MUN-View mode anymore — the operator principal is the only
 *  viewer. */
export const OPERATOR_HEADERS = { Authorization: 'Bearer e2e-operator-token' };

/** Operator-authenticated GET of a run-data endpoint. */
export async function apiGet<T>(page: Page, path: string): Promise<T> {
  const response = await page.request.get(path, { headers: OPERATOR_HEADERS });
  expect(response.ok()).toBe(true);
  return response.json() as Promise<T>;
}

/** Operator-authenticated POST of a run-data endpoint. `extraHeaders` merge
 *  over OPERATOR_HEADERS (e.g. Idempotency-Key). */
export async function apiPost<T>(page: Page, path: string, data?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
  const response = await page.request.post(path, {
    headers: { ...OPERATOR_HEADERS, ...extraHeaders },
    data,
  });
  expect(response.ok()).toBe(true);
  return response.json() as Promise<T>;
}

/** GET the operator substream lobby (every room of the run). */
export async function substreams(page: Page, runId: string): Promise<unknown> {
  const response = await page.request.get(`/api/v2/runs/${runId}/substreams`, { headers: OPERATOR_HEADERS });
  expect(response.ok()).toBe(true);
  return response.json();
}

/** GET an operator-view substream endpoint. */
export async function substreamGet<T>(page: Page, path: string): Promise<T> {
  return apiGet<T>(page, path);
}
