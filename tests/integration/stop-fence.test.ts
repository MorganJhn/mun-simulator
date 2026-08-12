/**
 * Phase B — cross-process stop_now correctness.
 *
 * The durable control row is the ONLY cross-process stop channel: a
 * stop_now accepted by a second application instance must invalidate the
 * in-flight attempt at the commit boundary (durable fence), the
 * coordinator polls the durable flag to abort its local controller, and
 * attempt activation atomically re-verifies the control row
 * (pause_after_step race).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, IntegrityVerifier } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

/** Bounded poll for a durable store condition. Real wall-clock cadence is
 * deliberate here: the cross-process test drives the application's own
 * provider HOLD seam (a wall-clock delay inside the mock adapter), so the
 * stop must land while the attempt is genuinely in flight — deterministic
 * fake time cannot substitute for the app-layer timer. */
async function waitForCondition(runId: string, predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 150 && !predicate(); i += 1) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 20);
    await promise;
  }
  expect(predicate(), `condition did not hold within the bounded wait (run ${runId})`).toBe(true);
}

async function freshRun(seed: string): Promise<{ store: HarnessDatabase; app: HarnessApplication; engine: SimulationEngine; runId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-stop-fence-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  await app.createRun({ scenarioId: 'motion-matrix', seed, mode: 'mock', mockProfile: 'no_action' });
  const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
  const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
  return { store, app, engine, runId };
}

