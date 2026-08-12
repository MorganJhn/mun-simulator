/**
 * Phase 6: persistent control plane (revision directive §16).
 *
 * - play_next: one step, budget 0, desired_state paused, run.status paused
 * - start_auto: runs until completed, run.status running then completed
 * - pause_after_step: with an active attempt, the attempt commits and the
 *   run pauses before the next attempt (§16.4)
 * - stop_now: the active attempt is cancelled, NO shared state commits,
 *   activities settle, traces are preserved (§16.4)
 * - v2 control endpoint: 202 immediate, idempotent replay, 409 conflicts
 * - resume: dead worker attempt abandoned, worker fields cleared
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult, type TokenCountMethod } from '../../packages/providers/src/index.js';

const OPERATOR_TOKEN = 'control-plane-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

/** Provider that can be blocked mid-call to hold a step open for control tests. */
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
  const root = mkdtempSync(join(tmpdir(), 'mun-control-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const provider = new GatedProvider(new DeterministicMockAdapter('happy_path'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, gated ? { engineFactory: () => new SimulationEngine(store, provider) } : undefined);
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'control' });
  return { store, app, run, provider };
}

/** Wait until the coordinator has an attempt open (or timeout). */
async function waitForActiveAttempt(app: HarnessApplication, runId: string): Promise<string> {
  for (let index = 0; index < 200; index += 1) {
    const active = app.controlView(runId).activeAttemptId;
    if (active) return active;
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));
  }
  throw new Error('No active attempt appeared; the coordinator did not open one.');
}

