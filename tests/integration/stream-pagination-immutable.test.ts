/**
 * §corrective S3: immutable stream pagination.
 *
 * - page identity is (first_stream_seq, id) — never last_stream_seq,
 *   revision, or status, all of which mutate when a later event updates a
 *   moment. A moment updated across page loads must not duplicate or
 *   vanish from the paged walk.
 * - the paged view renders from ONE source of truth (the query cache the
 *   SSE patch updates) — patching a loaded page's data updates the merged
 *   moments without any reload.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteStreamMomentRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { mergeStreamPages } from '../../apps/web/src/api/workspace-queries.js';
import type { StreamMoment, StreamSnapshot } from '../../apps/web/src/types.js';

process.env.MUN_OPERATOR_TOKEN = 'projection-operator-token';

const moment = (id: string, first: number, last: number, revision: number): StreamMoment => ({
  id,
  runId: 'run_test',
  firstStreamSeq: first,
  lastStreamSeq: last,
  revision,
  projectionVersion: 4,
  kind: 'proceeding',
  hierarchyLevel: 'secondary',
  visibility: 'public' as const,
  status: 'completed',
  title: `Moment ${id}`,
  metadata: {},
  startedAt: '2026-08-08T00:00:00.000Z',
  completedAt: '2026-08-08T00:00:00.000Z',
});

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-paging-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'paging' });
  // Bootstrap the projection with a modest run (deterministic moments).
  app.store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
  for (let i = 0; i < 6; i += 1) {
    const current = app.getRun(run.id);
    if (current.status === 'completed' || current.status === 'paused') break;
    await app.advanceOneStep(run.id);
  }
  return { store, app, run };
}

describe('immutable stream pagination (§corrective S3)', () => {
  it('walking pages with limit=3 yields every moment exactly once before and after a moment update', async () => {
    const { store, app, run } = await setup();
    const walk = (): { ids: string[]; byId: Map<string, StreamMoment> } => {
      const first = app.streamSnapshot(run.id, { limit: 3 });
      const ids: string[] = [];
      const byId = new Map<string, StreamMoment>();
      let cursor: string | null = first.olderCursor;
      for (const m of first.moments) { ids.push(m.id); byId.set(m.id, m); }
      while (cursor !== null) {
        const page = app.streamSnapshot(run.id, { limit: 3, before: decode(cursor) });
        for (const m of page.moments) { ids.push(m.id); byId.set(m.id, m); }
        cursor = page.olderCursor;
      }
      return { ids, byId };
    };
    const decode = (encoded: string) => JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as { firstStreamSeq: number; id: string };

    const before = walk();
    expect(before.ids.length).toBeGreaterThan(3); // more than one page
    expect(new Set(before.ids).size).toBe(before.ids.length); // no duplicates

    // A later event updates an existing moment: revision + last_stream_seq
    // mutate (exactly what the projector does for a touched moment).
    const target = before.byId.get(before.ids[1]!)!;
    const repo = new SqliteStreamMomentRepository(store.db);
    repo.upsert({ ...target, lastStreamSeq: target.lastStreamSeq + 500, revision: target.revision + 1 } as unknown as import('../../packages/domain/src/stream-moment.js').StreamMoment, 0);

    const after = walk();
    expect(after.ids).toEqual(before.ids); // page identity (first_stream_seq, id) is unchanged
    expect(after.byId.get(target.id)!.revision).toBe(target.revision + 1); // the update is visible
    expect(after.byId.get(target.id)!.lastStreamSeq).toBe(target.lastStreamSeq + 500);
    store.close();
  });

  it('mergeStreamPages renders from the (patched) query-cache data — an updated moment in a loaded older page shows without reload', () => {
    const olderPage: StreamSnapshot = {
      runId: 'run_test',
      moments: [moment('smo_old_1', 1, 1, 1), moment('smo_old_2', 2, 2, 1)],
      latestStreamSeq: 2,
      olderCursor: null,
      newerCursor: 'x',
      hasEarlier: false,
      total: 3,
    };
    const live: StreamSnapshot = {
      runId: 'run_test',
      moments: [moment('smo_new_3', 3, 3, 1)],
      latestStreamSeq: 3,
      olderCursor: 'x',
      newerCursor: null,
      hasEarlier: true,
      total: 3,
    };

    const initial = mergeStreamPages([olderPage], live);
    expect(initial.map((m) => m.id)).toEqual(['smo_old_1', 'smo_old_2', 'smo_new_3']);
    expect(initial[0]!.revision).toBe(1);

    // The SSE patch path replaces the page's data in the query cache with a
    // revision-bumped moment (same id, same position).
    const patchedPage: StreamSnapshot = { ...olderPage, moments: [moment('smo_old_1', 1, 9, 2), olderPage.moments[1]!] };
    const updated = mergeStreamPages([patchedPage], live);
    expect(updated.map((m) => m.id)).toEqual(['smo_old_1', 'smo_old_2', 'smo_new_3']); // no duplicates, same order
    expect(updated[0]!.revision).toBe(2); // the updated row's data is what renders
    expect(updated[0]!.lastStreamSeq).toBe(9);
  });
});
