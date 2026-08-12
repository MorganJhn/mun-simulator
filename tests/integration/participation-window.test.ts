/**
 * §remediation 8: durable participation-window lifecycle.
 *
 * Windows stay open while policy requires more responses, record the
 * required responder set (exposed to the authorized UI) and derive the
 * received set from validated/consumed submissions, reject stale revisions,
 * replay duplicate command ids exactly, and normalize human submissions
 * through the same typed terminal-tool contract as agent actions. A
 * human-controlled delegate never executes Chair commands.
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

async function advanceToMotionWindow(app: HarnessApplication, store: HarnessDatabase, engine: SimulationEngine, runId: string): Promise<void> {
  for (let i = 0; i < 60 && app.getRun(runId).phase !== 'motion_window'; i += 1) {
    await leasedAdvance(store, engine, runId);
  }
  if (app.getRun(runId).phase !== 'motion_window') throw new Error('Run did not reach the motion window.');
}

async function freshRun(seed: string, mockProfile: 'no_action' | 'happy_path' = 'no_action'): Promise<{ store: HarnessDatabase; app: HarnessApplication; engine: SimulationEngine; runId: string; delegateA: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-window-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  await app.createRun({ scenarioId: 'motion-matrix', seed, mode: 'mock', mockProfile });
  const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
  const engine = new SimulationEngine(store, new DeterministicMockAdapter(mockProfile, {}));
  return { store, app, engine, runId, delegateA: app.store.delegates(runId)[0]!.id };
}

// §corrective S4: the payload is the raise_motion tool contract — the
// opportunity_id must be the window's terminal-tool opportunity id, never
// the durable window id.
const motionPayload = (opportunityId: string) => ({ opportunity_id: opportunityId, motion_type: 'moderated_caucus', topic: 'Security', total_duration_seconds: 180, speaker_time_seconds: 60 });

describe('participation-window lifecycle (§8)', () => {
  it('keeps a window open after one delegate finishes when the policy requires more responses', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('window-stays-open');
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    await advanceToMotionWindow(app, store, engine, runId);
    const stepBefore = app.getRun(runId).stepSeq;
    const deferred = await leasedAdvance(store, engine, runId);
    expect(deferred.outcome).toBe('deferred');
    expect(app.getRun(runId).stepSeq).toBe(stepBefore);
    // The window exists, is open, and exposes the required responder set
    // (§8.3: authorized UI can show who must still act).
    const window = app.listParticipationWindows(runId, 'open').find((item) => item.kind === 'motion_intent');
    expect(window).toBeDefined();
    const delegates = app.store.delegates(runId).map((delegate) => delegate.id);
    expect(window!.requiredDelegateIds.sort()).toEqual([...delegates].sort());
    expect(window!.receivedDelegateIds).toEqual([]);
    // No worker lease is retained while awaiting mandatory input.
    const control = app.controlView(runId);
    expect(control.blockingReason).toBe('awaiting_delegate_input');
    expect(control.activeAttemptId).toBeNull();
    // The agent delegates finished their loops, yet the window stays open —
    // the step must not commit until the human response lands.
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const submitted = app.submitDelegateAction(runId, actor, {
      opportunityId: window!.id, delegateId: delegateA, actionType: 'motion_intent', payload: motionPayload(window!.toolOpportunityId!),
      expectedStepSeq: stepBefore, expectedPhase: app.getRun(runId).phase, expectedSessionId: null, expectedOpportunityRevision: window!.revision,
      expectedContextVersion: window!.contextVersion, commandId: 'window-commit-1',
    });
    expect(submitted.status).toBe('validated');
    // The window now shows the human responder as received.
    const afterSubmit = app.listParticipationWindows(runId, 'open').find((item) => item.kind === 'motion_intent')!;
    expect(afterSubmit.receivedDelegateIds).toContain(delegateA);
    const committed = await leasedAdvance(store, engine, runId);
    expect(committed.outcome).toBe('committed');
    // A resumed settlement used a NEW attempt: the committed step differs
    // from the abandoned one (§8.6: new attempt, new fencing epoch).
    const step = (store.db.prepare('SELECT id, step_seq FROM resolution_steps WHERE run_id=? ORDER BY step_seq DESC LIMIT 1').get(runId) as { id: string; step_seq: number });
    expect(step.step_seq).toBe(stepBefore + 1);
    expect(app.listParticipationWindows(runId, 'settled').some((item) => item.kind === 'motion_intent')).toBe(true);
    store.close();
  });

  it('replays a duplicate command id exactly and 409s a same-id different-content submission', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('window-idempotency');
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    await advanceToMotionWindow(app, store, engine, runId);
    const run = app.getRun(runId);
    const windowId = `win_${runId}_motion_intent_${run.stepSeq + 1}`;
    await leasedAdvance(store, engine, runId);
    const actor = app.delegateActorFor(runId, delegateA, 'principal-1');
    const window = app.listParticipationWindows(runId, 'open').find((item) => item.kind === 'motion_intent')!;
    const first = app.submitDelegateAction(runId, actor, {
      opportunityId: windowId, delegateId: delegateA, actionType: 'motion_intent', payload: motionPayload(window.toolOpportunityId!),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: window.revision,
      expectedContextVersion: window.contextVersion, commandId: 'window-replay-1',
    });
    expect(first.status).toBe('validated');
    // Exact replay: same command id + same payload -> the same row, no insert.
    const replay = app.submitDelegateAction(runId, actor, {
      opportunityId: windowId, delegateId: delegateA, actionType: 'motion_intent', payload: motionPayload(window.toolOpportunityId!),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: window.revision,
      expectedContextVersion: window.contextVersion, commandId: 'window-replay-1',
    });
    expect(replay.id).toBe(first.id);
    expect(replay.status).toBe('validated');
    expect(app.listDelegateSubmissions(runId)).toHaveLength(1);
    // Same command id, different content -> a stable 409, nothing recorded.
    expect(() => app.submitDelegateAction(runId, actor, {
      opportunityId: windowId, delegateId: delegateA, actionType: 'motion_intent', payload: { ...motionPayload(window.toolOpportunityId!), topic: 'Different' },
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: window.revision,
      expectedContextVersion: window.contextVersion, commandId: 'window-replay-1',
    })).toThrow('already used');
    expect(app.listDelegateSubmissions(runId)).toHaveLength(1);
    store.close();
  });

  it('normalizes a human submission to the same typed tool contract an agent produces', async () => {
    // Human version: the submission payload is the plain raise_motion
    // arguments; the committed motion is the normalized contract.
    const human = await freshRun('normalize-human', 'no_action');
    human.app.assignDelegateController(human.runId, human.delegateA, 'human', 'principal-1');
    await advanceToMotionWindow(human.app, human.store, human.engine, human.runId);
    const run = human.app.getRun(human.runId);
    const windowId = `win_${human.runId}_motion_intent_${run.stepSeq + 1}`;
    await leasedAdvance(human.store, human.engine, human.runId);
    const window = human.app.listParticipationWindows(human.runId, 'open').find((item) => item.kind === 'motion_intent')!;
    const actor = human.app.delegateActorFor(human.runId, human.delegateA, 'principal-1');
    const submitted = human.app.submitDelegateAction(human.runId, actor, {
      opportunityId: windowId, delegateId: human.delegateA, actionType: 'motion_intent', payload: motionPayload(window.toolOpportunityId!),
      expectedStepSeq: run.stepSeq, expectedPhase: run.phase, expectedSessionId: null, expectedOpportunityRevision: window.revision,
      expectedContextVersion: window.contextVersion, commandId: 'normalize-human-1',
    });
    expect(submitted.status).toBe('validated');
    await leasedAdvance(human.store, human.engine, human.runId);
    const humanMotion = (human.store.db.prepare('SELECT motion_type, payload_json FROM motions_v2 WHERE run_id=?').all(human.runId) as Array<{ motion_type: string; payload_json: string }>).find((row) => row.motion_type === 'moderated_caucus');
    expect(humanMotion).toBeDefined();
    // Agent version: the default mock raises the same moderated_caucus
    // motion through the ordinary provider tool-call path.
    const agent = await freshRun('normalize-agent', 'happy_path');
    await advanceToMotionWindow(agent.app, agent.store, agent.engine, agent.runId);
    await leasedAdvance(agent.store, agent.engine, agent.runId);
    const agentMotion = (agent.store.db.prepare("SELECT motion_type, payload_json FROM motions_v2 WHERE run_id=? AND motion_type='moderated_caucus'").all(agent.runId) as Array<{ motion_type: string; payload_json: string }>)[0];
    expect(agentMotion).toBeDefined();
    // Same normalized schema: identical field keys and value types.
    const humanShape = JSON.parse(humanMotion!.payload_json) as Record<string, unknown>;
    const agentShape = JSON.parse(agentMotion!.payload_json) as Record<string, unknown>;
    expect(Object.keys(humanShape).sort()).toEqual(Object.keys(agentShape).sort());
    for (const key of Object.keys(humanShape)) {
      expect(typeof humanShape[key]).toBe(typeof agentShape[key]);
    }
    expect(humanMotion!.motion_type).toBe(agentMotion!.motion_type);
    human.store.close();
    agent.store.close();
  });

  it('human-controlled delegates cannot execute Chair commands (system path only, zero delegate invocations)', async () => {
    const { store, app, engine, runId, delegateA } = await freshRun('chair-vs-human');
    app.assignDelegateController(runId, delegateA, 'human', 'principal-1');
    await advanceToMotionWindow(app, store, engine, runId);
    const run = app.getRun(runId);
    const capabilities = app.chairCapabilities(run.id);
    const accepted = app.submitChairCommand(run.id, 'chair-vs-human-1', {
      command: { action: 'open_unmoderated_caucus', purpose: 'Chair order', totalDurationSeconds: 300 },
      expectedStepSeq: capabilities.stepSeq, expectedPhase: capabilities.phase, expectedControlRevision: capabilities.controlRevision, expectedActiveSessionId: capabilities.activeSessionId,
    });
    expect(accepted.status).toBe('accepted');
    const result = await leasedAdvance(store, engine, runId);
    expect(result.outcome).toBe('committed');
    // The Chair command completed through its own system plan — the human
    // controlled delegate was never invoked for it.
    expect((store.chairCommandRow('chair-vs-human-1') as Record<string, unknown>).status).toBe('completed');
    const invocations = (store.db.prepare('SELECT COUNT(*) AS n FROM invocations WHERE run_id=? AND delegate_id=? AND reason=?').get(runId, delegateA, 'motion_intent') as { n: number }).n;
    expect(invocations).toBe(0);
    expect(app.getRun(runId).phase).toBe('session_execution');
    store.close();
  });
});
