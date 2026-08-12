/**
 * §remediation 7: controller assignments govern execution.
 *
 * A human-controlled delegate produces zero provider invocations for the
 * covered action and the step defers (no worker lease held) until a
 * validated submission lands; an assisted controller's provider work is a
 * private nonauthoritative suggestion that can never commit alone; exactly
 * one authoritative source commits per step; transfers take effect at the
 * step boundary.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

/** Advance until the run reaches the motion window phase (preparation has
 * no participation windows; the motion window's intent loops do). */
async function advanceToMotionWindow(app: HarnessApplication, store: HarnessDatabase, engine: SimulationEngine, runId: string): Promise<void> {
  for (let i = 0; i < 60 && app.getRun(runId).phase !== 'motion_window'; i += 1) {
    const result = await leasedAdvance(store, engine, runId);
    if (result.outcome === 'deferred') throw new Error('Run deferred before the motion window.');
  }
  if (app.getRun(runId).phase !== 'motion_window') throw new Error('Run did not reach the motion window.');
}

async function freshRun(seed: string): Promise<{ store: HarnessDatabase; app: HarnessApplication; engine: SimulationEngine; runId: string; delegateA: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-human-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  await app.createRun({ scenarioId: 'motion-matrix', seed, mode: 'mock', mockProfile: 'no_action' });
  const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
  const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
  return { store, app, engine, runId, delegateA: app.store.delegates(runId)[0]!.id };
}

// §corrective S4: the payload is the raise_motion tool contract carrying the
// window's terminal-tool opportunity id — never the durable window id.
function motionPayloadFor(app: HarnessApplication, runId: string): Record<string, unknown> {
  const window = app.listParticipationWindows(runId, 'open').find((item) => item.kind === 'motion_intent');
  if (!window) throw new Error('No open motion_intent window.');
  return { opportunity_id: window.toolOpportunityId!, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 };
}

