/**
 * Phase 4 §9.4: deterministic projection effects + §9.5 StreamQueryService.
 *
 * Every applied event writes a stream_projection_effects row IN THE SAME
 * transaction as its moment update; the event -> affected-moment mapping is
 * deterministic, so historical replay resolves deltas without re-running
 * projector mutation logic.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-effects-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'effects' });
  let done = (await app.advanceOneStep(run.id), app.getRun(run.id));
  while (done.status !== 'completed') done = (await app.advanceOneStep(run.id), app.getRun(run.id));
  return { store, app, run };
}

describe('projection effects (§9.4) + StreamQueryService (§9.5)', () => {
  it('every applied event records a deterministic effect row in the same transaction', async () => {
    const { app, run } = await setup();
    const tail = app.spine.latestSeq(run.id);
    const result = app.projector.syncTo(run.id, tail);
    expect(result.complete).toBe(true);
    expect(result.lastStreamSeq).toBe(tail);
    expect(tail).toBeGreaterThan(500);

    // One effect row per applied event (the broker applied them on emit),
    // ascending, all seqs covered.
    const rows = app.store.db.prepare('SELECT stream_seq AS s,effect_kind AS k,moment_id AS m FROM stream_projection_effects WHERE run_id=? ORDER BY stream_seq').all(run.id) as Array<{ s: number; k: string; m: string | null }>;
    expect(rows).toHaveLength(tail);
    expect(rows[0]!.s).toBe(1);
    expect(rows.at(-1)!.s).toBe(tail);
    for (let i = 1; i < rows.length; i += 1) expect(rows[i]!.s).toBe(rows[i - 1]!.s + 1);
    // Effects are in the allowed kinds; moments referenced exist and were
    // touched by that exact event.
    for (const row of rows) {
      expect(['none', 'created', 'updated']).toContain(row.k);
      if (row.m !== null) {
        const moment = app.projector.moment(row.m);
        expect(moment).toBeDefined();
        expect(moment!.firstStreamSeq <= row.s && moment!.lastStreamSeq >= row.s).toBe(true);
      }
    }
    app.store.close();
  });

  it('updateFor resolves the same delta the live edge computed, without re-applying', async () => {
    const { app, run } = await setup();
    app.projector.syncTo(run.id, app.spine.latestSeq(run.id));

    // Pick a moment-touching event from the durable stream.
    const rows = app.store.db.prepare('SELECT stream_seq AS s,effect_kind AS k,moment_id AS m FROM stream_projection_effects WHERE run_id=? AND moment_id IS NOT NULL ORDER BY stream_seq LIMIT 1').get(run.id) as { s: number; k: string; m: string };
    const event = app.spine.store.list(run.id, rows.s - 1, 1)[0]!;
    // The deterministic effect row IS the live delta (test-only replay helper retired).
    const resolved = app.streamQuery.updateFor(event);
    expect(resolved).toEqual(rows.k === 'created' ? { created: rows.m } : { updated: rows.m });

    // A 'none' event resolves to an empty delta.
    const noneRow = app.store.db.prepare('SELECT stream_seq AS s FROM stream_projection_effects WHERE run_id=? AND effect_kind=\'none\' ORDER BY stream_seq LIMIT 1').get(run.id) as { s: number } | undefined;
    if (noneRow !== undefined) {
      const noneEvent = app.spine.store.list(run.id, noneRow.s - 1, 1)[0]!;
      expect(app.streamQuery.updateFor(noneEvent)).toEqual({});
    }
    app.store.close();
  });

  it('updateFor reports a missing effect row as unavailable', async () => {
    const { app, run } = await setup();
    app.projector.syncTo(run.id, app.spine.latestSeq(run.id));
    const event = app.spine.store.list(run.id, 0, 1)[0]!;
    app.store.db.prepare('DELETE FROM stream_projection_effects WHERE run_id=? AND projector_name=? AND projection_version=? AND stream_seq=?').run(run.id, 'committee-stream-v1', 4, event.streamSeq);

    expect(app.streamQuery.updateFor(event)).toBeUndefined();
    app.store.close();
  });

  it('updates() pages the deterministic event -> moment mapping after a sequence', async () => {
    const { app, run } = await setup();
    app.projector.syncTo(run.id, app.spine.latestSeq(run.id));

    const page = app.streamQuery.updates(run.id, 0, 100);
    expect(page.kind).toBe('updates');
    if (page.kind !== 'updates') return;
    expect(page.updates.length).toBeGreaterThan(0);
    expect(page.updates[0]!.streamSeq).toBe(1);
    expect(page.updates[page.updates.length - 1]!.streamSeq).toBeLessThanOrEqual(100);
    for (const update of page.updates) {
      expect(update.effectKind).toMatch(/^(none|created|updated)$/);
      if (update.effectKind === 'none') {
        expect(update.moment).toBeUndefined();
        expect(update.delta).toEqual({});
      } else {
        expect(update.moment).toBeDefined();
        // The delta names the exact affected moment.
        expect(update.effectKind === 'created' ? update.delta.created : update.delta.updated).toBe(update.moment!.id);
      }
    }

    // Paging continues contiguously past the first page.
    const next = app.streamQuery.updates(run.id, page.updates[page.updates.length - 1]!.streamSeq, 100);
    expect(next.kind).toBe('updates');
    if (next.kind !== 'updates') return;
    expect(next.updates[0]!.streamSeq).toBe(page.updates[page.updates.length - 1]!.streamSeq + 1);
    app.store.close();
  });

  it('snapshot() serves the newest page with correct before/after flags', async () => {
    const { app, run } = await setup();
    app.projector.syncTo(run.id, app.spine.latestSeq(run.id));

    const first = app.streamQuery.snapshot(run.id, { limit: 20 });
    expect(first.moments.length).toBeGreaterThan(0);
    expect(first.hasAfter).toBe(false);
    expect(first.hasBefore).toBe(true);

    // Keyset walk backward to the oldest page.
    let cursor = first.moments[0]!;
    let depth = 0;
    let hasBefore = first.hasBefore;
    while (hasBefore && depth < 50) {
      const older = app.streamQuery.snapshot(run.id, { before: { firstStreamSeq: cursor.firstStreamSeq, id: cursor.id }, limit: 20 });
      if (older.moments.length === 0) break; // reached the global oldest page
      expect(older.moments[0]!.firstStreamSeq).toBeLessThanOrEqual(cursor.firstStreamSeq);
      cursor = older.moments[0]!;
      hasBefore = older.hasBefore;
      depth += 1;
    }
    expect(depth).toBeGreaterThan(0);
    // The oldest page has nothing strictly older.
    const oldest = app.streamQuery.snapshot(run.id, { before: { firstStreamSeq: cursor.firstStreamSeq, id: cursor.id }, limit: 20 });
    expect(oldest.hasBefore).toBe(false);
    app.store.close();
  });
});
