// Live provider run driven through the UI (v2 control plane).
// Usage: node scripts/live-drive.mjs [--attach] [--prep-only] [--max-min N]
// --prep-only: stop after preparation completes (never enters the review
//              drive or conference).
//   --attach: resume driving an existing provider run instead of creating one.
// Mutations happen ONLY via UI clicks; API GETs are for verification/status.
import { chromium } from '@playwright/test';
import { appendFileSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const OUT = resolve(ROOT, 'var/live-run');
mkdirSync(OUT, { recursive: true });
const ISSUES = resolve(OUT, 'issues.jsonl');
const LOG = resolve(OUT, 'run.log');
const SHOTS = resolve(OUT, 'shots');
mkdirSync(SHOTS, { recursive: true });
const BASE = 'http://127.0.0.1:4311';
const API = 'http://127.0.0.1:4310';

const args = process.argv.slice(2);
const ATTACH = args.includes('--attach');
const PREP_ONLY = args.includes('--prep-only');
const maxMin = Number(args.find((a) => a.startsWith('--max-min'))?.split('=')[1] ?? 240);
const deadline = Date.now() + maxMin * 60_000;

function log(msg) { const line = `[${new Date().toISOString()}] ${msg}`; console.log(line); appendFileSync(LOG, line + '\n'); }
function issue(sev, kind, msg, detail = '') { const rec = { ts: new Date().toISOString(), sev, kind, msg, detail: String(detail).slice(0, 2000) }; appendFileSync(ISSUES, JSON.stringify(rec) + '\n'); log(`ISSUE ${sev} ${kind}: ${msg}`); }

async function runStatus(page) {
  const res = await page.request.get(`${API}/api/v1/runs/${page.__runId}`, { headers: { Authorization: 'Bearer dev-operator-token' } });
  if (!res.ok()) throw new Error(`status GET failed: ${res.status()}`);
  return res.json();
}

async function apiGet(path) {
  const res = await fetch(`${API}${path}`, { headers: { Authorization: 'Bearer dev-operator-token' } });
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return res.json();
}

async function shot(page, name) {
  const p = resolve(SHOTS, `${name}.png`);
  try { await page.screenshot({ path: p, fullPage: false }); log(`shot: ${name}`); } catch (e) { issue('low', 'screenshot', `failed ${name}`, e.message); }
}

const browser = await chromium.launch({ headless: true, executablePath: '/home/ubuntu/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome' });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.__runId = null;
const issues = [];
page.on('console', (msg) => { if (msg.type() === 'error') { const t = msg.text(); issues.push(t); issue('med', 'console', t); } });
page.on('pageerror', (err) => { issues.push(err.message); issue('high', 'pageerror', err.message); });
page.on('requestfailed', (req) => {
  // ERR_ABORTED = browser cancels in-flight requests on navigation (SSE /live
  // streams die with the old page). Normal, not an app defect.
  if (req.failure()?.errorText === 'net::ERR_ABORTED') return;
  const t = `${req.method()} ${req.url()} ${req.failure()?.errorText ?? ''}`;
  issue('med', 'requestfailed', t);
});
page.on('response', (res) => { if (res.status() >= 500) issue('high', 'http5xx', `${res.status()} ${res.url()}`); });

async function waitRun(predicate, what, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const run = await runStatus(page);
    if (predicate(run)) return run;
    await page.waitForTimeout(3000);
  }
  throw new Error(`timeout waiting for ${what}`);
}

