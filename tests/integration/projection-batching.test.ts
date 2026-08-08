/**
 * §18.6 projection batching invariants.
 *
 * The projector catches up in bounded pages (PROJECTION_BATCH_SIZE = 500),
 * one SQLite transaction per page, honoring `maxEvents`/`maxMs` budgets:
 *   - catch-up applies EVERY event across batches (applied total == events,
 *     with more than one batch observed);
 *   - the projection state advances monotonically by batches;
 *   - a failing batch does not advance the cursor past the failed event
 *     (the batch transaction rolls back; a later run resumes from the last
 *     committed batch);
 *   - a second run's catch-up resumes from ITS OWN committed cursor.
 *
 * Events are written directly into the durable store (bypassing the live
 * spine), so the backlog under test is exactly the injected events; the
 * bootstrap events are already projected by the delivery broker at
 * createRun, so every assertion is measured from the run's ACTUAL committed
 * projection cursor (`startSeq`).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import type { RuntimeEvent } from '../../packages/domain/src/runtime-event.js';

const PROJECTION_BATCH_SIZE = 500;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-proj-batch-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 60_000 });
  // No anti-entropy polling: the projection advances ONLY through the
  // delivery broker's createRun catch-up and the test's explicit syncTo
  // calls, so the batch boundaries stay observable.
  app.pollingPublisher.stop();
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'proj-batch' });
  return { store, app, run };
}

/** Insert `count` durable events at `startSeq..startSeq+count-1` directly
 * (never through the spine) and bump the stream sequence row. */
function writeEvents(store: HarnessDatabase, runId: string, startSeq: number, count: number): void {
  const insert = store.db.prepare('INSERT INTO runtime_events(id,run_id,stream_seq,event_type,authority,visibility,channel,summary,payload_json,occurred_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
  const bump = store.db.prepare('UPDATE run_stream_sequences SET next_stream_seq=? WHERE run_id=?');
  store.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const seq = startSeq + index;
      insert.run(`pb-${runId}-${seq}`, runId, seq, 'test.synthetic', 'observational', 'system', 'technical', `synthetic ${seq}`, JSON.stringify({ seq }), new Date().toISOString());
    }
    bump.run(startSeq + count, runId);
  });
}

function eventCount(store: HarnessDatabase, runId: string): number {
  return (store.db.prepare('SELECT COUNT(*) AS n FROM runtime_events WHERE run_id=?').get(runId) as { n: number }).n;
}

function projectedSeq(app: HarnessApplication, runId: string): number {
  return app.projector.latestProjectedSeq(runId);
}

