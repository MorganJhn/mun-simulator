/**
 * Phase 4 §9.1/§9.3: bounded paged syncTo + shadow-generation rebuilds.
 *
 * The rebuild claims the next generation, builds it in bounded chunks
 * behind the ACTIVE generation (old moments stay readable the whole time),
 * flips atomically, then deletes the superseded generation in bounded
 * cleanup. syncTo honors caller work budgets.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteRuntimeEventStore, SqliteStreamMomentRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

const PROJECTOR = 'committee-stream-v1';

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-shadow-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'shadow' });
  let done = (await app.advanceOneStep(run.id), app.getRun(run.id));
  while (done.status !== 'completed') done = (await app.advanceOneStep(run.id), app.getRun(run.id));
  return { store, app, run };
}

function state(store: HarnessDatabase, runId: string): { g: number; a: number; l: number; r: number } {
  const row = store.db.prepare('SELECT projection_generation AS g,active_generation AS a,last_stream_seq AS l,rebuild_in_progress AS r FROM stream_projection_state WHERE run_id=? AND projector_name=?').get(runId, PROJECTOR) as { g: number; a: number; l: number; r: number };
  return row;
}

function generations(store: HarnessDatabase, runId: string): number[] {
  return (store.db.prepare('SELECT DISTINCT projection_generation AS g FROM stream_moments WHERE run_id=? AND projector_name=?').all(runId, PROJECTOR) as Array<{ g: number }>).map((row) => row.g).sort((x, y) => x - y);
}

function integrityFails(app: HarnessApplication, runId: string): string[] {
  return Object.entries(app.integrity(runId).checks).filter(([, ok]) => !ok).map(([name]) => name);
}

describe('bounded paged syncTo (§9.1/§9.2)', () => {
  it('respects a maxEvents work budget and reports completeness', async () => {
    const { store, app, run } = await setup();
    // Direct store appends bypass publication (the production commitStep
    // path): the broker never applies them, so the projection is genuinely
    // behind and syncTo has real work to do.
    const eventStore = new SqliteRuntimeEventStore(store.db);
    const base = app.spine.latestSeq(run.id);
    const extra = 1200;
    for (let i = 1; i <= extra; i += 1) {
      eventStore.append({ runId: run.id, eventType: 'technical.heartbeat', authority: 'observational', visibility: 'system', channel: 'technical', status: 'running', summary: 'hb', payload: { i } });
    }
    const tail = base + extra;

    const first = app.projector.syncTo(run.id, tail, { maxEvents: 100 });
    expect(first.applied).toBe(100);
    expect(first.complete).toBe(false);
    expect(first.lastStreamSeq).toBeLessThan(tail);

    // The next call resumes from the advanced offset, still budgeted.
    const second = app.projector.syncTo(run.id, tail, { maxEvents: 200 });
    expect(second.applied).toBe(200);
    expect(second.lastStreamSeq).toBeGreaterThan(first.lastStreamSeq);

    // Unbudgeted sync converges fully, one transaction per page.
    const rest = app.projector.syncTo(run.id, tail);
    expect(rest.complete).toBe(true);
    expect(rest.lastStreamSeq).toBe(tail);
    expect(app.projector.latestProjectedSeq(run.id)).toBe(tail);
    expect(integrityFails(app, run.id)).toEqual([]);
    store.close();
  });
});

describe('shadow-generation rebuild (§9.3)', () => {
  it('the old generation stays readable mid-rebuild; flip + cleanup converge to one generation', async () => {
    const { store, app, run } = await setup();
    const tail = app.spine.latestSeq(run.id);
    app.projector.syncTo(run.id, tail);

    const repo = new SqliteStreamMomentRepository(store.db);
    const before = repo.listForRun(run.id);
    expect(before.length).toBeGreaterThan(0);

    // Claim the lease manually (as the rebuild would), then simulate the
    // mid-build window: a partial next-generation chunk exists alongside the
    // active generation. Reads must still serve the ACTIVE (old) generation.
    store.db.prepare("UPDATE stream_projection_state SET rebuild_in_progress=1,rebuild_owner='other-process',rebuild_lease_expires_at='2099-01-01T00:00:00.000Z',projection_generation=projection_generation+1 WHERE run_id=? AND projector_name=?").run(run.id, PROJECTOR);
    const partial = before.slice(0, 5).map((moment) => ({ ...moment, projection_generation: 1, revision: moment.revision + 1 }));
    for (const moment of partial) repo.upsert(moment, 1);

    expect(generations(store, run.id)).toEqual([0, 1]);
    // Active-generation reads are unchanged (old generation only).
    expect(repo.listForRun(run.id)).toEqual(before);
    expect(repo.countForRun(run.id)).toBe(before.length);
    expect(app.projector.moment(before[0]!.id)!.revision).toBe(before[0]!.revision);

    // Release + flip (what the rebuild does atomically at completion).
    store.db.prepare("UPDATE stream_projection_state SET active_generation=projection_generation,last_stream_seq=?,rebuild_in_progress=0 WHERE run_id=? AND projector_name=?").run(tail, run.id, PROJECTOR);
    // Bounded cleanup of the superseded generation.
    store.db.prepare('DELETE FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation<?').run(run.id, PROJECTOR, 1);

    expect(generations(store, run.id)).toEqual([1]);
    // Only the rebuilt (partial) next-generation rows survive the cleanup;
    // they carry the bump. Active reads now serve them.
    const after = repo.listForRun(run.id);
    expect(after).toHaveLength(partial.length);
    expect(after.find((m) => m.id === before[0]!.id)!.revision).toBe(before[0]!.revision + 1);
    expect(integrityFails(app, run.id)).toEqual([]);
    store.close();
  });

  it('rebuild over a >500-event run converges with a clean single generation', async () => {
    const { store, app, run } = await setup();
    const tail = app.spine.latestSeq(run.id);
    app.projector.syncTo(run.id, tail);
    const before = app.store.db.prepare('SELECT COUNT(*) AS n FROM stream_moments WHERE run_id=? AND projector_name=?').get(run.id, PROJECTOR) as { n: number };

    const rebuilt = app.rebuildProjection(run.id);

    expect(rebuilt.alreadyInProgress).toBe(false);
    expect(rebuilt.appliedEvents).toBe(tail);
    expect(rebuilt.lastStreamSeq).toBe(tail);
    expect(state(store, run.id)).toMatchObject({ g: 1, a: 1, r: 0 });
    expect(generations(store, run.id)).toEqual([1]);
    // Same moment set, same content — rebuilt deterministically.
    const after = app.store.db.prepare('SELECT COUNT(*) AS n FROM stream_moments WHERE run_id=? AND projector_name=?').get(run.id, PROJECTOR) as { n: number };
    expect(after.n).toBe(before.n);
    expect(integrityFails(app, run.id)).toEqual([]);
    store.close();
  });

  it('aborts a failed rebuild and leaves the active generation readable', async () => {
    const { store, app, run } = await setup();
    app.projector.syncTo(run.id, app.spine.latestSeq(run.id));
    const before = app.projector.latestProjectedSeq(run.id);
    const projector = app.projector as unknown as { apply: (event: unknown) => unknown };
    const originalApply = projector.apply.bind(app.projector);
    projector.apply = () => { throw new Error('rebuild failure'); };

    try {
      expect(() => app.projector.rebuild(run.id)).toThrow('rebuild failure');
    } finally {
      projector.apply = originalApply;
    }

    expect(state(store, run.id)).toMatchObject({ a: 0, l: before, r: 0 });
    expect(generations(store, run.id)).toEqual([0]);
    expect(app.projector.latestProjectedSeq(run.id)).toBe(before);
    store.close();
  });

  it('syncTo during a rebuild returns incomplete without advancing', async () => {
    const { store, app, run } = await setup();
    app.projector.syncTo(run.id, app.spine.latestSeq(run.id));
    const projected = app.projector.latestProjectedSeq(run.id);

    store.db.prepare("UPDATE stream_projection_state SET rebuild_in_progress=1,rebuild_owner='other-process',rebuild_lease_expires_at='2099-01-01T00:00:00.000Z',projection_generation=projection_generation+1 WHERE run_id=? AND projector_name=?").run(run.id, PROJECTOR);
    const result = app.projector.syncTo(run.id, app.spine.latestSeq(run.id));
    expect(result).toEqual({ applied: 0, lastStreamSeq: projected, complete: false });
    expect(app.projector.latestProjectedSeq(run.id)).toBe(projected);
    store.close();
  });
});
