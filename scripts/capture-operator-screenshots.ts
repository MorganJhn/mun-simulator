/**
 * Operator-console screenshot capture (corrective revision §15): boots the
 * e2e API + production preview, creates a mock run mid-procedure, and
 * captures the operator workspace at 1920/1280/960/900. Run after the e2e
 * suite (or with ports 4412/4413 free):
 *
 *   node --import tsx scripts/capture-operator-screenshots.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { chromium } from '@playwright/test';

const OUT_DIR = '.omp/ui-report/revised';
const VIEWPORTS = [
  { width: 1920, height: 1080, name: '1920' },
  { width: 1280, height: 800, name: '1280' },
  { width: 960, height: 700, name: '960' },
  { width: 900, height: 700, name: '900' },
];

async function waitFor(url: string, timeoutMs: number): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() - start > timeoutMs) throw new Error(`server never came up: ${url}`);
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 500);
    await promise;
  }
}

function stop(processes: ChildProcess[]): void {
  for (const child of processes) {
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
  }
}

async function main(): Promise<void> {
  const api = spawn('node', ['--import', 'tsx', 'apps/api/src/e2e.ts'], { stdio: 'ignore' });
  const preview = spawn('node', ['node_modules/vite/bin/vite.js', 'preview', '--config', 'apps/web/vite.prod.config.ts'], { stdio: 'ignore' });
  const children = [api, preview];
  try {
    await waitFor('http://127.0.0.1:4412/health', 30_000);
    await waitFor('http://127.0.0.1:4413/', 30_000);

    const browser = await chromium.launch();
    const context = await browser.newContext();
    const page = await context.newPage();
    const token = 'e2e-operator-token';
    const operatorHeaders = { 'X-MUN-View': 'omniscient', Authorization: `Bearer ${token}` };

    // Create a mock run and advance it to the session-execution region.
    const created = await page.request.post('http://127.0.0.1:4412/api/v1/runs', {
      headers: { 'Idempotency-Key': `shot-${Date.now()}`, 'Content-Type': 'application/json', ...operatorHeaders },
      data: { scenarioId: 'paros-2024', seed: 'screenshot-seed', mode: 'mock', mockProfile: 'happy_path' },
    });
    if (!created.ok()) throw new Error(`run creation failed: ${created.status()} ${await created.text()}`);
    const run = (await created.json()) as { id: string };
    for (let step = 0; step < 16; step += 1) {
      const commandId = `shot-step-${Date.now()}-${step}`;
      const response = await page.request.post(`http://127.0.0.1:4412/api/v1/runs/${run.id}/commands`, {
        headers: { 'Idempotency-Key': commandId, 'Content-Type': 'application/json', ...operatorHeaders },
        data: { commandId, type: 'advance_one_step' },
      });
      if (!response.ok()) throw new Error(`advance failed at ${step}: ${response.status()}`);
    }

    mkdirSync(OUT_DIR, { recursive: true });
    for (const viewport of VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto(`http://127.0.0.1:4413/#workspace`);
      await page.locator('.workspace-grid').waitFor({ state: 'visible', timeout: 20_000 });
      await page.waitForTimeout(1200);
      const path = `${OUT_DIR}/workspace-operator-${viewport.name}.webp`;
      await page.screenshot({ path, type: 'webp' });
      console.log(`captured ${path}`);
    }

    await browser.close();
  } finally {
    stop(children);
  }
}

void main();
