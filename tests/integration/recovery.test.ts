/**
 * Remediation addendum §2: recovery and resume correctness.
 *
 * - resume rejects a live worker (run_worker_alive) without touching any
 *   worker field, and the original worker can still commit;
 * - resume on a failed run transitions it to paused and clears failure
 *   fields without starting execution;
 * - every mutating control action on a completed run is rejected.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult, type TokenCountMethod } from '../../packages/providers/src/index.js';

/** Provider that can be blocked mid-call to hold a step open. */
class GatedProvider implements ProviderAdapter {
  readonly id = 'gated-mock';
  private gate: Promise<void> | null = null;
  private releaseGate: (() => void) | null = null;
  constructor(private readonly inner: ProviderAdapter) {}
  block(): void { this.gate = new Promise((resolveGate) => { this.releaseGate = resolveGate; }); }
  unblock(): void { const release = this.releaseGate; this.gate = null; this.releaseGate = null; release?.(); }
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> { if (this.gate) await this.gate; return this.inner.complete(input); }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return this.inner.countTokens(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

async function setup(gated = false) {
  const root = mkdtempSync(join(tmpdir(), 'mun-recovery-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const provider = new GatedProvider(new DeterministicMockAdapter('happy_path'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, gated ? { engineFactory: () => new SimulationEngine(store, provider) } : undefined);
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'recovery' });
  return { store, app, run, provider };
}

async function waitForActiveAttempt(app: HarnessApplication, runId: string): Promise<string> {
  for (let index = 0; index < 300; index += 1) {
    const active = app.controlView(runId).activeAttemptId;
    if (active) return active;
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));
  }
  throw new Error('No active attempt appeared.');
}

describe('recovery and resume', () => {
  it('resume rejects a live worker and the original worker still commits', async () => {
    const { store, app, run, provider } = await setup(true);
    provider.block();
    app.applyControl(run.id, 'play_next');
    const active = await waitForActiveAttempt(app, run.id);
    const controlBefore = app.controlView(run.id);
    expect(controlBefore.workerOwner).not.toBeNull();
    expect(controlBefore.workerEpoch).toBeGreaterThan(0);
    const leaseExpiresAt = controlBefore.leaseExpiresAt;
    expect(leaseExpiresAt).not.toBeNull();
    expect(Date.parse(leaseExpiresAt!)).toBeGreaterThan(Date.now());
    // resume while the worker lease is alive -> run_worker_alive.
    let code: string | undefined;
    try { app.applyControl(run.id, 'recover'); } catch (error) { code = (error as Error & { code?: string }).code; }
    expect(code).toBe('run_worker_alive');
    // Nothing was cleared.
    const controlAfter = app.controlView(run.id);
    expect(controlAfter).toMatchObject({ workerOwner: controlBefore.workerOwner, workerEpoch: controlBefore.workerEpoch, activeAttemptId: active, desiredState: 'running' });
    expect(controlAfter.leaseExpiresAt).toBe(leaseExpiresAt);
    const attemptStillRunning = store.db.prepare('SELECT status FROM step_attempts WHERE id=?').get(active) as { status: string };
    expect(attemptStillRunning.status).toBe('running');
    // Release the provider: the original worker commits normally.
    provider.unblock();
    await app.coordinator.waitForIdle(run.id);
    const attempt = store.db.prepare('SELECT status FROM step_attempts WHERE id=?').get(active) as { status: string };
    expect(attempt.status).toBe('committed');
    expect(app.getRun(run.id).stepSeq).toBeGreaterThan(0);
    store.close();
  });

  it('resume recovers a failed run to paused and clears failure fields', async () => {
    const { store, app, run } = await setup();
    const stepSeq = app.getRun(run.id).stepSeq;
    app.store.failRun(run.id, 'Synthetic run-level failure.');
    expect(app.getRun(run.id).status).toBe('failed');
    app.applyControl(run.id, 'recover');
    const after = app.getRun(run.id);
    expect(after.status).toBe('paused');
    const failureRow = store.db.prepare('SELECT error,failure_json FROM runs WHERE id=?').get(run.id) as { error: string | null; failure_json: string | null };
    expect(failureRow.error).toBeNull();
    expect(failureRow.failure_json).toBeNull();
    expect(app.controlView(run.id)).toMatchObject({ desiredState: 'paused' });
    // Recovery never starts execution on its own.
    expect(after.stepSeq).toBe(stepSeq);
    const events = store.db.prepare('SELECT event_type FROM runtime_events WHERE run_id=?').all(run.id) as Array<{ event_type: string }>;
    expect(events.some((item) => item.event_type === 'run.status_changed')).toBe(true);
    // play_next afterward advances normally.
    app.applyControl(run.id, 'play_next');
    await app.coordinator.waitForIdle(run.id);
    expect(app.getRun(run.id).stepSeq).toBeGreaterThan(stepSeq);
    store.close();
  });

  it('a completed run rejects every mutating control action', async () => {
    const { app, run } = await setup();
    app.applyControl(run.id, 'start_auto');
    await app.coordinator.waitForIdle(run.id);
    expect(app.getRun(run.id).status).toBe('completed');
    for (const action of ['recover', 'play_next', 'start_auto', 'pause_after_step', 'stop_now'] as const) {
      let code: string | undefined;
      try { app.applyControl(run.id, action); } catch (error) { code = (error as Error & { code?: string }).code; }
      expect(code).toBe('run_completed');
    }
    // Read-only control inspection remains allowed.
    expect(app.controlView(run.id).runId).toBe(run.id);
    app.store.close();
  });
});
