/**
 * Corrective revision C (§4): runs.status is RUNTIME LIFECYCLE, not mode.
 *
 * Before this revision the coordinator suppressed runStatusRunning /
 * pauseRunStatus for executionMode === 'manual', so a manual play_next step
 * executed with runs.status stuck at 'paused' — the Run details header and
 * the Play-by-Play panel both lied while an authoritative attempt was
 * actively executing, and no run.status_changed events accompanied manual
 * steps.
 *
 * Under the revision:
 * - a manual attempt transitions runs.status paused → running when the
 *   coordinator starts it and running → paused when it settles;
 * - run.status_changed spine events accompany BOTH directions of every
 *   manual step;
 * - stop_now during a manual attempt aborts it, clears the flag and pauses
 *   on the checkpoint, preserving the unconsumed step budget;
 * - the deferred-wake path (continue_deferred) preserves the manual mode
 *   and budget across the wake (already covered in human-control.test.ts —
 *   this file asserts the STATUS transitions around it).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult, type TokenCountMethod } from '../../packages/providers/src/index.js';

const OPERATOR_TOKEN = 'revision-c-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

/** Provider that blocks every call until released (holds a step open). */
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

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-revc-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const provider = new GatedProvider(new DeterministicMockAdapter('happy_path'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { engineFactory: () => new SimulationEngine(store, provider) });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'revision-c' });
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

describe('revision C: runs.status lifecycle for manual execution', () => {
  it('a manual play_next step reports running while the attempt executes and paused on settle, with status events both ways', async () => {
    const { store, app, run, provider } = await setup();
    const statusChanges: Array<{ from: string; to: string }> = [];
    const off = app.spine.subscribe((event) => {
      if (event.eventType === 'run.status_changed' && event.runId === run.id) {
        statusChanges.push({ from: String((event.payload as { from?: unknown }).from), to: String((event.payload as { to?: unknown }).to) });
      }
    });
    const stepBefore = app.getRun(run.id).stepSeq;
    expect(app.getRun(run.id).status).toBe('paused');

    provider.block();
    app.acceptControl('revc-manual-1', run.id, 'play_next');
    await waitForActiveAttempt(app, run.id);

    // THE core assertion of revision C: while the manual attempt is
    // actively executing (provider call in flight), the run status is
    // running — not the old mode-suppressed 'paused'.
    expect(app.getRun(run.id).status).toBe('running');
    expect(app.controlView(run.id).executionMode).toBe('manual');
    expect(statusChanges.some((change) => change.to === 'running')).toBe(true);

    provider.unblock();
    await app.coordinator.waitForIdle(run.id);

    // Settled: one step committed, budget consumed, status paused again.
    expect(app.getRun(run.id).status).toBe('paused');
    expect(app.getRun(run.id).stepSeq).toBe(stepBefore + 1);
    expect(app.controlView(run.id)).toMatchObject({ desiredState: 'paused', remainingStepBudget: 0, executionMode: 'manual' });
    // Manual steps emit run.status_changed BOTH ways (§4).
    expect(statusChanges).toContainEqual({ from: 'paused', to: 'running' });
    expect(statusChanges).toContainEqual({ from: 'running', to: 'paused' });
    off();
    store.close();
  });

  it('stop_now during a manual attempt returns status to paused, clears the stop flag and preserves the budget', async () => {
    const { store, app, run, provider } = await setup();
    const stepBefore = app.getRun(run.id).stepSeq;
    provider.block();
    app.acceptControl('revc-stop-1', run.id, 'play_next');
    const active = await waitForActiveAttempt(app, run.id);
    // The attempt is mid-flight; stop_now must abort it like any other mode.
    expect(app.getRun(run.id).status).toBe('running');
    app.applyControl(run.id, 'stop_now');
    provider.unblock();
    await app.coordinator.waitForIdle(run.id);

    const attempt = store.db.prepare('SELECT status FROM step_attempts WHERE id=?').get(active) as { status: string };
    expect(attempt.status).toBe('cancelled');
    expect(app.getRun(run.id).stepSeq).toBe(stepBefore); // nothing committed.
    expect(app.getRun(run.id).status).toBe('paused');
    expect(app.controlView(run.id)).toMatchObject({ stopRequested: false, desiredState: 'paused' });
    // Nothing committed → the one-step manual budget is preserved.
    expect(app.controlView(run.id).remainingStepBudget).toBe(1);
    store.close();
  });

  it('a deferred manual step pauses with status paused; the continue_deferred wake runs with status running then pauses again', async () => {
    const { store, app, run } = await setup();
    // Drive to the motion window with plain advance commands.
    for (let index = 0; index < 60 && app.getRun(run.id).phase !== 'motion_window'; index += 1) {
      await app.executeCommand(run.id, `revc-drive-${index}`, 'advance_one_step');
    }
    expect(app.getRun(run.id).phase).toBe('motion_window');
    const stepBefore = app.getRun(run.id).stepSeq;
    // A human-controlled delegate makes the motion step defer (no submission).
    const delegate = store.delegates(run.id)[0]!.id;
    app.assignDelegateController(run.id, delegate, 'human', 'principal-1');
    await app.executeCommand(run.id, 'revc-defer', 'advance_one_step');
    expect(app.getRun(run.id).stepSeq).toBe(stepBefore);
    expect(app.getRun(run.id).status).toBe('paused');
    const control = app.controlView(run.id);
    expect(control.blockingReason).toBe('awaiting_delegate_input');
    expect(control.desiredState).toBe('paused');
    expect(control.executionMode).toBe('manual');
    expect(control.remainingStepBudget).toBe(1);

    // The principal submits; the wake preserves manual mode + budget and the
    // coordinator executes with status running, then pauses on settle.
    const currentRun = app.getRun(run.id);
    const window = app.listParticipationWindows(run.id, 'open').find((item) => item.kind === 'motion_intent');
    if (!window) throw new Error('No open motion_intent window.');
    const actor = app.delegateActorFor(run.id, delegate, 'principal-1');
    const submitted = app.submitDelegateAction(run.id, actor, {
      // The submission names the WINDOW row id; the terminal payload names
      // the tool opportunity id (see motionPayloadFor in human-control).
      opportunityId: `win_${run.id}_motion_intent_${currentRun.stepSeq + 1}`, delegateId: delegate, actionType: 'motion_intent', payload: {
        opportunity_id: window.toolOpportunityId!, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60,
      },
      expectedStepSeq: currentRun.stepSeq, expectedPhase: currentRun.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1, commandId: 'revc-sub-1',
    });
    expect(submitted.status).toBe('validated');
    app.continueDeferred(run.id);
    const woken = app.controlView(run.id);
    expect(woken.desiredState).toBe('running');
    expect(woken.executionMode).toBe('manual');
    expect(woken.remainingStepBudget).toBe(1);
    // The woken loop sets status running at attempt start…
    expect(app.getRun(run.id).status).toBe('running');
    await app.coordinator.waitForIdle(run.id);
    // …and pauses on the checkpoint with the step committed.
    expect(app.getRun(run.id).status).toBe('paused');
    expect(app.getRun(run.id).stepSeq).toBe(stepBefore + 1);
    expect(app.controlView(run.id).blockingReason).toBeNull();
    store.close();
  });
});