describe('Phase B — durable stop_now fence (§4-§11)', () => {
  it('a durably accepted stop_now invalidates the commit at the fence (raw path)', async () => {
    const { store, app, engine, runId } = await freshRun('fence-deterministic');
    const stepBefore = app.getRun(runId).stepSeq;
    // stop_now is accepted while the run is idle — durable stop_requested=1.
    app.applyControl(runId, 'stop_now');
    expect(app.controlView(runId).stopRequested).toBe(true);
    // The activation gate refuses to open ANY new attempt on a stopped
    // run (atomic control-row check); the commit fence in the
    // cross-process test below guards attempts already in flight.
    const result = await leasedAdvance(store, engine, runId);
    expect(result.outcome).toBe('fenced');
    expect(app.getRun(runId).stepSeq).toBe(stepBefore);
    // Nothing opened: no attempt row, no resolution step, no committed
    // trace event. The stop stays durable until the operator acts.
    const attempts = store.db.prepare('SELECT COUNT(*) AS n FROM step_attempts WHERE run_id=?').get(runId) as { n: number };
    expect(attempts.n).toBe(0);
    const steps = store.db.prepare('SELECT COUNT(*) AS n FROM resolution_steps WHERE run_id=?').get(runId) as { n: number };
    expect(steps.n).toBe(0);
    expect(app.controlView(runId).activeAttemptId).toBeNull();
    expect(app.controlView(runId).stopRequested).toBe(true);
    // The run remains usable: play_next clears the stop and the next
    // attempt commits normally.
    app.applyControl(runId, 'play_next');
    await app.coordinator.waitForIdle(runId);
    expect(app.getRun(runId).stepSeq).toBe(stepBefore + 1);
    expect(app.controlView(runId).stopRequested).toBe(false);
    store.close();
  });

  it('a stop_now from a second application instance prevents the in-flight attempt from committing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-stop-cross-'));
    const dbPath = join(root, 'db.sqlite');
    process.env.MUN_E2E_HOLD_SEED = 'stop-cross';
    process.env.MUN_E2E_HOLD_MS = '2500';
    try {
      // Process A: creates the run and starts a step whose provider call
      // blocks for 2.5s (the e2e hold seam).
      const storeA = new HarnessDatabase(dbPath);
      const appA = new HarnessApplication(storeA, SCENARIOS, join(root, 'exports'));
      await appA.createRun({ scenarioId: 'motion-matrix', seed: 'stop-cross', mode: 'mock', mockProfile: 'no_action' });
      const runId = (storeA.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
      const stepBefore = appA.getRun(runId).stepSeq;
      const advancing = appA.executeCommand(runId, 'cross-advance', 'advance_one_step');
      // Wait until the attempt is durably open and in flight.
      await waitForCondition(runId, () => appA.controlView(runId).activeAttemptId !== null);
      // Process B — a second application instance on the SAME database —
      // accepts stop_now. A's local AbortController never fires.
      const storeB = new HarnessDatabase(dbPath);
      const appB = new HarnessApplication(storeB, SCENARIOS, join(root, 'exports-b'));
      appB.applyControl(runId, 'stop_now');
      const stopped = appB.controlView(runId);
      expect(stopped.stopRequested).toBe(true);
      expect(stopped.desiredState).toBe('paused');
      // A's provider returns; the DURABLE commit fence rejects the commit.
      const result = await advancing;
      expect(typeof result === 'object' && result !== null && 'outcome' in result && String(result.outcome)).toBe('cancelled');
      // No authoritative commit: step_seq unchanged, no resolution step,
      // no authoritative trace event from the attempted resolution.
      expect(appA.getRun(runId).stepSeq).toBe(stepBefore);
      const steps = storeA.db.prepare('SELECT COUNT(*) AS n FROM resolution_steps WHERE run_id=?').get(runId) as { n: number };
      expect(steps.n).toBe(0);
      const committedEvents = storeA.db.prepare('SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND step_id IS NOT NULL').get(runId) as { n: number };
      expect(committedEvents.n).toBe(0);
      // The attempt was terminalized as cancelled (never left running).
      const attempts = storeA.db.prepare('SELECT status FROM step_attempts WHERE run_id=?').all(runId) as Array<{ status: string }>;
      expect(attempts.length).toBeGreaterThan(0);
      expect(attempts.every((row) => row.status === 'cancelled')).toBe(true);
      // Run paused at the previous checkpoint, stop cleared, lease released.
      const control = appB.controlView(runId);
      expect(control.desiredState).toBe('paused');
      expect(control.stopRequested).toBe(false);
      expect(control.workerOwner).toBeNull();
      expect(control.activeAttemptId).toBeNull();
      // Integrity checks pass.
      const integrity = new IntegrityVerifier(storeA.db).integrity(runId);
      expect(integrity.ok).toBe(true);
      storeA.close();
      storeB.close();
    } finally {
      delete process.env.MUN_E2E_HOLD_SEED;
      delete process.env.MUN_E2E_HOLD_MS;
    }
  });

  it('attempt activation atomically re-verifies the control row (pause_after_step race)', async () => {
    const { store, app, engine, runId } = await freshRun('pause-gate');
    // (a) desired_state=paused: a coordinator-gated advance must refuse to
    // open an attempt — the pause intent landed between loop read and open.
    const blocked = await leasedAdvance(store, engine, runId, { controlGate: true });
    expect(blocked.outcome).toBe('fenced');
    expect(app.getRun(runId).stepSeq).toBe(0);
    expect(app.controlView(runId).activeAttemptId).toBeNull();
    // (b) pause_after_step set mid-attempt: the NEXT activation is blocked
    // even though desired_state is running.
    app.control.update(runId, { desiredState: 'running', pauseAfterStep: true });
    const flagged = await leasedAdvance(store, engine, runId, { controlGate: true });
    expect(flagged.outcome).toBe('fenced');
    expect(app.controlView(runId).activeAttemptId).toBeNull();
    // (c) a plain running control row opens normally — the gate does not
    // over-block benign states.
    app.control.update(runId, { desiredState: 'running', pauseAfterStep: false });
    const ok = await leasedAdvance(store, engine, runId, { controlGate: true });
    expect(ok.outcome).toBe('committed');
    expect(app.getRun(runId).stepSeq).toBe(1);
    store.close();
  });
});
