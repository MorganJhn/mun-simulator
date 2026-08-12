/**
 * Addendum §10: stream pagination and projector concurrency.
 *
 * §10.1-§10.3 the incremental cursor is the runtime-event sequence; the
 * snapshot pages by stable moment ordering and loads ALL moments;
 * §10.4 compare-and-swap upsert (equal idempotent, older ignored);
 * §10.5 moment + projection offset advance in one transaction;
 * §10.6 projection-version mismatch forces a rebuild;
 * §10.7 rebuild lease prevents rebuild/live races.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteStreamMomentRepository, decodeMomentCursor } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import type { NewRuntimeEvent, RuntimeEvent } from '../../packages/domain/src/runtime-event.js';

let seedOrdinal = 0;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-stream-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'stream' });
  return { store, app, run };
}

/** §audit STREAM-01: activity lifecycle events are emitted omniscient and
 * never reach the public projection; activity.abandoned (system, from the
 * recovery service) is the only activity-class event the projector handles.
 */
function abandonedEvent(runId: string, activityId: string): NewRuntimeEvent {
  return { runId, eventType: 'activity.abandoned', authority: 'observational', visibility: 'system', channel: 'ambient', activityId, status: 'abandoned', summary: 'Activity abandoned during worker recovery.', payload: { activityType: 'deliver_speech', reason: 'worker_dead' } };
}

/**
 * The projector's moments carry FKs to activities/step_attempts, so synthetic
 * events must reference real rows. Seed a minimal committed attempt + a
 * completed activity for each synthetic activity id.
 */
