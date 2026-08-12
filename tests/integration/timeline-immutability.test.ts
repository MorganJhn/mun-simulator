/**
 * §timeline-061 regression: rollback forks the timeline instead of rewriting
 * it. Committed snapshots on the abandoned branch stay byte-identical after
 * the fork and after the new branch advances; the new branch owns its own
 * snapshots and head; legacy procedural_snapshots is never written again.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';

async function setup(seed: string) {
  const root = mkdtempSync(join(tmpdir(), 'mun-timeline-immut-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
    pollIntervalMs: 0,
    engineFactory: () => new SimulationEngine(store, new DeterministicMockAdapter('happy_path')),
  });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed });
  return { store, app, runId: run.id };
}

function branchSnapshots(store: HarnessDatabase, runId: string, branchId: string): Array<{ id: string; branch_step_seq: number; state_json: string; hash: string }> {
  return store.db.prepare('SELECT id,branch_step_seq,state_json,hash FROM timeline_snapshots WHERE run_id=? AND branch_id=? ORDER BY branch_step_seq').all(runId, branchId) as Array<{ id: string; branch_step_seq: number; state_json: string; hash: string }>;
}

describe('§timeline-061 snapshot immutability across rollback', () => {
  it('forking and advancing never rewrites a committed branch snapshot', async () => {
    const { store, app, runId } = await setup('immutability');

    // 1. Branch A (root): run through preparation so a checkpoint exists.
    const branchA = store.timelines.activeBranch(runId)!;
    let steps = 0;
    while (!store.db.prepare("SELECT COUNT(*) AS n FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation'").get(runId) || (store.db.prepare('SELECT COUNT(*) AS n FROM resolution_steps WHERE run_id=?').get(runId) as { n: number }).n < 3) {
      await app.advanceOneStep(runId);
      if (++steps > 40) throw new Error('Preparation checkpoints never appeared.');
    }
    // Quiescent for rollback.
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    const snapshotsA = branchSnapshots(store, runId, branchA.id);
    expect(snapshotsA.length).toBeGreaterThan(1);

    // 2. Rollback to the preparation checkpoint → branch B forks.
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string };
    const current = app.getRun(runId);
    const scheduledInstance = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
    app.rollbackJourney(runId, checkpoint.id, {
      expectedStepSeq: current.stepSeq,
      expectedPhase: current.phase,
      expectedActiveBranchId: branchA.id,
      expectedScheduledSessionInstanceId: scheduledInstance,
    });
    const branchB = store.timelines.activeBranch(runId)!;
    expect(branchB.id).not.toBe(branchA.id);

    // Branch A snapshots are byte-identical after the fork.
    expect(branchSnapshots(store, runId, branchA.id)).toEqual(snapshotsA);
    // Branch B owns a fork head snapshot in its own lineage.
    const headB = store.timelines.branchHead(runId, branchB.id)!;
    expect(headB.headSnapshotId).toBe(`${branchB.id}_snap_fork`);
    expect(store.timelines.snapshot(headB.headSnapshotId)?.branchId).toBe(branchB.id);

    // 3. Advance the new branch a few steps.
    for (let i = 0; i < 3; i += 1) await app.advanceOneStep(runId);

    // Branch A history is still byte-identical; branch B gained its own
    // committed-step snapshots; the legacy table was never written again.
    expect(branchSnapshots(store, runId, branchA.id)).toEqual(snapshotsA);
    const snapshotsB = branchSnapshots(store, runId, branchB.id);
    expect(snapshotsB.length).toBeGreaterThan(1);
    expect(snapshotsB.some((s) => s.id === `${branchB.id}_snap_fork`)).toBe(true);
    const legacyCountBefore = (store.db.prepare('SELECT COUNT(*) AS n FROM procedural_snapshots WHERE run_id=?').get(runId) as { n: number }).n;
    await app.advanceOneStep(runId);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM procedural_snapshots WHERE run_id=?').get(runId)).toMatchObject({ n: legacyCountBefore });

    // 4. The run still holds a clean integrity report on the active lineage.
    const integrity = app.integrity(runId);
    expect(integrity.checks).toMatchObject({
      committedStepSnapshotsImmutable: true,
      branchHeadPointsToOwnLineage: true,
      runsStateMatchesActiveBranchHead: true,
      stateBeforeMatchesParentSnapshot: true,
      stateAfterHashMatchesSnapshot: true,
      inactiveBranchSnapshotSequencesContiguous: true,
    });
    expect(integrity.ok).toBe(true);
    store.close();
  });
});
