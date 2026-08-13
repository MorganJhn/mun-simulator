import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import type { MockProfile } from '../../packages/contracts/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');
const MOTION_PAYLOAD = { motionType: 'moderated_caucus', topic: 'Security', totalDurationSeconds: 300, speakerTimeSeconds: 60 };

interface Fresh {
  store: HarnessDatabase;
  app: HarnessApplication;
  engine: SimulationEngine;
  runId: string;
  delegateIds: string[];
}

async function freshRun(seed: string, mockProfile: MockProfile = 'no_action'): Promise<Fresh> {
  const root = mkdtempSync(join(tmpdir(), 'mun-blk-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  await app.createRun({ scenarioId: 'motion-matrix', seed, mode: 'mock', mockProfile });
  const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
  const engine = new SimulationEngine(store, new DeterministicMockAdapter(mockProfile, {}));
  return { store, app, engine, runId, delegateIds: store.delegates(runId).map((d) => d.id) };
}

async function advanceToMotionWindow(fresh: Fresh): Promise<void> {
  for (let i = 0; i < 60 && fresh.app.getRun(fresh.runId).phase !== 'motion_window'; i += 1) {
    const result = await leasedAdvance(fresh.store, fresh.engine, fresh.runId);
    if (result.outcome === 'deferred') throw new Error('deferred early');
  }
}

describe('§12 run blocking state (CTRL-02)', () => {
  it('derives awaiting_delegate_input from a deadline-policy window with a non-responding human controller', async () => {
    const { store, app, runId, delegateIds } = await freshRun('blk-deadline-human');
    app.assignDelegateController(runId, delegateIds[0]!, 'human', 'principal-1');
    const windowId = `win_${runId}_floor_request_1`;
    store.insertParticipationWindow({
      id: windowId, runId, kind: 'floor_request', phase: 'debate', sessionId: null,
      settlementPolicy: 'deadline', status: 'open', branchId: store.getRun(runId)!.activeBranchId!, openedStepId: null,
      requiredDelegateIds: JSON.stringify(delegateIds),
    });
    const state = app.blockingStateFor(runId);
    expect(state).toMatchObject({
      kind: 'awaiting_delegate_input',
      windowId,
      delegateIds: [delegateIds[0]!],
      actionKind: 'floor_request',
    });
    expect(app.controlView(runId).blockingReason).toBe('awaiting_delegate_input');
    // No deferred attempt exists in this crafted state → attemptId null.
    expect(state.kind === 'awaiting_delegate_input' ? state.attemptId : 'n/a').toBeNull();
    store.close();
  });

  it('never blocks on agent-controlled delegates, even with an open all_required window', async () => {
    const { store, app, runId, delegateIds } = await freshRun('blk-agents');
    const windowId = `win_${runId}_motion_intent_1`;
    store.insertParticipationWindow({
      id: windowId, runId, kind: 'motion_intent', phase: 'motion_window', sessionId: null,
      settlementPolicy: 'all_required', status: 'open', branchId: store.getRun(runId)!.activeBranchId!, openedStepId: null,
      requiredDelegateIds: JSON.stringify(delegateIds),
    });
    expect(app.blockingStateFor(runId)).toEqual({ kind: 'none' });
    expect(app.controlView(runId).blockingReason).toBeNull();
    store.close();
  });

  it('clears blocking once the human submission is consumed', async () => {
    const { store, app, runId, delegateIds } = await freshRun('blk-consumed');
    const delegate = delegateIds[0]!;
    app.assignDelegateController(runId, delegate, 'human', 'principal-1');
    const windowId = `win_${runId}_motion_intent_1`;
    store.insertParticipationWindow({
      id: windowId, runId, kind: 'motion_intent', phase: 'motion_window', sessionId: null,
      settlementPolicy: 'all_required', status: 'open', branchId: store.getRun(runId)!.activeBranchId!, openedStepId: null,
      requiredDelegateIds: JSON.stringify(delegateIds),
    });
    store.insertDelegateActionSubmission({
      id: `sub_${runId}_blk_1`, runId, opportunityId: windowId, delegateId: delegate, actionType: 'motion_intent', payloadJson: JSON.stringify(MOTION_PAYLOAD), payloadHash: 'x',
      status: 'validated', expectedStepSeq: 0, expectedPhase: 'motion_window',
      expectedSessionId: null, expectedOpportunityRevision: 1, expectedContextVersion: 1, commandId: 'blk-1', principalId: 'principal-1',
    });
    // Validated but not consumed → still blocked (the run is paused until the resume advance commits it).
    expect(app.blockingStateFor(runId).kind).toBe('awaiting_delegate_input');
    const rows = store.db.prepare('SELECT id FROM delegate_action_submissions WHERE run_id=?').all(runId) as Array<{ id: string }>;
    store.db.prepare("UPDATE delegate_action_submissions SET status='consumed' WHERE id=?").run(rows[0]!.id);
    expect(app.blockingStateFor(runId)).toEqual({ kind: 'none' });
    store.close();
  });

  it('full shape on a real deferred step, including the abandoned attempt id', async () => {
    const fresh = await freshRun('blk-e2e');
    const { store, app, runId, delegateIds } = fresh;
    app.assignDelegateController(runId, delegateIds[0]!, 'human', 'principal-1');
    await advanceToMotionWindow(fresh);
    const deferred = await leasedAdvance(store, fresh.engine, runId);
    expect(deferred.outcome).toBe('deferred');
    const state = app.blockingStateFor(runId);
    expect(state.kind).toBe('awaiting_delegate_input');
    if (state.kind !== 'awaiting_delegate_input') return;
    expect(state.windowId).toBe(`win_${runId}_motion_intent_${app.getRun(runId).stepSeq + 1}`);
    expect(state.delegateIds).toEqual([delegateIds[0]!]);
    expect(state.actionKind).toBe('motion_intent');
    // The deferred attempt row is the durable anchor.
    const window = store.participationWindowRows(runId, 'open').find((w) => w.id === state.windowId)!;
    const stepRow = store.db.prepare('SELECT step_seq FROM resolution_steps WHERE id=?').get(String(window.opened_step_id)) as { step_seq: number } | undefined;
    expect(stepRow).toBeDefined();
    const attempt = store.db.prepare("SELECT id FROM step_attempts WHERE run_id=? AND status='abandoned' AND intended_step_seq=? ORDER BY started_at DESC LIMIT 1").get(runId, stepRow!.step_seq + 1) as { id: string } | undefined;
    expect(attempt).toBeDefined();
    expect(state.attemptId).toBe(attempt!.id);
    expect(app.controlView(runId).blockingReason).toBe('awaiting_delegate_input');
    store.close();
  });

  it('an agent-only run never reports blocking at the motion window', async () => {
    const fresh = await freshRun('blk-all-agent');
    const { store, app, runId } = fresh;
    await advanceToMotionWindow(fresh);
    await leasedAdvance(store, fresh.engine, runId);
    expect(app.blockingStateFor(runId)).toEqual({ kind: 'none' });
    store.close();
  });
});
