/**
 * v2 Task 10 (§15.8) — memory bootstrap historical read.
 *
 * The bootstrap notebook/research revision has committed_step_seq NULL.
 * It must be visible at step 0 and at every later historical read, on the
 * root branch AND after rollback — the old `step<=? AND (step IS NULL OR
 * lineage)` shape made NULL-step rows invisible everywhere (the step<=?
 * conjunct evaluates NULL).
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

async function setup(seed: string) {
  const root = mkdtempSync(join(tmpdir(), 'mun-mem-boot-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
    pollIntervalMs: 0,
    engineFactory: () => new SimulationEngine(store, new DeterministicMockAdapter('happy_path')),
  });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed });
  return { store, app, runId: run.id };
}

function commitEffects(store: HarnessDatabase, runId: string, type: string, events: unknown[], effects: unknown): string {
  const run = store.getRun(runId)!;
  const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
  const attemptId = `sat_${runHash}_${String(run.stepSeq + 1).padStart(10, '0')}_e1_r1`;
  const owner = `worker-${runHash}`;
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: new Date().toISOString() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  try {
    store.insertAttempt(attemptId, runId, null, run.stepSeq + 1, run.phase, type, 'running', owner, acquired.epoch, 0, null, new Date().toISOString(), null, null);
    store.setActiveAttempt(runId, attemptId, owner);
    store.commitStep(runId, type, type, { phase: run.phase, state: store.state(runId), events: events as never[], effects: effects as never, attempt: { id: attemptId } });
  } finally {
    leases.release(runId, owner, acquired.epoch);
  }
  return `${runId}_step_${String(store.getRun(runId)!.stepSeq).padStart(6, '0')}`;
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

describe('v2 Task 10: memory bootstrap visibility', () => {
  it('the NULL-step bootstrap revision is visible at step 0, later steps, and after rollback', async () => {
    const { store, app, runId } = await setup('mem-bootstrap');
    const delegates = store.delegates(runId);
    const delegate = delegates[0]!;

    // Bootstrap rows exist with committed_step_seq NULL.
    const boot = store.db.prepare('SELECT revision, content FROM research_revisions WHERE run_id=? AND delegate_id=? AND committed_step_seq IS NULL').get(runId, delegate.id) as { revision: number; content: string } | undefined;
    expect(boot).toBeDefined();
    if (!boot) return;

    // Step 0 historical read sees the bootstrap revision.
    expect(store.readMemoryAtStep('research', runId, delegate.id, 0)).toMatchObject({ revision: boot.revision, content: boot.content });

    // Later reads on the root branch still see it (no newer revisions exist).
    commitEffects(store, runId, 'speech.delivered', [], { speakingCountIncrements: [delegate.id] });
    const afterStep = store.getRun(runId)!.stepSeq;
    expect(store.readMemoryAtStep('research', runId, delegate.id, afterStep)).toMatchObject({ revision: boot.revision, content: boot.content });

    // Fork (rollback) and read again on the new branch.
    const checkpointId = await firstCheckpoint(app, store, runId);
    const branchA = store.timelines.activeBranch(runId)!;
    // Pre-fork newest revision (engine research steps committed on R).
    const preForkNewest = (store.db.prepare('SELECT revision FROM research_revisions WHERE run_id=? AND delegate_id=? AND committed_step_seq IS NOT NULL AND committed_step_seq<=? ORDER BY revision DESC LIMIT 1').get(runId, delegate.id, (store.db.prepare('SELECT step_seq AS s FROM run_phase_checkpoints WHERE id=?').get(checkpointId) as { s: number }).s) as { revision: number } | undefined)?.revision ?? 0;
    const current = app.getRun(runId);
    const scheduledInstance = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    app.rollbackJourney(runId, checkpointId, {
      expectedStepSeq: current.stepSeq,
      expectedPhase: current.phase,
      expectedActiveBranchId: branchA.id,
      expectedScheduledSessionInstanceId: scheduledInstance,
    });
    commitEffects(store, runId, 'speech.delivered', [], { speakingCountIncrements: [delegate.id] });
    const afterRollback = store.getRun(runId)!.stepSeq;
    const readOnB = store.readMemoryAtStep('research', runId, delegate.id, afterRollback);
    // B's visible newest = the pre-fork newest (bootstrap row still
    // reachable via the NULL disjunct); never an abandoned-future revision.
    expect(readOnB.revision).toBeGreaterThanOrEqual(boot.revision);
    expect(readOnB.revision).toBeLessThanOrEqual(preForkNewest);
    // Historical read at the checkpoint step: same bound.
    const readAtBoundary = store.readMemoryAtStep('research', runId, delegate.id, (store.db.prepare('SELECT step_seq AS s FROM run_phase_checkpoints WHERE id=?').get(checkpointId) as { s: number }).s);
    expect(readAtBoundary.revision).toBeGreaterThanOrEqual(boot.revision);
    expect(readAtBoundary.revision).toBeLessThanOrEqual(preForkNewest);
    // v2 Task 12: the integrity verifier covers the new invariants.
    const integrity = store.integrity(runId);
    expect(integrity.checks.branchHeadSnapshotsConsistent).toBe(true);
    expect(integrity.checks.activeLineageHeadsExist).toBe(true);
    expect(integrity.checks.commandStateEvidenceBranchSafe).toBe(true);
    expect(integrity.checks.identitySequenceHeadsValid).toBe(true);
    store.close();
  });
});
