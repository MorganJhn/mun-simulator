/**
 * §17.1/§17.2: query-plan audit — every hot read path must be served by an
 * index.
 *
 * Each assertion runs the EXACT application SQL (verbatim from the
 * repository/service call sites) through EXPLAIN QUERY PLAN against a
 * populated run and pins the expected index name. A future schema change
 * that silently degrades a hot query to a full table scan fails here.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

const PROJECTOR = 'committee-stream-v1';

async function boot(): Promise<{ store: HarnessDatabase; runId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-query-plans-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'query-plans' });
  let done = (await app.advanceOneStep(run.id), app.getRun(run.id));
  while (done.status !== 'completed') done = (await app.advanceOneStep(run.id), app.getRun(run.id));
  return { store, runId: run.id };
}

function planDetail(db: Database.Database, sql: string, ...binds: unknown[]): string {
  const rows = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...binds) as Array<{ detail: string }>;
  return rows.map((row) => row.detail).join(' | ');
}

/** The index SQLite created for UNIQUE(run_id, public_seq) — its autoindex
 * name is version-dependent, so it is resolved by shape, never hardcoded. */
function publicSeqIndexName(db: Database.Database): string {
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='trace_events'").all() as Array<{ name: string }>;
  for (const row of indexes) {
    const columns = db.prepare(`PRAGMA index_xinfo('${row.name}')`).all() as Array<{ name: string | null; key: number }>;
    const keyColumns = columns.filter((column) => column.key === 1).map((column) => column.name);
    if (keyColumns.length === 2 && keyColumns[0] === 'run_id' && keyColumns[1] === 'public_seq') return row.name;
  }
  throw new Error('No (run_id, public_seq) index on trace_events');
}

describe('§17.1 hot-query plans are index-served', () => {
  it('each of the nine hot queries uses its expected index', async () => {
    const { store, runId } = await boot();
    const delegateRow = store.db.prepare('SELECT id FROM run_delegates WHERE run_id=? ORDER BY roster_position LIMIT 1').get(runId) as { id: string } | undefined;
    const delegateId = delegateRow?.id ?? 'del';
    const attemptRow = store.db.prepare('SELECT id FROM step_attempts WHERE run_id=? ORDER BY intended_step_seq LIMIT 1').get(runId) as { id: string } | undefined;
    const attemptId = attemptRow?.id ?? 'sat';

    // 1. Runtime event list after cursor (SqliteRuntimeEventRepository.list).
    expect(planDetail(store.db, 'SELECT * FROM runtime_events WHERE run_id=? AND stream_seq>? ORDER BY stream_seq LIMIT ?', runId, 100, 50)).toContain('idx_runtime_events_run_seq');

    // 2. Stream moment page before/after cursor with the active-generation
    // filter (SqliteStreamMomentRepository.listPageOlderThan/listPageNewerThan).
    const beforePlan = planDetail(
      store.db,
      `SELECT * FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0) AND (first_stream_seq<? OR (first_stream_seq=? AND id<?)) ORDER BY first_stream_seq DESC,id DESC LIMIT ?`,
      runId, PROJECTOR, 10, 10, 'cursor', 20,
    );
    expect(beforePlan).toContain('idx_stream_moments_run_seq');
    const afterPlan = planDetail(
      store.db,
      `SELECT * FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0) AND (first_stream_seq>? OR (first_stream_seq=? AND id>?)) ORDER BY first_stream_seq,id LIMIT ?`,
      runId, PROJECTOR, 10, 10, 'cursor', 20,
    );
    expect(afterPlan).toContain('idx_stream_moments_run_seq');

    // 3. Open participation windows (HarnessDatabase.listParticipationWindows).
    expect(planDetail(store.db, 'SELECT * FROM participation_windows WHERE run_id=? AND status=? ORDER BY created_at,id', runId, 'open')).toContain('participation_windows_run_status');

    // 4. Submission responder sets (HarnessDatabase.submissionResponderSets).
    expect(planDetail(store.db, "SELECT opportunity_id, delegate_id FROM delegate_action_submissions WHERE run_id=? AND status IN ('validated','consumed','received') ORDER BY created_at,id", runId)).toContain('idx_submissions_run_status');

    // 5. Effective controllers by delegate (HarnessDatabase.effectiveControllers).
    expect(planDetail(store.db, "SELECT * FROM delegate_control_assignments WHERE run_id=? AND delegate_id=? AND status IN ('active','scheduled') ORDER BY active_from_step_seq,id", runId, delegateId)).toContain('delegate_control_run_delegate');

    // 6. Public events after the delegate cursor (HarnessDatabase.publicEventsAfter).
    expect(planDetail(store.db, 'SELECT * FROM trace_events WHERE run_id=? AND visibility=? AND public_seq>? ORDER BY public_seq LIMIT ?', runId, 'public', 5, 50)).toContain(publicSeqIndexName(store.db));

    // 7. Room messages before/after sequence (HarnessDatabase.roomMessagesAfter/roomMessagesBefore).
    // Either serving index is correct — the run-scoped (run_id, room_id, room_seq) index or the
    // unique (room_id, room_seq) index; SQLite prefers one or the other depending on table size.
    expect(planDetail(store.db, 'SELECT * FROM deliberation_room_messages WHERE run_id=? AND room_id=? AND room_seq>? ORDER BY room_seq,id LIMIT ?', runId, 'room', 0, 50)).toMatch(/USING INDEX (deliberation_room_messages_run|room_message_sequence_unique)/);
    expect(planDetail(store.db, 'SELECT * FROM deliberation_room_messages WHERE run_id=? AND room_id=? AND room_seq<? ORDER BY room_seq DESC,id DESC LIMIT ?', runId, 'room', 50, 50)).toMatch(/USING INDEX (deliberation_room_messages_run|room_message_sequence_unique)/);

    // 8. Open activity rows by attempt (HarnessDatabase.openActivities).
    expect(planDetail(store.db, "SELECT id,activity_type,actor_id,trigger_type FROM activities WHERE step_attempt_id=? AND status IN ('scheduled','running','waiting')", attemptId)).toContain('idx_activities_attempt');

    // 9. Active run ids (HarnessDatabase.activeRunIds).
    expect(planDetail(store.db, "SELECT id FROM runs WHERE status IN ('running','paused')")).toContain('idx_runs_status');

    store.close();
  }, 60_000);
});
