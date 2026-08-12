/**
 * §6: durable per-delegate pause/cancellation.
 *
 * The process-local preparationPauseRegistry is REMOVED. The executing
 * worker keeps only a local AbortController; the durable
 * delegate_execution_control row (desired_state + control_revision) is
 * authoritative. A worker captures the revision at opportunity start and
 * aborts only when a NEWER pause revision is observed — stale pause
 * signals can never cancel a later opportunity after Continue.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/leased-advance.js';
import type { ProviderAdapter, ProviderCallInput, ProviderCallResult } from '../../packages/providers/src/types.js';

interface PauseTestRig {
  store: HarnessDatabase;
  app: HarnessApplication;
  runId: string;
  root: string;
}

async function rig(seed: string): Promise<PauseTestRig> {
  const root = mkdtempSync(join(tmpdir(), 'mun-pause-'));
  const store = new HarnessDatabase(join(root, 'run.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed });
  return { store, app, runId: run.id, root };
}

/**
 * A provider that completes normally (delegating to the deterministic
 * happy_path mock) for everyone EXCEPT the blocked delegate, whose calls
 * hang until the composed abort signal fires.
 */
function blockingAdapter(blockedDelegate: string): ProviderAdapter & { blockCalls(): number; release(): void } {
  const mock = new DeterministicMockAdapter('happy_path');
  let calls = 0;
  let blocking = true;
  return {
    id: 'blocking-mock',
    countTokens: (input) => mock.countTokens(input),
    probe: (input) => mock.probe(input),
    async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
      // Once released (after Continue), the delegate's later opportunities
      // run normally through the deterministic mock.
      if (input.delegateId !== blockedDelegate || !blocking) return mock.complete(input);
      calls += 1;
      await new Promise<void>((resolveHang) => {
        const timer = setTimeout(resolveHang, 60_000);
        input.signal.addEventListener('abort', () => { clearTimeout(timer); resolveHang(); }, { once: true });
      });
      throw Object.assign(new Error('cancelled by the durable pause'), { kind: 'cancelled' });
    },
    blockCalls(): number { return calls; },
    release(): void { blocking = false; },
  };
}

function providerIncidents(store: HarnessDatabase, runId: string, delegateId: string): number {
  return Number((store.db.prepare('SELECT COUNT(*) AS n FROM preparation_provider_incidents WHERE run_id=? AND delegate_id=?').get(runId, delegateId) as { n: number }).n);
}

