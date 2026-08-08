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
import { SimulationEngine } from '../../packages/engine/src/index.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';

const SCENARIOS = resolve(process.cwd(), 'scenarios');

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
    const { store, app, engine, runId, delegateA } = await freshRun('coordinator-deferral');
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
    // The principal submits; the server-side resume path wakes the run and
    // the human motion commits.
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const submitted = app.submitDelegateAction(runId, actor, {
      opportunityId: `win_${runId}_motion_intent_${run.stepSeq + 1}`, delegateId: delegateA, actionType: 'motion_intent', payload: motionPayloadFor(app, runId),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: 1,
      expectedContextVersion: 1, commandId: 'coord-sub-1',
    });
    expect(submitted.status).toBe('validated');
    const blocked = app.controlView(runId);
    if (blocked.blockingReason === 'awaiting_delegate_input' && blocked.desiredState === 'paused') app.applyControl(runId, 'resume');
    await app.coordinator.waitForIdle(run.id);
    await app.executeCommand(runId, 'coord-commit', 'advance_one_step');
    expect(app.getRun(runId).stepSeq).toBe(run.stepSeq + 1);
    const motions = (store.db.prepare('SELECT COUNT(*) AS n FROM motions_v2 WHERE run_id=? AND proposer_delegate_id=?').get(runId, delegateA) as { n: number }).n;
    expect(motions).toBe(1);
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
});
