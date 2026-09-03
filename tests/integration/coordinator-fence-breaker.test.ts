/**
 * Fence circuit breaker — a deterministically fencing step must not retry
 * forever (~50 attempts/sec, 3 orphaned activity rows each). After 10
 * consecutive fenced outcomes the coordinator parks the run paused with a
 * technical event instead of hot-looping.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { RunCoordinator } from '../../packages/application/src/coordinator.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('coordinator fence circuit breaker', () => {
  it('parks the run paused after 10 consecutive fenced attempts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-fence-breaker-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'fence-breaker' });
    const runId = run.id;
    store.db.prepare("UPDATE run_control SET desired_state='running' WHERE run_id=?").run(runId);
    store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(runId);

    let calls = 0;
    const coordinator = new RunCoordinator(store, app.control, app.leases, async () => {
      calls += 1;
      return { outcome: 'fenced', attemptId: `att_${calls}`, retainedStepSeq: 0, retainedPhase: 'roll_call' };
    }, { heartbeatMs: 20, leaseTtlMs: 30_000 });
    try {
      coordinator.ensureRunning(runId);
      for (let i = 0; i < 200 && calls < 10; i += 1) await sleep(100);
      expect(calls).toBeGreaterThanOrEqual(10);
      // Breaker trips: exactly 10 advances, then paused — no more.
      await sleep(2500);
      expect(app.control.view(runId)?.desiredState).toBe('paused');
      expect(calls).toBe(10);
      const rows = store.db.prepare("SELECT payload_json FROM runtime_events WHERE run_id=? AND event_type='technical.fence_breaker_tripped'").all(runId) as Array<{ payload_json: string }>;
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0]!.payload_json).consecutiveFences).toBe(10);
      await coordinator.waitForIdle(runId);
    } finally {
      app.control.pauseControl(runId);
      await coordinator.waitForIdle(runId);
      store.close();
      await app.close();
    }
  }, 30000);

  it('persists fenced-vs-hold discard reasons alongside the status', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-discard-reason-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'discard-reason' });
    const at = new Date().toISOString();
    store.insertAttempt('sat_fenced_1', run.id, null, 1, 'preparation', 'procedural', 'running', 'worker-a', 1, 1, null, at, null, null);
    store.insertAttempt('sat_hold_1', run.id, null, 1, 'preparation', 'procedural', 'running', 'worker-a', 1, 1, null, at, null, null, null, 2);
    store.settleAttempt(run.id, 'sat_fenced_1', 'abandoned', { reason: 'Fencing: worker worker-a epoch 1 no longer holds the lease.', finishedAt: at });
    store.settleAttempt(run.id, 'sat_hold_1', 'abandoned', { reason: 'gsl_awaiting', finishedAt: at });
    const rows = store.db.prepare('SELECT id,status,discard_reason FROM step_attempts WHERE run_id=? ORDER BY id').all(run.id) as Array<{ id: string; status: string; discard_reason: string }>;
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === 'abandoned')).toBe(true);
    expect(rows[0]!.discard_reason).toMatch(/Fencing/);
    expect(rows[1]!.discard_reason).toBe('gsl_awaiting');
    expect(rows[0]!.discard_reason).not.toBe(rows[1]!.discard_reason);
    store.close();
    await app.close();
  });
});