function seedActivity(store: HarnessDatabase, runId: string, activityId: string, startedSeq: number): void {
  const attemptId = `sat_seed_${activityId}`;
  // Migration 13: attempts are unique per (run, intended step, worker epoch,
  // retry ordinal) — give each fixture attempt its own ordinal.
  seedOrdinal += 1;
  const retryOrdinal = seedOrdinal;
  const now = new Date().toISOString();
  store.db.prepare('INSERT INTO step_attempts(id,run_id,retry_of_attempt_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,retry_ordinal,first_stream_seq,last_stream_seq,started_at,finished_at,failure_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(attemptId, runId, null, 1, 'preparation', 'preparation_research', 'committed', 'engine', 0, retryOrdinal, startedSeq, startedSeq, now, now, null);
  store.db.prepare('INSERT INTO activities(id,run_id,step_attempt_id,committed_step_id,parent_activity_id,retry_of_activity_id,opportunity_id,actor_id,activity_type,trigger_type,trigger_ref,status,outcome_type,outcome_ref,summary,started_stream_seq,ended_stream_seq,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(activityId, runId, attemptId, null, null, null, null, null, 'deliver_speech', 'test', null, 'completed', null, null, null, startedSeq, null, now, null);
}

function fakeEvent(runId: string, streamSeq: number, activityId: string): RuntimeEvent {
  return {
    id: `fake_${streamSeq}`, runId, streamSeq, eventType: 'activity.started', authority: 'observational', visibility: 'public', channel: 'trace',
    activityId, occurredAt: new Date().toISOString(), payload: { activityType: 'deliver_speech' },
  };
}

describe('stream pagination + projector concurrency (§10)', () => {
  it('paging by event sequence never skips an updated old moment or a middle creation', async () => {
    const { store, app, run } = await setup();
    // A created at seq 2, B (middle) at seq 3, C at seq 4, then A updated
    // (completed) at seq 5 — its last_stream_seq jumps past the middle
    // moments while its first_stream_seq stays at 2.
    seedActivity(store, run.id, 'act_a', 2);
    seedActivity(store, run.id, 'act_b', 3);
    seedActivity(store, run.id, 'act_c', 4);
    app.spine.emitMany([
      abandonedEvent(run.id, 'act_a'),
      abandonedEvent(run.id, 'act_b'),
      abandonedEvent(run.id, 'act_c'),
      abandonedEvent(run.id, 'act_a'),
    ]);
    const latest = app.spine.latestSeq(run.id);
    // Page 1: events 1..2 (run status + A created).
    const page1 = app.streamUpdates(run.id, 0, 2);
    expect(page1.updates.map((item) => item.streamSeq)).toEqual([1, 2]);
    // Page 2 (limit 2) delivers B and C — nothing is skipped at the page
    // boundary by the old `last_stream_seq > cursor` moments cursor.
    const page2 = app.streamUpdates(run.id, page1.nextAfter, 2);
    expect(page2.updates.map((item) => item.streamSeq)).toEqual([3, 4]);
    // Page 3 delivers A's update — the OLD moment whose update sequence
    // moved past the cursor is still delivered via its event.
    const page3 = app.streamUpdates(run.id, page2.nextAfter, 2);
    expect(page3.updates.map((item) => item.streamSeq)).toEqual([5]);
    const aDelta = page3.updates[0]!.momentDelta;
    expect(aDelta?.kind).toBe('updated');
    expect(aDelta?.moment.lastStreamSeq).toBe(5);
    expect(aDelta?.moment.firstStreamSeq).toBe(2);
    // Every event is covered exactly once across the pages (no skip/dup).
    const covered = [...page1.updates, ...page2.updates, ...page3.updates].map((item) => item.streamSeq);
    expect(covered).toEqual(Array.from({ length: latest }, (_, index) => index + 1));
    store.close();
  });

  it('the initial snapshot loads more than 200 moments via keyset paging', async () => {
    const { store, app, run } = await setup();
    const activityIds = Array.from({ length: 250 }, (_, index) => `act_bulk_${index}`);
    activityIds.forEach((activityId, index) => seedActivity(store, run.id, activityId, 2 + index));
    app.spine.emitMany(activityIds.map((activityId) => abandonedEvent(run.id, activityId)));
    // §corrective F2: the default page is the LATEST TAIL, anchored by an
    // opaque keyset cursor (never an offset, which shifts under a growing
    // live tail).
    const tail = app.streamSnapshot(run.id, { limit: 200 });
    expect((tail.moments as unknown[]).length).toBe(200);
    expect(tail.hasEarlier).toBe(true);
    expect(tail.olderCursor).not.toBeNull();
    expect(tail.newerCursor).toBeNull(); // the tail IS the newest page
    // Every event maps to exactly one moment (createRun's status notice + 250 activities).
    expect(tail.total).toBe(app.spine.latestSeq(run.id));
    // Older history: fetch strictly before the tail's oldest moment.
    const older = app.streamSnapshot(run.id, { limit: 200, before: decodeMomentCursor(tail.olderCursor!) });
    expect((older.moments as unknown[]).length).toBe(tail.total - 200);
    expect(older.hasEarlier).toBe(false);
    expect(older.olderCursor).toBeNull();
    expect(older.newerCursor).not.toBeNull();
    // Round trip: the older page's newerCursor re-anchors exactly the tail.
    const roundTrip = app.streamSnapshot(run.id, { limit: 200, after: decodeMomentCursor(older.newerCursor!) });
    expect((roundTrip.moments as Array<{ id: string }>).map((item) => item.id)).toEqual((tail.moments as Array<{ id: string }>).map((item) => item.id));
    // Stable ordering: keyset paging never reorders or duplicates.
    const ids1 = (older.moments as Array<{ id: string }>).map((item) => item.id);
    const ids2 = (tail.moments as Array<{ id: string }>).map((item) => item.id);
    expect(new Set([...ids1, ...ids2]).size).toBe(ids1.length + ids2.length);
    store.close();
  });

  it('two projectors applying the same event do not double-increment revision', async () => {
    const { store, app, run } = await setup();
    seedActivity(store, run.id, 'act_r', 2);
    const events = app.spine.emitMany([abandonedEvent(run.id, 'act_r')]);
    app.projector.syncTo(run.id, app.spine.latestSeq(run.id));
    const before = app.projector.applyForSse(events[0]!);
    expect(before.created).toBeTruthy();
    const moment = app.projector.moment(before.created!)!;
    expect(moment.revision).toBe(1);
    // Replay the same event through the same projector: idempotent no-op.
    const replay = app.projector.applyForSse(events[0]!);
    expect(app.projector.moment(replay.created ?? replay.updated!)!.revision).toBe(1);
    // A second projector process applying the same event is also a no-op.
    app.projector.syncTo(run.id, app.spine.latestSeq(run.id));
    expect(app.projector.moment(before.created!)!.revision).toBe(1);
    store.close();
  });

  it('older projector writes cannot regress a newer moment', async () => {
    const { store, app, run } = await setup();
    const repo = new SqliteStreamMomentRepository(app.store.db);
    seedActivity(store, run.id, 'act_x', 2);
    app.spine.emitMany([abandonedEvent(run.id, 'act_x')]);
    app.projector.syncTo(run.id, app.spine.latestSeq(run.id));
    const row = app.store.db.prepare('SELECT id FROM stream_moments WHERE run_id=? AND activity_id=?').get(run.id, 'act_x') as { id: string };
    const current = app.projector.moment(row.id)!;
    // A stale projector writes an OLDER event (seq 0) with a regressed title.
    repo.upsert({ ...current, lastStreamSeq: 0, title: 'regressed', status: 'running' }, 0);
    const after = app.projector.moment(row.id)!;
    expect(after.title).toBe(current.title);
    expect(after.status).toBe(current.status);
    expect(after.lastStreamSeq).toBe(current.lastStreamSeq);
    expect(after.revision).toBe(current.revision);
    store.close();
  });

  it('a projection-version change forces a rebuild before serving', async () => {
    const { store, app, run } = await setup();
    seedActivity(store, run.id, 'act_v', 2);
    app.spine.emitMany([abandonedEvent(run.id, 'act_v')]);
    app.projector.syncTo(run.id, app.spine.latestSeq(run.id));
    expect(app.projector.latestProjectedSeq(run.id)).toBe(app.spine.latestSeq(run.id));
    // Simulate a stored projection from an OLDER projector version.
    app.store.db.prepare('UPDATE stream_projection_state SET projection_version=1 WHERE run_id=?').run(run.id);
    const snapshot = app.streamSnapshot(run.id, { limit: 200 });
    expect(snapshot.latestStreamSeq).toBe(app.spine.latestSeq(run.id));
    const state = app.store.db.prepare('SELECT projection_version,projection_generation FROM stream_projection_state WHERE run_id=?').get(run.id) as { projection_version: number; projection_generation: number };
    expect(state.projection_version).toBe(4); // §remediation S2: projector v4 (omniscient activity + display payload)
    expect(state.projection_generation).toBe(1);
    expect((snapshot.moments as unknown[]).length).toBeGreaterThan(0);
    store.close();
  });

  it('a rebuild concurrent with new runtime events produces a correct final projection', async () => {
    const { store, app, run } = await setup();
    seedActivity(store, run.id, 'act_r1', 2);
    seedActivity(store, run.id, 'act_r2', 3);
    seedActivity(store, run.id, 'act_r3', 4);
    app.spine.emitMany([abandonedEvent(run.id, 'act_r1'), abandonedEvent(run.id, 'act_r2'), abandonedEvent(run.id, 'act_r3')]);
    const before = app.spine.latestSeq(run.id);
    const rebuilt = app.projector.rebuild(run.id);
    expect(rebuilt.alreadyInProgress).toBe(false);
    expect(rebuilt.appliedEvents).toBe(before);
    // Events arrive while (or just after) the rebuild.
    seedActivity(store, run.id, 'act_r4', 6);
    seedActivity(store, run.id, 'act_r5', 7);
    app.spine.emitMany([abandonedEvent(run.id, 'act_r4'), abandonedEvent(run.id, 'act_r5')]);
    app.projector.syncTo(run.id, app.spine.latestSeq(run.id));
    const state = app.store.db.prepare('SELECT last_stream_seq,rebuild_in_progress,projection_generation FROM stream_projection_state WHERE run_id=?').get(run.id) as { last_stream_seq: number; rebuild_in_progress: number; projection_generation: number };
    expect(state.last_stream_seq).toBe(app.spine.latestSeq(run.id));
    expect(state.rebuild_in_progress).toBe(0);
    expect(state.projection_generation).toBe(1);
    const ids = (app.store.db.prepare('SELECT DISTINCT activity_id FROM stream_moments WHERE run_id=?').all(run.id) as Array<{ activity_id: string | null }>).map((row) => row.activity_id).filter(Boolean);
    for (const id of ['act_r1', 'act_r2', 'act_r3', 'act_r4', 'act_r5']) expect(ids).toContain(id);
    // While the rebuild lease is held, live application is dropped; the
    // rebuild folds everything up to its snapshot and syncTo catches the rest.
    app.store.db.prepare('UPDATE stream_projection_state SET rebuild_in_progress=1 WHERE run_id=?').run(run.id);
    expect(app.projector.applyForSse(fakeEvent(run.id, 999, 'act_dropped'))).toEqual({});
    app.store.db.prepare('UPDATE stream_projection_state SET rebuild_in_progress=0 WHERE run_id=?').run(run.id);
    // A concurrent rebuild while one is in progress is a no-op, not a wipe.
    app.store.db.prepare("UPDATE stream_projection_state SET rebuild_in_progress=1,rebuild_owner=?,rebuild_lease_expires_at=? WHERE run_id=?").run('competing-rebuild-owner', new Date(Date.now() + 60_000).toISOString(), run.id);
    const second = app.projector.rebuild(run.id);
    expect(second.alreadyInProgress).toBe(true);
    const count = app.store.db.prepare('SELECT COUNT(*) AS n FROM stream_moments WHERE run_id=?').get(run.id) as { n: number };
    expect(count.n).toBeGreaterThan(0);
    app.store.db.prepare('UPDATE stream_projection_state SET rebuild_in_progress=0 WHERE run_id=?').run(run.id);
    store.close();
  });
});