async function syncToRun() {
  // Re-attach: pick the most recent non-mock run.
  const runs = await apiGet('/api/v1/runs');
  const list = Array.isArray(runs) ? runs : runs.runs ?? [];
  const target = list.find((r) => r.mode === 'provider') ?? list[0];
  if (!target) throw new Error('no runs to attach to');
  page.__runId = target.id;
  log(`attach: run ${target.id} mode=${target.mode} phase=${target.phase} status=${target.status} stepSeq=${target.stepSeq}`);
  // The app restores the selected run from sessionStorage at boot as a FULL
  // Run view — store the complete shape via an init script (runs before app
  // code on every navigation).
  const runView = await apiGet(`/api/v1/runs/${target.id}`);
  await page.addInitScript((value) => { sessionStorage.setItem('mun-harness:selected-run', JSON.stringify(value)); }, runView);
  // Cold vite transforms of the full module graph can take >30s; the app is
  // ready when the preparation surface renders.
  await page.goto(`${BASE}/#preparation`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForTimeout(2500);
  return target;
}

try {
  if (ATTACH) {
    await syncToRun();
  } else {
    log('--- creating provider run via UI ---');
    await page.goto(`${BASE}/#runs`, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForTimeout(1500);
    await page.getByRole('button', { name: 'Create run' }).first().click();
    const sheet = page.getByRole('dialog', { name: 'Create run' });
    await sheet.waitFor({ state: 'visible', timeout: 10000 });
    await shot(page, '01-create-sheet');

    // Scenario: default (first/only). Verify select has a value.
    const scenarioSelect = sheet.locator('select').first();
    const scenarioValue = await scenarioSelect.inputValue();
    if (!scenarioValue) { issue('high', 'ui', 'scenario select empty; selecting default'); await scenarioSelect.selectOption({ label: /undp/i }); }
    log(`scenario: ${await scenarioSelect.inputValue()}`);

    // Execution mode: Provider.
    await sheet.getByRole('radio', { name: 'Provider' }).check();
    await page.waitForTimeout(500);
    const providerBlocked = await sheet.getByText('Provider key unavailable').count();
    if (providerBlocked > 0) throw new Error('provider key unavailable in UI — blocker');
    log('mode: provider (ready)');

    // Review and start (seed empty = scenario default; all other defaults).
    await sheet.getByRole('button', { name: 'Review run' }).click();
    await shot(page, '02-review');
    const reviewSheet = page.getByRole('dialog', { name: 'Review run' }); // title changes on the review step
    await reviewSheet.getByRole('button', { name: 'Start preparation' }).click();
    await page.waitForURL(/#preparation$/, { timeout: 30000 });
    log('created provider run; landed on preparation surface');
    const created = await apiGet('/api/v1/runs');
    const list = Array.isArray(created) ? created : created.runs ?? [];
    const run = list.find((r) => r.mode === 'provider') ?? list[list.length - 1];
    page.__runId = run.id;
    log(`run id: ${run.id} phase=${run.phase} status=${run.status}`);
    await shot(page, '03-preparation');
  }

  // ---------- PHASE 1: PREPARATION (with review handling) ----------
  log('--- preparation drive ---');
  let prepTries = 0;
  while (Date.now() < deadline) {
    const run = await runStatus(page);
    if (run.status === 'failed') throw new Error(`run failed during preparation: ${run.error ?? ''}`);
    if (run.phase === 'preparation_review') { log('preparation_review reached'); break; }
    if (run.phase !== 'preparation' && run.phase !== 'conference_reset') { log(`preparation done -> phase=${run.phase} status=${run.status}`); break; }
    const prepBtn = page.getByRole('button', { name: /Run preparation|Continue preparation/ });
    if (await prepBtn.isEnabled().catch(() => false)) {
      await prepBtn.click();
      log(`preparation button clicked (try ${++prepTries})`);
      await shot(page, `04-prep-${String(prepTries).padStart(2, '0')}`);
    } else {
      const header = await page.locator('.header-status').innerText().catch(() => '?');
      log(`preparation paused mid-work (header=${header}); waiting`);
      await page.waitForTimeout(15000);
    }
    await page.waitForTimeout(5000);
    // Refresh the page occasionally to keep UI state in sync with API.
    if (prepTries > 0 && prepTries % 4 === 0) { await page.reload(); await page.waitForTimeout(3000); }
  }

  // ---------- PHASE 1b: PREPARATION REVIEW (operator actions) ----------
  const runNow = await runStatus(page);
  if (runNow.phase === 'preparation_review') {
    if (PREP_ONLY) { log('prep-only: stopping at preparation_review'); process.exit(0); }
    log('--- preparation review drive ---');
    await page.reload();
    await page.waitForTimeout(2500);
    // Every delegate not marked ready needs an operator decision.
    const prepared = await page.locator('.prep-metrics').innerText().catch(() => '');
    log(`review header: ${prepared.replace(/\s+/g, ' ')}`);
    const rows = page.locator('.prep-delegate-row');
    const rowCount = await rows.count();
    for (let i = 0; i < rowCount; i += 1) {
      const row = rows.nth(i);
      const country = (await row.locator('strong').first().innerText().catch(() => '?')).trim();
      // The inspector opens ONLY via the monitoring-window header (onSelect),
      // not via roster-row clicks. Click the header of the country's window.
      const header = page.locator('.prep-agent-window__header', { hasText: country }).first();
      await header.click();
      await page.waitForTimeout(600);
      const inspector = page.locator('.prep-inspector');
      if (!(await inspector.isVisible().catch(() => false))) { log(`delegate ${country}: inspector not open; skipping`); continue; }
      // Intervene tab: release if human-controlled, and top up budget.
      await inspector.getByRole('button', { name: 'Intervene' }).click().catch(() => {});
      await page.waitForTimeout(400);
      const release = inspector.getByRole('button', { name: 'Release delegate' });
      if (await release.isVisible().catch(() => false)) {
        await release.click();
        log(`released ${country}`);
        await page.waitForTimeout(1200);
      }
      // Profile tab: accept incomplete when in review (only for non-ready
      // delegates — the window's status line reads 'Complete' for ready ones).
      const windowStatus = await header.locator('small').first().innerText().catch(() => '');
      await inspector.getByRole('button', { name: 'Evidence' }).click().catch(() => {});
      await page.waitForTimeout(400);
      const accept = inspector.getByRole('button', { name: 'Accept incomplete' });
      if (!windowStatus.includes('Complete') && await accept.isVisible().catch(() => false)) {
        await accept.click();
        log(`accepted incomplete: ${country}`);
        await page.waitForTimeout(1500);
      }
      // Close the inspector — it overlays the monitoring windows and would
      // intercept the next delegate's header click.
      const closeInspector = inspector.getByRole('button', { name: 'Close inspector' });
      if (await closeInspector.isVisible().catch(() => false)) {
        await closeInspector.click();
        await page.waitForTimeout(500);
      }
    }
    await shot(page, '04b-review');
    // Approve & open conference (enabled once every delegate is ready/accepted).
    const approve = page.getByRole('button', { name: 'Approve & open conference' });
    for (let i = 0; i < 10; i += 1) {
      if (await approve.isEnabled().catch(() => false)) break;
      await page.waitForTimeout(3000);
    }
    if (!(await approve.isEnabled().catch(() => false))) throw new Error('approve_review still disabled after review actions');
    await approve.click();
    log('Approve & open conference clicked');
    await page.waitForTimeout(4000);
  }

  // ---------- PHASE 2: CONFERENCE ----------
  log('--- conference drive ---');
  const confBtn = page.getByRole('button', { name: 'Open conference' });
  if (await confBtn.isEnabled().catch(() => false)) {
    await confBtn.click();
    log('Open conference clicked');
  } else {
    // Rail nav fallback.
    const rail = page.getByRole('button', { name: 'Conference', exact: true });
    await rail.waitFor({ state: 'visible', timeout: 30000 });
    await rail.click();
  }
  await page.waitForURL(/#conference$/, { timeout: 30000 }).catch(() => log('URL not #conference; continuing'));
  await shot(page, '05-conference');

  let autoClicks = 0;
  while (Date.now() < deadline) {
    const run = await runStatus(page);
    log(`conference: phase=${run.phase} status=${run.status} stepSeq=${run.stepSeq} attempt=${run.attemptSeq ?? '-'}`);
    if (run.status === 'completed') { log('RUN COMPLETED'); break; }
    if (run.status === 'failed') throw new Error(`run failed: ${run.error ?? ''} (phase ${run.phase})`);
    if (run.status === 'paused') {
      const auto = page.getByRole('button', { name: 'Auto-run' });
      const next = page.getByRole('button', { name: 'Run next step' });
      if (await auto.isEnabled().catch(() => false)) {
        await auto.click();
        log(`Auto-run clicked (${++autoClicks})`);
        await shot(page, `06-auto-${String(autoClicks).padStart(2, '0')}`);
      } else if (await next.isEnabled().catch(() => false)) {
        await next.click();
        log(`Run next step clicked (${++autoClicks})`);
      } else {
        log('paused but no control enabled; waiting for UI sync');
        await page.reload().catch(() => {});
        await page.waitForTimeout(4000);
      }
    } else {
      // running/starting: wait.
      await page.waitForTimeout(10000);
    }
    // Periodic reload keeps the SSE/refetch UI honest with the API.
    if (autoClicks > 0 && autoClicks % 6 === 0) { await page.reload().catch(() => {}); await page.waitForTimeout(3000); }
  }

  if (Date.now() >= deadline) throw new Error('deadline exceeded');
  const final = await runStatus(page);
  log(`FINAL: phase=${final.phase} status=${final.status} stepSeq=${final.stepSeq}`);
  await shot(page, '07-final');
  log(`issues logged: ${issues.length}`);
} catch (err) {
  issue('high', 'driver', err.message);
  await shot(page, 'zz-error').catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