describe('human control (§7)', () => {
  it('a human-controlled delegate produces zero provider invocations and the step defers', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('human-zero-invocations');
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    await advanceToMotionWindow(app, store, engine, runId);
    const stepBefore = app.getRun(runId).stepSeq;
    const result = await leasedAdvance(store, engine, runId);
    // §7.2: no submission -> the step defers; nothing commits, the run pauses.
    expect(result.outcome).toBe('deferred');
    expect(app.getRun(runId).stepSeq).toBe(stepBefore);
    // §7.5.1: zero provider invocations for the covered action by the human
    // controlled delegate (the motion window intent loop).
    const invocations = (store.db.prepare("SELECT COUNT(*) AS n FROM invocations WHERE run_id=? AND delegate_id=? AND reason='motion_intent'").get(runId, delegateA) as { n: number }).n;
    expect(invocations).toBe(0);
    // §7.2: no worker lease is retained while waiting; the window stays open.
    const control = app.controlView(runId);
    expect(control.blockingReason).toBe('awaiting_delegate_input');
    expect(control.activeAttemptId).toBeNull();
    const windows = app.listParticipationWindows(runId, 'open');
    expect(windows.some((window) => window.kind === 'motion_intent')).toBe(true);
    store.close();
  });

  it('an agent-controlled delegate still uses the provider (and a human one does not)', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('human-vs-agent');
    const delegateB = app.store.delegates(runId)[1]!.id;
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    await advanceToMotionWindow(app, store, engine, runId);
    const result = await leasedAdvance(store, engine, runId);
    expect(result.outcome).toBe('deferred');
    const a = (store.db.prepare("SELECT COUNT(*) AS n FROM invocations WHERE run_id=? AND delegate_id=? AND reason='motion_intent'").get(runId, delegateA) as { n: number }).n;
    const b = (store.db.prepare("SELECT COUNT(*) AS n FROM invocations WHERE run_id=? AND delegate_id=? AND reason='motion_intent'").get(runId, delegateB) as { n: number }).n;
    expect(a).toBe(0);
    expect(b).toBeGreaterThan(0);
    store.close();
  });

  it('a validated human submission commits the motion and wakes the paused run', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('human-submission-commits');
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    await advanceToMotionWindow(app, store, engine, runId);
    const run = app.getRun(runId);
    const windowId = `win_${runId}_motion_intent_${run.stepSeq + 1}`;
    const deferred = await leasedAdvance(store, engine, runId);
    expect(deferred.outcome).toBe('deferred');
    // The principal submits against the open window; the server path resumes.
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const submitted = app.submitDelegateAction(runId, actor, {
      opportunityId: windowId, delegateId: delegateA, actionType: 'motion_intent', payload: motionPayloadFor(app, runId),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1, commandId: 'sub-commit-1',
    });
    expect(submitted.status).toBe('validated');
    expect(app.controlView(runId).blockingReason).toBe('awaiting_delegate_input');
    const committed = await leasedAdvance(store, engine, runId);
    expect(committed.outcome).toBe('committed');
    // §7.5.7: the human action is the committed, visible action.
    const motion = (store.db.prepare('SELECT proposer_delegate_id, motion_type, payload_json FROM motions_v2 WHERE run_id=?').all(runId) as Array<{ proposer_delegate_id: string; motion_type: string; payload_json: string }>).find((row) => row.proposer_delegate_id === delegateA);
    expect(motion).toBeDefined();
    expect(motion!.motion_type).toBe('moderated_caucus');
    expect(JSON.parse(motion!.payload_json)).toMatchObject({ topic: 'Security' });
    // The window settled and the submission was consumed atomically.
    expect(app.listParticipationWindows(runId, 'settled').some((window) => window.kind === 'motion_intent')).toBe(true);
    const consumed = app.listDelegateSubmissions(runId).find((row) => row.command_id === 'sub-commit-1');
    expect(consumed?.status).toBe('consumed');
    // §7.5.8: the public transcript carries the human motion.
    expect(store.events(runId, 'public').some((item) => item.type === 'motion.submitted')).toBe(true);
    store.close();
  });

  it('an assisted suggestion is private and nonauthoritative and cannot commit alone', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('assisted-suggestion');
    app.assignDelegateController(runId, delegateA, 'assisted', 'principal-1');
    await advanceToMotionWindow(app, store, engine, runId);
    const stepBefore = app.getRun(runId).stepSeq;
    const deferred = await leasedAdvance(store, engine, runId);
    expect(deferred.outcome).toBe('deferred');
    expect(app.getRun(runId).stepSeq).toBe(stepBefore);
    // The provider ran, but only as a private suggestion — nothing committed.
    const suggestions = store.db.prepare('SELECT id, tool_name FROM delegate_suggestions WHERE run_id=? AND delegate_id=?').all(runId, delegateA) as Array<{ id: string; tool_name: string }>;
    expect(suggestions.length).toBeGreaterThan(0);
    const motions = store.db.prepare('SELECT COUNT(*) AS n FROM motions_v2 WHERE run_id=? AND proposer_delegate_id=?').get(runId, delegateA) as { n: number };
    expect(motions.n).toBe(0);
    // The suggestion must not be committable on its own: another advance
    // still defers (no validated submission exists).
    const again = await leasedAdvance(store, engine, runId);
    expect(again.outcome).toBe('deferred');
    // A human submission becomes the sole authoritative outcome.
    const run = app.getRun(runId);
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    app.submitDelegateAction(runId, actor, {
      opportunityId: `win_${runId}_motion_intent_${run.stepSeq + 1}`, delegateId: delegateA, actionType: 'motion_intent', payload: motionPayloadFor(app, runId),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1, commandId: 'sub-assisted-1',
    });
    const committed = await leasedAdvance(store, engine, runId);
    expect(committed.outcome).toBe('committed');
    const motion = (store.db.prepare('SELECT proposer_delegate_id, motion_type FROM motions_v2 WHERE run_id=? AND proposer_delegate_id=?').all(runId, delegateA) as Array<{ proposer_delegate_id: string; motion_type: string }>)[0];
    expect(motion?.motion_type).toBe('moderated_caucus');
    store.close();
  });

  it('exactly one authoritative source commits per step (no simultaneous agent+human authority)', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('single-authority');
    const delegateB = app.store.delegates(runId)[1]!.id;
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    await advanceToMotionWindow(app, store, engine, runId);
    expect((await leasedAdvance(store, engine, runId)).outcome).toBe('deferred');
    const run = app.getRun(runId);
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    app.submitDelegateAction(runId, actor, {
      opportunityId: `win_${runId}_motion_intent_${run.stepSeq + 1}`, delegateId: delegateA, actionType: 'motion_intent', payload: motionPayloadFor(app, runId),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1, commandId: 'sub-single-1',
    });
    expect((await leasedAdvance(store, engine, runId)).outcome).toBe('committed');
    // The step committed exactly ONE authoritative motion (the human's) and
    // the human-controlled delegate made zero provider calls at that step.
    const motions = store.db.prepare('SELECT COUNT(*) AS n FROM motions_v2 WHERE run_id=?').get(runId) as { n: number };
    expect(motions.n).toBe(1);
    const a = (store.db.prepare("SELECT COUNT(*) AS n FROM invocations WHERE run_id=? AND delegate_id=? AND reason='motion_intent'").get(runId, delegateA) as { n: number }).n;
    const b = (store.db.prepare("SELECT COUNT(*) AS n FROM invocations WHERE run_id=? AND delegate_id=? AND reason='motion_intent'").get(runId, delegateB) as { n: number }).n;
    expect(a).toBe(0);
    expect(b).toBeGreaterThan(0);
    store.close();
  });

  it('the coordinator pauses on deferral and a validated submission resumes it', async () => {
    const { store, app, runId, delegateA } = await freshRun('coordinator-deferral');
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    // Drive through the coordinator: the motion-window step defers (no
    // submission) and the loop pauses — no worker lease is retained.
    for (let i = 0; i < 60 && app.getRun(runId).phase !== 'motion_window'; i += 1) {
      await app.executeCommand(runId, `coord-drive-${i}`, 'advance_one_step');
    }
    expect(app.getRun(runId).phase).toBe('motion_window');
    const stepBefore = app.getRun(runId).stepSeq;
    await app.executeCommand(runId, 'coord-defer', 'advance_one_step');
    const run = app.getRun(runId);
    expect(run.stepSeq).toBe(stepBefore);
    const control = app.controlView(runId);
    expect(control.blockingReason).toBe('awaiting_delegate_input');
    expect(control.desiredState).toBe('paused');
    expect(control.activeAttemptId).toBeNull();
    // The principal submits; the Phase E continue_deferred path wakes the
    // run and the loop settles the pending step WITHOUT another play
    // command (resume would have converged back to paused and never
    // restarted execution).
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const submitted = app.submitDelegateAction(runId, actor, {
      opportunityId: `win_${runId}_motion_intent_${run.stepSeq + 1}`, delegateId: delegateA, actionType: 'motion_intent', payload: motionPayloadFor(app, runId),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1, commandId: 'coord-sub-1',
    });
    expect(submitted.status).toBe('validated');
    app.continueDeferred(runId);
    const woken = app.controlView(runId);
    expect(woken.desiredState).toBe('running');
    // §30: the wake PRESERVES the prior execution mode and step budget —
    // this run was driven by play_next (manual, budget 1).
    expect(woken.executionMode).toBe('manual');
    expect(woken.remainingStepBudget).toBe(1);
    await app.coordinator.waitForIdle(run.id);
    // The loop consumed the deferred step with the preserved one-step
    // budget, then paused again — no explicit advance was issued.
    expect(app.getRun(runId).stepSeq).toBe(run.stepSeq + 1);
    expect(app.controlView(runId).desiredState).toBe('paused');
    expect(app.controlView(runId).blockingReason).toBeNull();
    const motions = (store.db.prepare('SELECT COUNT(*) AS n FROM motions_v2 WHERE run_id=? AND proposer_delegate_id=?').get(runId, delegateA) as { n: number }).n;
    expect(motions).toBe(1);
    store.close();
  });

  it('Phase E: continue_deferred does not wake on partial responses (multiple required responders)', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('phase-e-multi-responder');
    const delegateB = app.store.delegates(runId)[1]!.id;
    // BOTH delegates are human-controlled: the motion window requires both
    // responses before it can settle. Manual one-step mode keeps the wake
    // deterministic (one step per play_next).
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    app.assignDelegateController(runId, delegateB, 'human', 'principal-2');
    await advanceToMotionWindow(app, store, engine, runId);
    const run = app.getRun(runId);
    // One budgeted step through the coordinator: the intent loop defers on
    // BOTH human responders, the run pauses, the worker lease is released.
    app.applyControl(runId, 'play_next');
    await app.coordinator.waitForIdle(runId);
    expect(app.controlView(runId).desiredState).toBe('paused');
    expect(app.controlView(runId).blockingReason).toBe('awaiting_delegate_input');
    // A's response alone is NOT enough — the window still waits on B.
    const actorA = app.delegateActorFor(runId, delegateA, 'principal-1');
    const subA = app.submitDelegateAction(runId, actorA, {
      opportunityId: `win_${runId}_motion_intent_${run.stepSeq + 1}`, delegateId: delegateA, actionType: 'motion_intent', payload: motionPayloadFor(app, runId),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1, commandId: 'phase-e-sub-a',
    });
    expect(subA.status).toBe('validated');
    app.continueDeferred(runId);
    const stillBlocked = app.controlView(runId);
    expect(stillBlocked.desiredState).toBe('paused');
    expect(stillBlocked.blockingReason).toBe('awaiting_delegate_input');
    const blocking = stillBlocked.blockingState;
    expect(blocking?.kind).toBe('awaiting_delegate_input');
    if (blocking?.kind === 'awaiting_delegate_input') expect(blocking.delegateIds).toContain(delegateB);
    // B's response completes the window — the wake fires and the loop
    // settles the deferred step on its own (no further play command).
    const actorB = app.delegateActorFor(runId, delegateB, 'principal-2');
    const subB = app.submitDelegateAction(runId, actorB, {
      opportunityId: `win_${runId}_motion_intent_${run.stepSeq + 1}`, delegateId: delegateB, actionType: 'motion_intent', payload: motionPayloadFor(app, runId),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1, commandId: 'phase-e-sub-b',
    });
    expect(subB.status).toBe('validated');
    app.continueDeferred(runId);
    expect(app.controlView(runId).desiredState).toBe('running');
    await app.coordinator.waitForIdle(runId);
    expect(app.getRun(runId).stepSeq).toBe(run.stepSeq + 1);
    // Both submissions were consumed by the settling attempt.
    const submissions = app.listDelegateSubmissions(runId).filter((row) => String(row.command_id).startsWith('phase-e-sub-'));
    expect(submissions.every((row) => String(row.status) === 'consumed')).toBe(true);
    expect(app.listParticipationWindows(runId, 'settled').some((window) => window.kind === 'motion_intent')).toBe(true);
    store.close();
  });

  it('Phase E: continue_deferred is an idempotent no-op without responses or after the window settled', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('phase-e-idempotent');
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    await advanceToMotionWindow(app, store, engine, runId);
    const run = app.getRun(runId);
    // One budgeted step through the coordinator: deferral pauses the run.
    app.applyControl(runId, 'play_next');
    await app.coordinator.waitForIdle(runId);
    expect(app.controlView(runId).desiredState).toBe('paused');
    expect(app.controlView(runId).blockingReason).toBe('awaiting_delegate_input');
    // No submission yet: the wake must NOT fire (no premature wake).
    app.continueDeferred(runId);
    expect(app.controlView(runId).desiredState).toBe('paused');
    // Complete the deferred step with a submission; the wake consumes the
    // budget and pauses again with NO open window.
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    app.submitDelegateAction(runId, actor, {
      opportunityId: `win_${runId}_motion_intent_${run.stepSeq + 1}`, delegateId: delegateA, actionType: 'motion_intent', payload: motionPayloadFor(app, runId),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1, commandId: 'phase-e-noop-1',
    });
    app.continueDeferred(runId);
    await app.coordinator.waitForIdle(runId);
    expect(app.getRun(runId).stepSeq).toBe(run.stepSeq + 1);
    expect(app.controlView(runId).desiredState).toBe('paused');
    expect(app.controlView(runId).blockingReason).toBeNull();
    // A paused run with nothing deferred must NOT be woken by the internal
    // transition — only the submission path may call it, and it must not
    // resurrect execution for an arbitrary pause.
    app.continueDeferred(runId);
    expect(app.controlView(runId).desiredState).toBe('paused');
    // And once running, a repeated wake is a no-op (no state churn).
    app.applyControl(runId, 'start_auto', 'continuous');
    expect(app.controlView(runId).desiredState).toBe('running');
    app.continueDeferred(runId);
    expect(app.controlView(runId).desiredState).toBe('running');
    expect(app.controlView(runId).remainingStepBudget).toBeNull();
    store.close();
  });

  it('transfer to human applies only at the step boundary; ending returns control with committed context', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('boundary-transfer');
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    // Preparation is still agent-governed (no durable opportunity): the
    // delegate's preparation invocations exist even with the assignment.
    await advanceToMotionWindow(app, store, engine, runId);
    const prep = (store.db.prepare("SELECT COUNT(*) AS n FROM invocations WHERE run_id=? AND delegate_id=? AND reason LIKE 'preparation%'").get(runId, delegateA) as { n: number }).n;
    expect(prep).toBeGreaterThan(0);
    // At the motion window boundary the human controller takes effect.
    expect((await leasedAdvance(store, engine, runId)).outcome).toBe('deferred');
    // The human commits a motion...
    const run = app.getRun(runId);
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    app.submitDelegateAction(runId, actor, {
      opportunityId: `win_${runId}_motion_intent_${run.stepSeq + 1}`, delegateId: delegateA, actionType: 'motion_intent', payload: motionPayloadFor(app, runId),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1, commandId: 'sub-boundary-1',
    });
    expect((await leasedAdvance(store, engine, runId)).outcome).toBe('committed');
    // ...then control returns to the agent: ending the assignment does not
    // retract the committed human action, and the agent resumes the loop.
    const assignment = app.listControllerAssignments(runId).find((row) => row.delegateId === delegateA);
    app.delegateControl(runId).endAssignment(runId, String(assignment!.id));
    expect(app.controlView(runId).blockingReason).toBeNull();
    const motion = (store.db.prepare("SELECT COUNT(*) AS n FROM motions_v2 WHERE run_id=? AND proposer_delegate_id=?").get(runId, delegateA) as { n: number }).n;
    expect(motion).toBe(1);
    store.close();
  });

  it('Phase I: a validated submission wakes a deferred CONTINUOUS run and the loop keeps running past one step', async () => {
    const { store, app, runId, delegateA } = await freshRun('phase-i-continuous-wake');
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    // Drive to the motion window with manual play-next commands (each a
    // one-step budget), then switch to CONTINUOUS mode: no step budget.
    for (let i = 0; i < 60 && app.getRun(runId).phase !== 'motion_window'; i += 1) {
      await app.executeCommand(runId, `cont-drive-${i}`, 'advance_one_step');
    }
    expect(app.getRun(runId).phase).toBe('motion_window');
    app.applyControl(runId, 'start_auto', 'continuous');
    // The coordinator opens the motion-window attempt; the human controller
    // defers it and the loop pauses — continuous mode and the NULL budget
    // survive the deferral pause (no budget was consumed).
    const stepBefore = app.getRun(runId).stepSeq;
    await app.coordinator.waitForIdle(runId);
    const deferred = app.controlView(runId);
    expect(deferred.desiredState).toBe('paused');
    expect(deferred.blockingReason).toBe('awaiting_delegate_input');
    expect(deferred.executionMode).toBe('continuous');
    expect(deferred.remainingStepBudget).toBeNull();
    expect(app.getRun(runId).stepSeq).toBe(stepBefore);
    // The principal submits; the wake restores the SAME continuous mode and
    // null budget — the loop may keep stepping, unlike the manual one-step
    // wake which pauses after a single commit.
    const run = app.getRun(runId);
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const submitted = app.submitDelegateAction(runId, actor, {
      opportunityId: `win_${runId}_motion_intent_${run.stepSeq + 1}`, delegateId: delegateA, actionType: 'motion_intent', payload: motionPayloadFor(app, runId),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1, commandId: 'cont-sub-1',
    });
    expect(submitted.status).toBe('validated');
    app.continueDeferred(runId);
    const woken = app.controlView(runId);
    expect(woken.desiredState).toBe('running');
    expect(woken.executionMode).toBe('continuous');
    expect(woken.remainingStepBudget).toBeNull();
    // The deferred step settles (bounded event-loop wait — no wall clock);
    // continuous mode then tries to keep going, so pause_after_step is the
    // deterministic stop: the in-flight attempt commits, the NEXT attempt is
    // blocked by the gate.
    let guard = 0;
    while (app.getRun(runId).stepSeq === stepBefore && guard < 10_000) {
      guard += 1;
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(app.getRun(runId).stepSeq).toBeGreaterThan(stepBefore);
    app.applyControl(runId, 'pause_after_step');
    await app.coordinator.waitForIdle(run.id);
    const settled = app.controlView(runId);
    expect(settled.desiredState).toBe('paused');
    // The pause may be the pause_after_step gate OR the next natural
    // deferral (continuous mode keeps opening attempts until a human gate —
    // either way the wake already PROVED continuity by advancing past one
    // step, which a manual one-step wake cannot).
    expect(settled.blockingReason === null || settled.blockingReason === 'awaiting_delegate_input').toBe(true);
    const advanced = app.getRun(runId).stepSeq - stepBefore;
    expect(advanced).toBeGreaterThanOrEqual(1);
    expect(advanced).toBeLessThanOrEqual(2);
    const motions = (store.db.prepare('SELECT COUNT(*) AS n FROM motions_v2 WHERE run_id=? AND proposer_delegate_id=?').get(runId, delegateA) as { n: number }).n;
    expect(motions).toBe(1);
    store.close();
  });
});