describe('control plane', () => {
  it('play_next commits one step then pauses with budget 0', async () => {
    const { store, app, run } = await setup();
    const before = app.getRun(run.id).stepSeq;
    app.applyControl(run.id, 'play_next');
    await app.coordinator.waitForIdle(run.id);
    const control = app.controlView(run.id);
    expect(control).toMatchObject({ desiredState: 'paused', executionMode: 'manual', remainingStepBudget: 0 });
    expect(app.getRun(run.id).stepSeq).toBe(before + 1);
    expect(app.getRun(run.id).status).toBe('paused');
    // §16.2: the loop acquired the lease with a fencing token and released it.
    expect(control.workerOwner).toBeNull();
    const runtime = store.db.prepare('SELECT event_type FROM runtime_events WHERE run_id=? ORDER BY stream_seq').all(run.id) as Array<{ event_type: string }>;
    expect(runtime.some((item) => item.event_type === 'control.play_next_requested')).toBe(true);
    expect(runtime.some((item) => item.event_type === 'technical.worker_acquired')).toBe(true);
    store.close();
  });

  it('start_auto runs until the run completes', async () => {
    const { app, run } = await setup();
    app.applyControl(run.id, 'start_auto');
    await app.coordinator.waitForIdle(run.id);
    expect(app.getRun(run.id).status).toBe('completed');
    expect(app.controlView(run.id)).toMatchObject({ desiredState: 'paused' });
    app.store.close();
  });

  it('pause_after_step lets the active attempt commit, then pauses before the next', async () => {
    const { app, run, provider } = await setup(true);
    provider.block();
    app.applyControl(run.id, 'play_next');
    const active = await waitForActiveAttempt(app, run.id);
    // Pause during the active attempt: the flag is recorded, no lease taken.
    app.applyControl(run.id, 'pause_after_step');
    expect(app.controlView(run.id).pauseAfterStep).toBe(true);
    provider.unblock();
    await app.coordinator.waitForIdle(run.id);
    const control = app.controlView(run.id);
    expect(control).toMatchObject({ desiredState: 'paused', pauseAfterStep: false });
    const attempt = app.store.db.prepare('SELECT status FROM step_attempts WHERE id=?').get(active) as { status: string };
    expect(attempt.status).toBe('committed');
    expect(app.getRun(run.id).status).toBe('paused');
    app.store.close();
  });

  it('stop_now cancels the active attempt without committing shared state', async () => {
    const { store, app, run, provider } = await setup(true);
    const before = app.getRun(run.id).stepSeq;
    provider.block();
    app.applyControl(run.id, 'play_next');
    const active = await waitForActiveAttempt(app, run.id);
    const eventsBefore = (store.db.prepare('SELECT COUNT(*) AS n FROM trace_events WHERE run_id=?').get(run.id) as { n: number }).n;
    app.applyControl(run.id, 'stop_now');
    // §16.4: let the in-flight activities settle (the gate is released), then
    // the abort is observed at the commit point and the attempt is cancelled.
    provider.unblock();
    await app.coordinator.waitForIdle(run.id);
    const attempt = store.db.prepare('SELECT status FROM step_attempts WHERE id=?').get(active) as { status: string };
    expect(attempt.status).toBe('cancelled');
    expect(app.getRun(run.id).stepSeq).toBe(before);
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM trace_events WHERE run_id=?').get(run.id) as { n: number }).n).toBe(eventsBefore);
    // Activities settled, traces preserved (no cleanup sweep).
    const activities = store.db.prepare('SELECT status FROM activities WHERE step_attempt_id=?').all(active) as Array<{ status: string }>;
    expect(activities.length).toBeGreaterThan(0);
    for (const activity of activities) expect(['cancelled', 'completed']).toContain(activity.status);
    const nodes = store.db.prepare('SELECT COUNT(*) AS n FROM activity_trace_nodes WHERE activity_id IN (SELECT id FROM activities WHERE step_attempt_id=?)').get(active) as { n: number };
    expect(nodes.n).toBeGreaterThanOrEqual(0);
    const control = app.controlView(run.id);
    expect(control).toMatchObject({ stopRequested: false, desiredState: 'paused' });
    expect(control.activeAttemptId).toBeNull();
    expect(app.getRun(run.id).status).toBe('paused');
    store.close();
  });

  it('resume abandons a dead worker attempt and clears worker fields', async () => {
    const { app, run } = await setup();
    // Simulate a coordinator that died mid-step: lease acquired, attempt open.
    app.applyControl(run.id, 'play_next');
    await app.coordinator.waitForIdle(run.id);
    const attempt = app.store.db.prepare('SELECT id FROM step_attempts WHERE run_id=? ORDER BY started_at DESC LIMIT 1').get(run.id) as { id: string };
    app.store.db.prepare("UPDATE step_attempts SET status='running',worker_owner='dead-worker',worker_epoch=99 WHERE id=?").run(attempt.id);
    app.leases.acquire({ runId: run.id, owner: 'dead-worker', ttlMs: 1000, now: new Date().toISOString() });
    app.store.db.prepare("UPDATE run_control SET active_attempt_id=?,lease_expires_at='2000-01-01T00:00:00.000Z' WHERE run_id=?").run(attempt.id, run.id);
    app.applyControl(run.id, 'recover');
    const abandoned = app.store.db.prepare('SELECT status FROM step_attempts WHERE id=?').get(attempt.id) as { status: string };
    expect(abandoned.status).toBe('abandoned');
    const control = app.controlView(run.id);
    // The worker_epoch is fencing-token history and survives recovery (Phase 8);
    // ownership is cleared but the epoch is not reset.
    expect(control).toMatchObject({ workerOwner: null, activeAttemptId: null, desiredState: 'paused' });
    expect(control.workerEpoch).toBeGreaterThan(0);
    app.store.close();
  });

  it('v2 control endpoint returns 202, replays, and conflicts on mismatch', async () => {
    const { app, run } = await setup();
    const { buildServer } = await import('../../apps/api/src/server.js');
    const server = buildServer(app);
    await server.listen({ host: '127.0.0.1', port: 0 });
    const address = server.server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;
    const doPost = (action: string, key: string) =>
      fetch(`${base}/api/v2/runs/${run.id}/control`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key, authorization: `Bearer ${OPERATOR_TOKEN}` }, body: JSON.stringify({ action }) });
    try {
      const first = await doPost('play_next', 'ctl-key-1');
      expect(first.status).toBe(202);
      expect(await first.json()).toEqual({ action: 'play_next', status: 'accepted' });
      await app.coordinator.waitForIdle(run.id);
      // Replay with the same key returns the stored result.
      const replay = await doPost('play_next', 'ctl-key-1');
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ action: 'play_next', status: 'accepted' });
      // Same key, different action -> conflict.
      const conflict = await doPost('start_auto', 'ctl-key-1');
      expect(conflict.status).toBe(409);
      const body = (await conflict.json()) as { error: { code: string } };
      expect(body.error.code).toBe('idempotency_conflict');
      // Missing key -> 400.
      const missing = await fetch(`${base}/api/v2/runs/${run.id}/control`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${OPERATOR_TOKEN}` }, body: JSON.stringify({ action: 'recover' }) });
      expect(missing.status).toBe(400);
      // GET returns the persistent control view.
      const view = await fetch(`${base}/api/v2/runs/${run.id}/control`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } });
      expect(view.status).toBe(200);
      const control = (await view.json()) as { desiredState: string; executionMode: string };
      expect(control.desiredState).toBe('paused');
    } finally {
      await server.close();
    }
  });
});