describe('projection batching (§18.6)', () => {
  it('catch-up applies EVERY event across more than one batch', async () => {
    const { store, app, run } = await setup();
    const startSeq = projectedSeq(app, run.id);
    expect(startSeq).toBeGreaterThan(0); // bootstrap events projected at createRun
    const total = 2000;
    writeEvents(store, run.id, startSeq + 1, total);
    expect(eventCount(store, run.id)).toBe(startSeq + total);

    // Count the page fetches to observe batch boundaries.
    const originalList = app.spine.store.list.bind(app.spine.store);
    let pageFetches = 0;
    (app.spine.store as unknown as { list: (runId: string, after: number, limit: number) => RuntimeEvent[] }).list = (runId, after, limit) => {
      pageFetches += 1;
      return originalList(runId, after, limit);
    };
    try {
      const result = app.projector.syncTo(run.id, startSeq + total);
      // EVERY injected event is applied exactly once across the batches.
      expect(result).toMatchObject({ applied: total, lastStreamSeq: startSeq + total, complete: true });
      // >1 batch: with 500-event pages, 2000 events take exactly 4 fetches.
      expect(pageFetches).toBeGreaterThan(1);
      expect(pageFetches).toBe(Math.ceil(total / PROJECTION_BATCH_SIZE));
      expect(projectedSeq(app, run.id)).toBe(startSeq + total);
    } finally {
      (app.spine.store as unknown as { list: (runId: string, after: number, limit: number) => RuntimeEvent[] }).list = originalList;
    }
  });

  it('the projection state advances monotonically by batches', async () => {
    const { store, app, run } = await setup();
    const startSeq = projectedSeq(app, run.id);
    const total = 2000;
    writeEvents(store, run.id, startSeq + 1, total);

    // First catch-up stops at a batch boundary short of the tail.
    const first = app.projector.syncTo(run.id, startSeq + 1000);
    expect(first).toMatchObject({ applied: 1000, lastStreamSeq: startSeq + 1000, complete: true });
    const firstSeq = projectedSeq(app, run.id);
    expect(firstSeq).toBe(startSeq + 1000);
    expect(firstSeq).toBeGreaterThan(startSeq);

    // The next catch-up continues from the committed cursor — exactly the
    // remaining events, never a re-application of the first batch.
    const second = app.projector.syncTo(run.id, startSeq + total);
    expect(second).toMatchObject({ applied: total - 1000, lastStreamSeq: startSeq + total, complete: true });
    const secondSeq = projectedSeq(app, run.id);
    expect(secondSeq).toBe(startSeq + total);
    expect(secondSeq).toBeGreaterThan(firstSeq);

    // A catch-up at the tail is a no-op (idempotent).
    const third = app.projector.syncTo(run.id, startSeq + total);
    expect(third).toMatchObject({ applied: 0, lastStreamSeq: startSeq + total, complete: true });

    // The maxEvents budget can stop mid-run (across a page boundary) and
    // the committed state still lands exactly on the last applied event
    // (the return value's lastStreamSeq reflects the last FETCHED page end,
    // so the authoritative cursor is the committed projection state).
    writeEvents(store, run.id, startSeq + total + 1, 2000);
    const budgeted = app.projector.syncTo(run.id, startSeq + total + 2000, { maxEvents: 600 });
    expect(budgeted).toMatchObject({ applied: 600, complete: false });
    expect(projectedSeq(app, run.id)).toBe(startSeq + total + 600);
    // The remaining catch-up finishes the backlog from the same cursor.
    const finished = app.projector.syncTo(run.id, startSeq + total + 2000);
    expect(finished).toMatchObject({ applied: 2000 - 600, complete: true });
    expect(projectedSeq(app, run.id)).toBe(startSeq + total + 2000);
  });

  it('a failing batch does not advance past the failed event', async () => {
    const { store, app, run } = await setup();
    const startSeq = projectedSeq(app, run.id);
    const total = 2000;
    writeEvents(store, run.id, startSeq + 1, total);

    // Poison one event INSIDE the third page (page 1 = 1..500, page 2 =
    // 501..1000, page 3 starts at 1001): the batch transaction that touches
    // it must roll back as a whole.
    const poisonedSeq = startSeq + 1001;
    const projector = app.projector as unknown as { apply: (event: RuntimeEvent) => unknown };
    const originalApply = projector.apply.bind(app.projector);
    projector.apply = (event) => {
      if (event.streamSeq === poisonedSeq) throw new Error('poisoned synthetic event');
      return originalApply(event);
    };
    try {
      expect(() => app.projector.syncTo(run.id, startSeq + total)).toThrow('poisoned synthetic event');
    } finally {
      projector.apply = originalApply;
    }
    // The failed batch contributed nothing: the cursor sits at the end of
    // the last successfully committed batch (1000).
    expect(projectedSeq(app, run.id)).toBe(startSeq + 1000);

    // A fresh run resumes from its own committed cursor and folds the
    // remaining events exactly once.
    const resumed = app.projector.syncTo(run.id, startSeq + total);
    expect(resumed).toMatchObject({ applied: total - 1000, lastStreamSeq: startSeq + total, complete: true });
    expect(projectedSeq(app, run.id)).toBe(startSeq + total);
  });

  it('a second run catches up from its own committed cursor', async () => {
    const { store, app, run } = await setup();
    const run2 = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'proj-batch-2' });
    const start1 = projectedSeq(app, run.id);
    const start2 = projectedSeq(app, run2.id);
    const total = 2000;
    writeEvents(store, run.id, start1 + 1, total);
    writeEvents(store, run2.id, start2 + 1, total);

    // Run 1 catches up only partway; run 2 catches up fully.
    const partial = app.projector.syncTo(run.id, start1 + 1000);
    expect(partial).toMatchObject({ applied: 1000, complete: true });
    expect(projectedSeq(app, run.id)).toBe(start1 + 1000);

    const full = app.projector.syncTo(run2.id, start2 + total);
    // Run 2's catch-up is independent of run 1's partial progress: it
    // applies ITS ENTIRE backlog, not a delta of run 1's cursor.
    expect(full).toMatchObject({ applied: total, lastStreamSeq: start2 + total, complete: true });
    expect(projectedSeq(app, run2.id)).toBe(start2 + total);
    // Run 1's cursor is untouched by run 2's catch-up.
    expect(projectedSeq(app, run.id)).toBe(start1 + 1000);

    // Run 1 resumes from its own committed cursor.
    const resumed = app.projector.syncTo(run.id, start1 + total);
    expect(resumed).toMatchObject({ applied: total - 1000, complete: true });
    expect(projectedSeq(app, run.id)).toBe(start1 + total);
  });
});
