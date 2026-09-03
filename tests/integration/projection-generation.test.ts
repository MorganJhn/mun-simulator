/**
 * §10.5 projection-generation lifecycle regression.
 *
 * The projection generation is part of the moment-write contract: the
 * rebuild claim atomically allocates the next generation, every moment (live
 * or rebuilt) is written under the currently active generation, and release
 * only clears the lease. `projectionVersionMatches` therefore holds after
 * rebuilds AND after live writes that follow them.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

const PROJECTOR = 'committee-stream-v1';

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-projgen-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'projgen' });
  let done = (await app.advanceOneStep(run.id), app.getRun(run.id));
  while (done.status !== 'completed') done = (await app.advanceOneStep(run.id), app.getRun(run.id));
  return { store, app, run };
}

function stateGeneration(store: HarnessDatabase, runId: string): number {
  const row = store.db.prepare('SELECT projection_generation AS g FROM stream_projection_state WHERE run_id=? AND projector_name=?').get(runId, PROJECTOR) as { g: number };
  return row.g;
}

function momentGenerations(store: HarnessDatabase, runId: string): number[] {
  return (store.db.prepare('SELECT DISTINCT projection_generation AS g FROM stream_moments WHERE run_id=? AND projector_name=?').all(runId, PROJECTOR) as Array<{ g: number }>).map((row) => row.g);
}

function integrityFails(app: HarnessApplication, runId: string): string[] {
  return Object.entries(app.integrity(runId).checks).filter(([, ok]) => !ok).map(([name]) => name);
}

describe('projection generation lifecycle (§10.5)', () => {
  it('live writes use generation 0, the first rebuild moves state and every moment to 1', async () => {
    const { store, app, run } = await setup();
    // Project the completed run through the live path before any rebuild.
    app.projector.syncTo(run.id, app.spine.latestSeq(run.id));
    // Live projection writes at generation 0.
    expect(stateGeneration(store, run.id)).toBe(0);
    expect(momentGenerations(store, run.id)).toEqual([0]);
    expect(integrityFails(app, run.id)).toEqual([]);
    // First rebuild: the claim allocates generation 1; every rewritten
    // moment carries it.
    const rebuilt = app.rebuildProjection(run.id);
    expect(rebuilt.alreadyInProgress).toBe(false);
    expect(rebuilt.appliedEvents).toBeGreaterThan(0);
    expect(stateGeneration(store, run.id)).toBe(1);
    expect(momentGenerations(store, run.id)).toEqual([1]);
    expect(integrityFails(app, run.id)).toEqual([]);
    store.close();
  });

  it('a live write after a rebuild inherits the active generation', async () => {
    const { store, app, run } = await setup();
    app.rebuildProjection(run.id);
    // A brand-new activity event applied live after the rebuild (the moment
    // row references the activity, so it must exist first).
    const attempt = store.db.prepare('SELECT id FROM step_attempts WHERE run_id=? ORDER BY started_at DESC LIMIT 1').get(run.id) as { id: string };
    const now = new Date().toISOString();
    const runHash = createHash('sha256').update(run.id).digest('hex').slice(0, 24);
    const liveActivityId = `act_${runHash}_live_gen`;
    store.insertActivity(liveActivityId, run.id, attempt.id, null, null, null, null, null, 'research', 'opportunity', null, 'completed', 'success', null, 'live after rebuild', 1, 1, now, now);
    // activity.abandoned is the only activity-class event the public
    // projection handles (§audit STREAM-01); the generation inheritance
    // contract is what this test pins, so the vehicle must be reachable.
    app.spine.emit({ runId: run.id, eventType: 'activity.abandoned', authority: 'observational', visibility: 'system', channel: 'ambient', activityId: liveActivityId, status: 'abandoned', summary: 'live after rebuild', payload: { activityType: 'research', reason: 'worker_dead' } });
    const event = app.spine.store.list(run.id, app.spine.latestSeq(run.id) - 1, 1)[0]!;
    const delta = app.projector.applyForSse(event);
    expect(delta).toMatchObject({ created: expect.any(String) });
    const row = store.db.prepare('SELECT projection_generation AS g FROM stream_moments WHERE run_id=? AND activity_id=?').get(run.id, liveActivityId) as { g: number };
    expect(row.g).toBe(1); // not 0 — the hardcoded-generation defect is gone.
    expect(stateGeneration(store, run.id)).toBe(1);
    expect(momentGenerations(store, run.id)).toEqual([1]);
    expect(integrityFails(app, run.id)).toEqual([]);
    store.close();
  });

  it('a second rebuild allocates generation 2 everywhere', async () => {
    const { store, app, run } = await setup();
    app.rebuildProjection(run.id);
    expect(stateGeneration(store, run.id)).toBe(1);
    const second = app.rebuildProjection(run.id);
    expect(second.alreadyInProgress).toBe(false);
    expect(stateGeneration(store, run.id)).toBe(2);
    expect(momentGenerations(store, run.id)).toEqual([2]);
    expect(integrityFails(app, run.id)).toEqual([]);
    store.close();
  });

  it('a competing rebuild claim neither wipes nor advances the generation', async () => {
    const { store, app, run } = await setup();
    app.rebuildProjection(run.id);
    expect(stateGeneration(store, run.id)).toBe(1);
    const momentsBefore = store.db.prepare('SELECT COUNT(*) AS n FROM stream_moments WHERE run_id=?').get(run.id) as { n: number };
    // Another rebuild holds the lease; a new claim must be refused.
    store.db.prepare("UPDATE stream_projection_state SET rebuild_in_progress=1,rebuild_owner=?,rebuild_lease_expires_at=? WHERE run_id=? AND projector_name=?").run('competing-rebuild-owner', new Date(Date.now() + 60_000).toISOString(), run.id, PROJECTOR);
    const competing = app.rebuildProjection(run.id);
    expect(competing.alreadyInProgress).toBe(true);
    expect(stateGeneration(store, run.id)).toBe(1); // no allocation.
    const momentsAfter = store.db.prepare('SELECT COUNT(*) AS n FROM stream_moments WHERE run_id=?').get(run.id) as { n: number };
    expect(momentsAfter.n).toBe(momentsBefore.n); // no wipe.
    store.close();
  });
});
