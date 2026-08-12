/**
 * v2 Task 8 — durable identity namespaces (migration 069).
 *
 * §15.4: branch ordinals never reuse across rollback/fork; two independent
 * connections interleave reservations without duplicates. §10.2: the
 * participation-window step key is required (deterministic opportunity
 * identity), never a row-count fallback.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { IdentityRepository } from '../../packages/persistence/src/identity-repository.js';

async function setup(seed: string) {
  const root = mkdtempSync(join(tmpdir(), 'mun-id-ns-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
    pollIntervalMs: 0,
    engineFactory: () => new SimulationEngine(store, new DeterministicMockAdapter('happy_path')),
  });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed });
  return { store, app, runId: run.id, dbPath: join(root, 'db.sqlite') };
}

async function firstCheckpoint(app: HarnessApplication, store: HarnessDatabase, runId: string): Promise<string> {
  let guard = 0;
  while ((store.db.prepare("SELECT COUNT(*) AS n FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation'").get(runId) as { n: number }).n === 0) {
    if (++guard > 40) throw new Error('Preparation checkpoint never appeared.');
    await app.advanceOneStep(runId);
  }
  const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string };
  return checkpoint.id;
}

function rollback(app: HarnessApplication, store: HarnessDatabase, runId: string, checkpointId: string): void {
  const current = app.getRun(runId);
  const branchA = store.timelines.activeBranch(runId)!;
  const scheduledInstance = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
  store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
  app.rollbackJourney(runId, checkpointId, {
    expectedStepSeq: current.stepSeq,
    expectedPhase: current.phase,
    expectedActiveBranchId: branchA.id,
    expectedScheduledSessionInstanceId: scheduledInstance,
  });
}

describe('v2 Task 8: durable identity namespaces', () => {
  it('branch ordinals never reuse across repeated rollback/forks, and the sequence never trails', async () => {
    const { store, app, runId } = await setup('id-ns-branches');
    const checkpointId = await firstCheckpoint(app, store, runId);
    const ordinals: number[] = [1]; // root branch ordinal
    for (let round = 0; round < 3; round += 1) {
      rollback(app, store, runId, checkpointId);
      const branch = store.timelines.activeBranch(runId)!;
      ordinals.push(branch.ordinal);
    }
    expect(new Set(ordinals).size).toBe(4); // no duplicates
    for (let i = 1; i < ordinals.length; i += 1) expect(ordinals[i]!).toBeGreaterThan(ordinals[i - 1]!);
    const next = new IdentityRepository(store.db).peek(runId, 'timeline_branch');
    expect(next).toBeGreaterThan(Math.max(...ordinals));
    // The id embeds the durable ordinal: distinct ids for every branch.
    const ids = store.db.prepare('SELECT id FROM run_timeline_branches WHERE run_id=?').all(runId) as Array<{ id: string }>;
    expect(new Set(ids.map((row) => row.id)).size).toBe(4);
    store.close();
  });

  it('two independent connections interleave timeline_branch reservations without duplicates', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-id-ns-2c-'));
    const dbPath = join(root, 'db.sqlite');
    const store = new HarnessDatabase(dbPath);
    const runId = 'run_2c';
    store.db.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run('snap_2c', 'smoke-paros', '{}', createHash('sha256').update('{}').digest('hex'), '2026-01-01T00:00:00.000Z');
    store.db.prepare('INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(runId, 'snap_2c', 'mock', 's', 'paused', 'conference', 0, '{}', '{}', null, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    new IdentityRepository(store.db).bootstrap(runId);
    const second = new HarnessDatabase(dbPath);
    const a = new IdentityRepository(store.db);
    const b = new IdentityRepository(second.db);
    const reserved: number[] = [];
    for (let i = 0; i < 5; i += 1) reserved.push(a.reserve(runId, 'timeline_branch'), b.reserve(runId, 'timeline_branch'));
    expect(new Set(reserved).size).toBe(10);
    expect(Math.max(...reserved)).toBe(10);
    second.close();
    store.close();
  });

  it('participation windows require a deterministic step key; the key keeps the id stable', async () => {
    const { store, app, runId } = await setup('id-ns-windows');
    const service = app.participation.delegateControl(runId);
    expect(() => service.openWindow(runId, 'motion_intent', 'all_required', null)).toThrow(/requires a step key/);
    const first = service.openWindow(runId, 'motion_intent', 'all_required', null, 42);
    expect(first.created).toBe(true);
    expect(first.window.id).toBe(`win_${runId}_motion_intent_42`);
    const replay = service.openWindow(runId, 'motion_intent', 'all_required', null, 42);
    expect(replay.created).toBe(false); // deterministic: same opportunity, same window
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM participation_windows WHERE run_id=?').get(runId)).toMatchObject({ n: 1 });
    store.close();
  });

  it('v2 Task 9: command-state evidence is branch-safe — equal state on two branches persists twice', async () => {
    const { store, app, runId } = await setup('cs-branch-safe');
    const checkpointId = await firstCheckpoint(app, store, runId);
    const rootBranch = store.timelines.activeBranch(runId)!;
    rollback(app, store, runId, checkpointId);
    const branchB = store.timelines.activeBranch(runId)!;
    rollback(app, store, runId, checkpointId);
    const branchC = store.timelines.activeBranch(runId)!;
    expect(branchB.id).not.toBe(branchC.id);

    // The SAME state/hash at the SAME branch step on B and C: both rows must
    // exist and be independently queryable (INSERT OR IGNORE must never drop
    // one branch's evidence).
    const stateJson = JSON.stringify({ marker: 'same-state', branch: 'x' });
    const hash = createHash('sha256').update(stateJson).digest('hex');
    store.timelines.insertCommandState(runId, branchB.id, 5, stateJson, hash, '2026-01-01T00:00:00.000Z');
    store.timelines.insertCommandState(runId, branchC.id, 5, stateJson, hash, '2026-01-01T00:00:00.000Z');
    const rows = store.db.prepare('SELECT branch_id AS branchId, hash FROM timeline_command_states WHERE run_id=? AND branch_step_seq=5 ORDER BY branch_id').all(runId) as Array<{ branchId: string; hash: string }>;
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.branchId)).toEqual([branchB.id, branchC.id]);
    expect(rows.every((row) => row.hash === hash)).toBe(true);
    // Same branch/step/hash again: deduplicates (the idempotency domain).
    store.timelines.insertCommandState(runId, branchB.id, 5, stateJson, hash, '2026-01-01T00:00:00.000Z');
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM timeline_command_states WHERE run_id=? AND branch_id=? AND branch_step_seq=5').get(runId, branchB.id) as { n: number }).toMatchObject({ n: 1 });
    // Independent reads.
    expect(store.timelines.commandStateAt(runId, branchB.id, 5)?.hash).toBe(hash);
    expect(store.timelines.commandStateAt(runId, branchC.id, 5)?.hash).toBe(hash);
    void rootBranch;
    store.close();
  });
});
