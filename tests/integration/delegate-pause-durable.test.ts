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
  it('projects the latest failed preparation attempt as a run-level stop signal', async () => {
    const { store, runId } = await rig('prep-stop-signal');
    const [delegateA, delegateB] = store.delegates(runId);
    if (!delegateA || !delegateB) throw new Error('expected two delegates');
    const startedAt = '2026-08-13T00:00:00.000Z';
    const finishedAt = '2026-08-13T00:01:00.000Z';
    store.preparation.ensureRun(runId, 48_000);
    store.insertAttempt('sat_stop_signal', runId, null, 1, 'preparation', 'research_assignment', 'failed', 'test-worker', 1, 1, 1, startedAt, finishedAt, JSON.stringify({ message: 'Tool web_search is not read-only.' }));
    store.insertActivity('act_stop_a', runId, 'sat_stop_signal', null, null, null, null, delegateA.id, 'research_delegate', 'scheduler', null, 'failed', 'failure', null, 'Tool web_search is not read-only.', 1, 1, startedAt, finishedAt);
    store.insertActivity('act_stop_b', runId, 'sat_stop_signal', null, null, null, null, delegateB.id, 'research_delegate', 'scheduler', null, 'abandoned', null, null, null, 1, 1, startedAt, finishedAt);
    store.db.prepare("UPDATE runs SET status='failed' WHERE id=?").run(runId);
    expect(store.preparation.overview(runId).stop).toEqual({ kind: 'run_failed', attemptId: 'sat_stop_signal', message: 'Tool web_search is not read-only.', occurredAt: finishedAt, affectedDelegateIds: [delegateA.id, delegateB.id] });
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    expect(store.preparation.overview(runId).stop).toBeUndefined();
    store.db.prepare("UPDATE runs SET status='failed' WHERE id=?").run(runId);
    store.db.prepare("UPDATE step_attempts SET failure_json='not json' WHERE id='sat_stop_signal'").run();
    expect(store.preparation.overview(runId).stop?.message).toBe('Preparation stopped because the run failed.');
    store.close();
  });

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

  it('§12.3: a pause commanded mid conference listener-batch aborts the in-flight call, defers the step, and records no incident', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-pause-conf-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const script: Record<number, { motionType: 'moderated_caucus'; topic: string; totalDurationSeconds: number; speakerTimeSeconds: number }> = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [
        index + 1,
        { motionType: 'moderated_caucus' as const, topic: 'Working paper verification', totalDurationSeconds: 120, speakerTimeSeconds: 30 },
      ]),
    );
    const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'pause-conf-1', mockScripting: { motionByRosterPosition: script } });
    const runId = run.id;
    // Drive to the moderated caucus listener_batch stage (one step per
    // advance; the review hold is resolved by the automation path).
    let guard = 0;
    for (;;) {
      const state = store.state(runId) as { activeSession?: { kind?: string; stage?: string } | null };
      if (state.activeSession?.kind === 'moderated_caucus' && state.activeSession.stage === 'listener_batch') break;
      const outcome = (await app.advanceOneStep(runId)) as { outcome: string };
      if (outcome.outcome === 'completed' || ++guard > 400) throw new Error('never reached the moderated listener batch');
    }
    const speakerId = (store.state(runId) as { activeSession: { currentSpeakerId: string } }).activeSession.currentSpeakerId;
    const listener = store.delegates(runId).find((delegate) => delegate.id !== speakerId);
    if (!listener) throw new Error('expected a listener roster');
    const adapter = blockingAdapter(listener.id);
    const engine = new SimulationEngine(store, adapter);
    const advancing = leasedAdvance(store, engine, runId);
    let waited = 0;
    while ((adapter as unknown as { blockCalls(): number }).blockCalls() < 1) {
      await new Promise((r) => setTimeout(r, 50));
      if (++waited > 100) throw new Error('The listener provider call never started.');
    }
    // Cross-process pause: commanded through a SECOND store while the
    // listener's provider call is in flight.
    const second = new HarnessDatabase(join(root, 'db.sqlite'));
    const stepBefore = app.getRun(runId).stepSeq;
    second.delegateExecutionControl.command(runId, listener.id, 'paused', 'operator_pause');
    const settled = await advancing;
    expect(settled.outcome).toBe('deferred'); // the attempt abandons, the run parks at the boundary
    expect(providerIncidents(store, runId, listener.id)).toBe(0); // an operator pause, never a provider incident
    expect(app.getRun(runId).stepSeq).toBe(stepBefore); // nothing committed
    // Continue the listener → the batch completes and the session advances.
    second.delegateExecutionControl.command(runId, listener.id, 'running', 'operator_continue');
    adapter.release();
    const resumed = (await app.advanceOneStep(runId)) as { outcome: string };
    expect(resumed.outcome).toBe('committed');
    expect(app.getRun(runId).stepSeq).toBeGreaterThan(stepBefore);
    second.close();
    store.close();
  });

  it('§12.3: a rollback preserves the durable pause — the paused delegate still gates the next opportunity', async () => {
    const { store, app, runId } = await rig('pause-rb');
    const [delegateA] = store.delegates(runId);
    if (!delegateA) throw new Error('expected a roster');
    // Drive until the run parks at the session hold (the preparation
    // checkpoint is written when the first session is scheduled).
    let steps = 0;
    for (;;) {
      const view = app.getRun(runId);
      if (view.status === 'paused' && view.phase === 'session_hold') break;
      if (steps++ > 80) throw new Error(`The run never reached session_hold (phase ${view.phase}, status ${view.status}).`);
      await app.executeCommand(runId, `drive-pause-rb-${steps}`, 'advance_one_step');
    }
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string } | undefined;
    expect(checkpoint).toBeDefined();
    // An operator pauses A (durable row); then the run is rolled back to
    // the preparation checkpoint.
    store.delegateExecutionControl.command(runId, delegateA.id, 'paused', 'operator_pause');
    const before = app.getRun(runId);
    const scheduledInstanceId = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
    app.rollbackJourney(runId, checkpoint!.id, {
      expectedStepSeq: before.stepSeq,
      expectedPhase: before.phase,
      expectedActiveBranchId: before.activeBranchId ?? '',
      expectedScheduledSessionInstanceId: scheduledInstanceId,
    });
    // The durable control row is untouched by rollback (it is keyed on the
    // run, not the branch) — A stays paused at the same revision.
    expect(store.delegateExecutionControl.observe(runId, delegateA.id)).toMatchObject({ desiredState: 'paused', controlRevision: 1 });
    // The next opportunity (post-rollback the run is parked at the
    // session hold — resolve it with the same durable Journey continue
    // the operator UI uses, then advance): A's provider call is never
    // made — the durable pause gates it before the invocation starts, and
    // the step defers (the run parks at the boundary) until Continue.
    const fresh = app.getRun(runId);
    app.continueJourney(runId, {
      expectedStepSeq: fresh.stepSeq, expectedPhase: fresh.phase,
      expectedActiveBranchId: fresh.activeBranchId ?? '', expectedScheduledSessionInstanceId: null,
    });
    const adapter = blockingAdapter(delegateA.id);
    const engine = new SimulationEngine(store, adapter);
    // Advance 1: the conference reset step commits (no delegate calls).
    const reset = await leasedAdvance(store, engine, runId);
    expect(reset.outcome).toBe('committed');
    // Advance 2: the motion window opens A's opportunity — the durable
    // pause gates it before the invocation starts, and the step defers
    // (the run parks at the boundary) until Continue.
    const stepBeforeDefer = app.getRun(runId).stepSeq;
    const settled = await leasedAdvance(store, engine, runId);
    expect(settled.outcome).toBe('deferred');
    expect((adapter as unknown as { blockCalls(): number }).blockCalls()).toBe(0);
    expect(providerIncidents(store, runId, delegateA.id)).toBe(0);
    expect(app.getRun(runId).stepSeq).toBe(stepBeforeDefer);
    store.close();
  });
});