describe('§6 durable per-delegate pause', () => {
  it('aborts the in-flight provider request in-process, parks the delegate, and records no provider incident', async () => {
    const { store, app, runId } = await rig('pause-1');
    const [delegateA] = store.delegates(runId);
    if (!delegateA) throw new Error('expected a roster');
    const adapter = blockingAdapter(delegateA.id);
    const engine = new SimulationEngine(store, adapter);
    const advancing = leasedAdvance(store, engine, runId);
    // Wait until A's provider call is actually in flight.
    let waited = 0;
    while ((adapter as unknown as { blockCalls(): number }).blockCalls() < 1) {
      await new Promise((r) => setTimeout(r, 50));
      if (++waited > 100) throw new Error('The blocked provider call never started.');
    }
    const run = app.getRun(runId);
    const result = await app.preparationCommand(runId, {
      commandId: 'pause-A', action: 'pause', delegateIds: [delegateA.id],
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase,
    });
    const settled = await advancing;
    expect(settled.outcome).toBe('committed');
    const delegateAStatus = result.delegates.find((d) => d.delegateId === delegateA.id);
    expect(delegateAStatus?.status).toBe('paused');
    // The durable control row is authoritative.
    expect(store.delegateExecutionControl.observe(runId, delegateA.id)).toMatchObject({ desiredState: 'paused', controlRevision: 1 });
    // The abort was an OPERATOR pause, not a provider failure.
    expect(providerIncidents(store, runId, delegateA.id)).toBe(0);
    // B and C (same round) were not affected.
    for (const delegate of store.delegates(runId).filter((d) => d.id !== delegateA.id)) {
      const status = result.delegates.find((d) => d.delegateId === delegate.id)?.status;
      expect(['completed', 'ready', 'working']).toContain(status);
    }
    store.close();
  });

  it('observes a pause commanded through a second store (another process) and cancels its provider call', async () => {
    const { store, app, runId, root } = await rig('pause-2');
    const [delegateA] = store.delegates(runId);
    if (!delegateA) throw new Error('expected a roster');
    if (!delegateA) throw new Error('expected a roster');
    const adapter = blockingAdapter(delegateA.id);
    const engine = new SimulationEngine(store, adapter);
    const advancing = leasedAdvance(store, engine, runId);
    let waited = 0;
    while ((adapter as unknown as { blockCalls(): number }).blockCalls() < 1) {
      await new Promise((r) => setTimeout(r, 50));
      if (++waited > 100) throw new Error('The blocked provider call never started.');
    }
    // The HTTP command lands in ANOTHER process: only the durable row is
    // shared. A second store on the same file plays that process.
    const other = new HarnessDatabase(join(root, 'run.sqlite'));
    other.delegateExecutionControl.command(runId, delegateA.id, 'paused', 'operator_pause_via_other_process');
    const run = app.getRun(runId);
    // The other process's view of the run is identical (same DB).
    const otherRun = other.getRun(runId);
    if (!otherRun) throw new Error('expected the run through the second store');
    expect(otherRun.stepSeq).toBe(run.stepSeq);
    await advancing;
    expect(store.preparation.overview(runId).delegates.find((d) => d.delegateId === delegateA.id)?.status).toBe('paused');
    expect(providerIncidents(store, runId, delegateA.id)).toBe(0);
    other.close();
    store.close();
  });

  it('worker takeover does not lose pause state and a paused delegate never starts an opportunity', async () => {
    const { store, app, runId } = await rig('pause-3');
    const [delegateA] = store.delegates(runId);
    if (!delegateA) throw new Error('expected a roster');
    if (!delegateA) throw new Error('expected a roster');
    // Pause durably BEFORE any opportunity starts.
    app.preparationCommand(runId, {
      commandId: 'pause-before', action: 'pause', delegateIds: [delegateA.id],
      expectedStepSeq: app.getRun(runId).stepSeq, expectedPhase: app.getRun(runId).phase,
    });
    const adapter = blockingAdapter(delegateA.id);
    // A NEW worker (fresh lease + fresh engine) starts the round.
    const engine = new SimulationEngine(store, adapter);
    const result = await leasedAdvance(store, engine, runId);
    expect(result.outcome).toBe('committed');
    // A was skipped at opportunity start — the provider was never called.
    expect((adapter as unknown as { blockCalls(): number }).blockCalls()).toBe(0);
    expect(store.preparation.overview(runId).delegates.find((d) => d.delegateId === delegateA.id)?.status).toBe('paused');
    store.close();
  });

  it('restart preserves the paused state', async () => {
    const { store, app, runId, root } = await rig('pause-4');
    const [delegateA] = store.delegates(runId);
    if (!delegateA) throw new Error('expected a roster');
    if (!delegateA) throw new Error('expected a roster');
    app.preparationCommand(runId, {
      commandId: 'pause-restart', action: 'pause', delegateIds: [delegateA.id],
      expectedStepSeq: app.getRun(runId).stepSeq, expectedPhase: app.getRun(runId).phase,
    });
    store.close();
    // Restart: a brand-new store over the same database file.
    const restarted = new HarnessDatabase(join(root, 'run.sqlite'));
    expect(restarted.delegateExecutionControl.observe(runId, delegateA.id)).toMatchObject({ desiredState: 'paused', controlRevision: 1 });
    expect(restarted.preparation.overview(runId).delegates.find((d) => d.delegateId === delegateA.id)?.status).toBe('paused');
    restarted.close();
  });

  it('Continue permits a later opportunity and the old pause revision cannot cancel it', async () => {
    const { store, app, runId } = await rig('pause-5');
    const [delegateA] = store.delegates(runId);
    if (!delegateA) throw new Error('expected a roster');
    const adapter = blockingAdapter(delegateA.id);
    const engine = new SimulationEngine(store, adapter);
    // Round 1: pause A mid-flight.
    const advancing = leasedAdvance(store, engine, runId);
    let waited = 0;
    while ((adapter as unknown as { blockCalls(): number }).blockCalls() < 1) {
      await new Promise((r) => setTimeout(r, 50));
      if (++waited > 100) throw new Error('The blocked provider call never started.');
    }
    const run = app.getRun(runId);
    await app.preparationCommand(runId, {
      commandId: 'pause-A', action: 'pause', delegateIds: [delegateA.id],
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase,
    });
    await advancing;
    expect(store.preparation.overview(runId).delegates.find((d) => d.delegateId === delegateA.id)?.status).toBe('paused');
    const pausedRevision = store.delegateExecutionControl.observe(runId, delegateA.id).controlRevision;
    // Mark the run running (the round already settled) so the continue
    // command does not wake the coordinator into a lease race with the
    // test's worker.
    store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(runId);
    // Continue bumps the revision to 'running'.
    const resumed = await app.preparationCommand(runId, {
      commandId: 'continue-A', action: 'continue', delegateIds: [delegateA.id],
      expectedStepSeq: app.getRun(runId).stepSeq, expectedPhase: app.getRun(runId).phase,
    });
    expect(store.delegateExecutionControl.observe(runId, delegateA.id)).toMatchObject({ desiredState: 'running', controlRevision: pausedRevision + 1 });
    expect(resumed.delegates.find((d) => d.delegateId === delegateA.id)?.status).toBe('working');
    // Round 2: the later opportunity runs to completion — the stale pause
    // (older revision) cannot cancel it, and it settles normally.
    adapter.release();
    await leasedAdvance(store, engine, runId);
    expect(store.preparation.overview(runId).delegates.find((d) => d.delegateId === delegateA.id)?.status).not.toBe('paused');
    expect(providerIncidents(store, runId, delegateA.id)).toBe(0);
    store.close();
  });
});
