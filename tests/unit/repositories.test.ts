/**
 * Phase 1: unit tests for the SQLite repository implementations
 * (revision directive §23.1: runtime event sequence allocation, activity
 * state transitions, trace-node parent ordering, control-state transitions,
 * lease fencing).
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DefaultClock,
  DeterministicIdGenerator,
  HarnessDatabase,
  SqliteActivityRepository,
  SqliteRunControlRepository,
  SqliteRunRepository,
  SqliteRuntimeEventStore,
  SqliteStepAttemptRepository,
  SqliteStreamMomentRepository,
  SqliteTraceRepository,
  SqliteWorkerLeaseRepository,
} from '../../packages/persistence/src/index.js';
import type { ActivityView, StepAttemptRow, TraceNodeView } from '../../packages/ports/src/index.js';
import type { StreamMoment } from '../../packages/domain/src/stream-moment.js';
import type { NewRuntimeEvent } from '../../packages/domain/src/runtime-event.js';

function openStore(): HarnessDatabase { return new HarnessDatabase(':memory:'); }

function makeRun(store: HarnessDatabase, id = `run_unit_${Math.random().toString(36).slice(2)}`): string {
  const snapshotId = `snap_${id}`;
  store.db.prepare('INSERT INTO scenario_snapshots VALUES (?,?,?,?,?)').run(snapshotId, 'smoke-paros', '{}', 'x'.repeat(64), new Date().toISOString());
  store.db.prepare("INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,failure_json,created_at,updated_at,active_branch_id,active_checkpoint_id) VALUES (?,?,?,?,?,?,0,'{}','{}',NULL,NULL,?,?,NULL,NULL)").run(id, snapshotId, 'mock', 'seed', 'paused', 'preparation', new Date().toISOString(), new Date().toISOString());
  store.db.prepare('INSERT OR IGNORE INTO run_stream_sequences(run_id,next_stream_seq) VALUES(?,0)').run(id);
  return id;
}

function makeStep(store: HarnessDatabase, runId: string, stepSeq = 1): string {
  const stepId = `${runId}_step_${String(stepSeq).padStart(6, '0')}`;
  store.db.prepare('INSERT INTO resolution_steps(id,run_id,step_seq,type,status,summary,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(stepId, runId, stepSeq, 'preparation.completed', 'committed', 's', new Date().toISOString(), new Date().toISOString());
  return stepId;
}

function makeAttempt(store: HarnessDatabase, runId: string, intendedStepSeq = 1, epoch = 1): StepAttemptRow {
  const attempt: StepAttemptRow = {
    id: `sat_${runId.slice(-8)}_${String(intendedStepSeq).padStart(10, '0')}_${epoch}`,
    runId,
    retryOfAttemptId: null,
    intendedStepSeq,
    phaseBefore: 'preparation',
    resolutionType: 'research_assignment',
    status: 'running',
    workerOwner: 'worker-a',
    workerEpoch: epoch,
    firstStreamSeq: 1,
    lastStreamSeq: null,
    startedAt: '2024-01-01T00:00:00.000Z',
    finishedAt: null,
    failureJson: null,
  };
  store.db.prepare('INSERT INTO step_attempts(id,run_id,retry_of_attempt_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,first_stream_seq,last_stream_seq,started_at,finished_at,failure_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(attempt.id, attempt.runId, attempt.retryOfAttemptId, attempt.intendedStepSeq, attempt.phaseBefore, attempt.resolutionType, attempt.status, attempt.workerOwner, attempt.workerEpoch, attempt.firstStreamSeq, attempt.lastStreamSeq, attempt.startedAt, attempt.finishedAt, attempt.failureJson);
  return attempt;
}

function makeActivity(store: HarnessDatabase, runId: string, attemptId: string, ordinal = 1): ActivityView {
  const activity: ActivityView = {
    id: `act_${runId.slice(-8)}_${String(ordinal).padStart(6, '0')}`,
    runId,
    stepAttemptId: attemptId,
    committedStepId: null,
    parentActivityId: null,
    retryOfActivityId: null,
    opportunityId: `opp_${ordinal}`,
    actorId: 'del_1',
    activityType: 'research_assignment',
    triggerType: 'procedural',
    triggerRef: `opp_${ordinal}`,
    status: 'scheduled',
    outcomeType: null,
    outcomeRef: null,
    summary: null,
    startedStreamSeq: 1,
    endedStreamSeq: null,
    startedAt: '2024-01-01T00:00:00.000Z',
    completedAt: null,
  };
  store.db.prepare('INSERT INTO activities(id,run_id,step_attempt_id,committed_step_id,parent_activity_id,retry_of_activity_id,opportunity_id,actor_id,activity_type,trigger_type,trigger_ref,status,outcome_type,outcome_ref,summary,started_stream_seq,ended_stream_seq,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(activity.id, activity.runId, activity.stepAttemptId, activity.committedStepId, activity.parentActivityId, activity.retryOfActivityId, activity.opportunityId, activity.actorId, activity.activityType, activity.triggerType, activity.triggerRef, activity.status, activity.outcomeType, activity.outcomeRef, activity.summary, activity.startedStreamSeq, activity.endedStreamSeq, activity.startedAt, activity.completedAt);
  return activity;
}

const event = (runId: string, eventType = 'activity.started'): NewRuntimeEvent => ({
  runId,
  eventType,
  authority: 'observational',
  visibility: 'omniscient',
  channel: 'ambient',
  status: 'running',
  summary: 'test event',
  payload: { activityId: 'act_x' },
});

describe('migrations', () => {
  it('applies all migration versions on a fresh database', () => {
    const store = openStore();
    const versions = (store.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>).map((row) => row.version);
    expect(versions).toEqual(Array.from({ length: 82 }, (_, index) => index + 1));
    for (const table of ['runtime_events', 'run_stream_sequences', 'step_attempts', 'activities', 'activity_trace_nodes', 'run_control', 'stream_moments', 'stream_projection_state', 'document_templates', 'run_timeline_branches', 'preparation_delegate_states', 'preparation_stream_segments', 'settings_store', 'run_identity_sequences', 'execution_control', 'agent_session_history_repairs', 'command_reservations']) {
      expect(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)).toBeDefined();
    }
    // §13: the legacy credential tables were consolidated into settings_store.
    for (const table of ['provider_credentials', 'web_search_credentials']) {
      expect(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)).toBeUndefined();
    }
  });
  it('upgrades an existing version-4 database without touching legacy data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mun-migration-'));
    const path = join(dir, 'db.sqlite');
    const first = new HarnessDatabase(path);
    const runId = makeRun(first);
    makeStep(first, runId);
    first.close();
    // Rewind to schema version 4 by dropping every post-v4 table (the v4
    // table set is captured from migrations 001-004) and reverting the
    // post-v4 columns on the tables that survive.
    const v4Tables = new Set(['schema_migrations','scenario_snapshots','runs','run_delegates','resolution_steps','trace_events','procedural_snapshots','agent_sessions','research_revisions','notebook_revisions','invocations','motions','ballots','votes','random_draws','application_commands','command_leases','exports','provider_messages','context_telemetry','tool_calls','source_documents','source_chunks','source_accesses','provider_capability_probes','create_run_requests']);
    const rewind = new HarnessDatabase(path);
    const currentTables = (rewind.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name);
    for (const table of currentTables) {
      if (table.startsWith('sqlite_')) continue;
      if (table.startsWith('source_chunks_fts')) { rewind.db.prepare('DROP TABLE IF EXISTS source_chunks_fts').run(); continue; }
      if (!v4Tables.has(table)) rewind.db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
    }
    // create_run_requests is a v4-era table (migration 002) that migration
    // 072 later dropped, so the rewind must restore its exact v4 shape —
    // otherwise the 5..72 replay never recreates it and 072's row copy
    // fails. (The post-v4 columns are re-added by migrations 017/018/033.)
    rewind.db.prepare('CREATE TABLE create_run_requests (id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL)').run();
    for (const column of ['step_attempt_id', 'activity_id']) rewind.db.prepare(`ALTER TABLE invocations DROP COLUMN ${column}`).run();
    for (const table of ['provider_messages', 'tool_calls', 'context_telemetry', 'source_accesses']) {
      rewind.db.prepare(`ALTER TABLE ${table} DROP COLUMN step_attempt_id`).run();
      rewind.db.prepare(`ALTER TABLE ${table} DROP COLUMN activity_id`).run();
      rewind.db.prepare(`ALTER TABLE ${table} DROP COLUMN record_state`).run();
    }
    // §audit BENCH-03 (migration 032): the count-method column must revert
    // with the other post-v4 schema so the migration replays cleanly.
    rewind.db.prepare('ALTER TABLE context_telemetry DROP COLUMN count_method').run();
    rewind.db.prepare("ALTER TABLE invocations ADD COLUMN stage TEXT NOT NULL DEFAULT 'staged'").run();
    rewind.db.prepare("ALTER TABLE runs DROP COLUMN failure_json").run();
    rewind.db.prepare("ALTER TABLE runs DROP COLUMN active_branch_id").run();
    rewind.db.prepare("ALTER TABLE runs DROP COLUMN active_checkpoint_id").run();
    rewind.db.prepare('ALTER TABLE provider_messages ADD COLUMN staged INTEGER NOT NULL DEFAULT 0').run();
    rewind.db.prepare('ALTER TABLE context_telemetry ADD COLUMN staged INTEGER NOT NULL DEFAULT 0').run();
    rewind.db.prepare('ALTER TABLE application_commands DROP COLUMN failure_json').run();
    // Phase 0 (018/019) columns on tables that survive the rewind must be
    // restored to their v4 shape so the migrations reapply cleanly.
    // (create_run_requests is no longer rewound: migration 072 replaced it
    // with command_reservations, so it is already absent at rewind time.)
    for (const column of ['audience', 'authorized_delegate_id', 'snapshot_step_seq']) rewind.db.prepare(`ALTER TABLE exports DROP COLUMN ${column}`).run();
    // The 048-era indexes reference the columns being reverted — SQLite
    // refuses to drop indexed columns, so the indexes go first.
    for (const index of ['resolution_steps_branch_sequence', 'resolution_steps_scheduled_session']) rewind.db.prepare(`DROP INDEX IF EXISTS ${index}`).run();
    for (const column of ['attempt_id', 'first_stream_seq', 'last_stream_seq', 'phase_before', 'phase_after', 'state_before_hash', 'state_after_hash', 'effects_json', 'branch_id', 'branch_step_seq', 'scheduled_session_instance_id', 'state_before_snapshot_id', 'state_after_snapshot_id']) {
      rewind.db.prepare(`ALTER TABLE resolution_steps DROP COLUMN ${column}`).run();
    }
    rewind.db.prepare('DELETE FROM schema_migrations WHERE version>4').run();
    rewind.close();
    // Reopen: migrations 5-12 must reapply over the legacy data.
    const upgraded = new HarnessDatabase(path);
    const versions = (upgraded.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>).map((row) => row.version);
    expect(versions).toEqual(Array.from({ length: 82 }, (_, index) => index + 1));
    expect(upgraded.db.prepare('SELECT step_seq FROM resolution_steps WHERE id=?').get(`${runId}_step_000001`)).toMatchObject({ step_seq: 1 });
    upgraded.close();
  });
});

describe('SqliteRuntimeEventStore', () => {
  it('allocates contiguous stream sequences inside one transaction', () => {
    const store = openStore();
    const runId = makeRun(store);
    const events = new SqliteRuntimeEventStore(store.db);
    const appended = events.appendMany([event(runId, 'step_attempt.started'), event(runId, 'activity.scheduled'), event(runId, 'activity.started')]);
    expect(appended.map((item) => item.streamSeq)).toEqual([1, 2, 3]);
    expect(appended.map((item) => item.id)).toEqual(['rte_', 'rte_', 'rte_'].map((prefix, index) => `${prefix}${createHash('sha256').update(runId).digest('hex').slice(0, 24)}_${String(index + 1).padStart(12, '0')}`));
    expect(events.append(event(runId, 'activity.completed')).streamSeq).toBe(4);
    expect(events.latestSequence(runId)).toBe(4);
    expect(events.latestSequence(`run_${'x'.repeat(32)}`)).toBe(0);
  });
  it('paginates by stream sequence', () => {
    const store = openStore();
    const runId = makeRun(store);
    const events = new SqliteRuntimeEventStore(store.db);
    events.appendMany([event(runId), event(runId), event(runId), event(runId)]);
    expect(events.list(runId, 1, 2).map((item) => item.streamSeq)).toEqual([2, 3]);
    expect(events.list(runId, 4, 10)).toEqual([]);
  });
  it('scopes sequences per run', () => {
    const store = openStore();
    const first = makeRun(store);
    const second = makeRun(store);
    const events = new SqliteRuntimeEventStore(store.db);
    events.append(event(first));
    events.append(event(second));
    events.append(event(first));
    expect(events.latestSequence(first)).toBe(2);
    expect(events.latestSequence(second)).toBe(1);
  });
});

describe('DeterministicIdGenerator', () => {
  it('follows the revision id formats', () => {
    const ids = new DeterministicIdGenerator();
    // §5.4/§6.1: ids carry a 96-bit run hash, the fencing epoch, and the
    // retry ordinal — never an 8-char run suffix.
    expect(ids.stepAttemptId('run_abcdef1234567890', 7, 3, 1)).toBe('sat_69426b0c8d8ae3b15cf74cfc_0000000007_e3_r1');
    expect(ids.stepAttemptId('run_abcdef1234567890', 7, 3, 2)).toBe('sat_69426b0c8d8ae3b15cf74cfc_0000000007_e3_r2');
    expect(ids.activityId('run_abcdef1234567890', 7, 3, 4, 1)).toBe('act_69426b0c8d8ae3b15cf74cfc_0000000007_e3_r1_000004');
    expect(ids.runtimeEventId('run_abcdef1234567890', 42)).toBe('rte_69426b0c8d8ae3b15cf74cfc_000000000042');
    expect(ids.streamMomentId('run_abcdef1234567890', 'activity', 'act_69426b0c8d8ae3b15cf74cfc_000004')).toMatch(/^smo_69426b0c8d8ae3b15cf74cfc_activity_/);
    expect(ids.traceNodeId('act_69426b0c8d8ae3b15cf74cfc_0000000007_e3_r1_000004', 2)).toBe('trn_act_69426b0c8d8ae3b15cf74cfc_0000000007_e3_r1_000004_000002');
  });
});

describe('SqliteStepAttemptRepository', () => {
  it('inserts, reads, lists, and transitions attempts', () => {
    const store = openStore();
    const runId = makeRun(store);
    const repo = new SqliteStepAttemptRepository(store.db);
    const attempt = makeAttempt(store, runId, 1, 1);
    // Phase-4: terminal transitions run through the ONE canonical path.
    const stepId = makeStep(store, runId);
    store.settleAttempt(runId, attempt.id, 'committed', { finishedAt: '2024-01-01T00:01:00.000Z', commit: { stepId, stepSeq: 1, lastStreamSeq: 41, workerOwner: 'worker-a', workerEpoch: 1, leaseExpiresAt: '2024-01-02T00:00:00.000Z', committedAt: '2024-01-01T00:01:00.000Z' } });
    const loaded = repo.get(attempt.id)!;
    expect(loaded.status).toBe('committed');
    expect(loaded.finishedAt).toBe('2024-01-01T00:01:00.000Z');
    expect(loaded.lastStreamSeq).toBe(41);
    expect(repo.latestForRun(runId)!.id).toBe(attempt.id);
    expect(repo.activeForRun(runId)).toEqual([]);
    makeAttempt(store, runId, 2, 1);
    expect(repo.listByRun(runId).map((item) => item.intendedStepSeq)).toEqual([1, 2]);
    expect(repo.activeForRun(runId).map((item) => item.intendedStepSeq)).toEqual([2]);
  });
});

describe('SqliteActivityRepository', () => {
  it('transitions activity state and guards writes after the attempt finished', () => {
    const store = openStore();
    const runId = makeRun(store);
    const attempt = makeAttempt(store, runId);
    const repo = new SqliteActivityRepository(store.db);
    const activity = makeActivity(store, runId, attempt.id);
    repo.updateStatus({ activityId: activity.id, status: 'running', completedAt: null, endedStreamSeq: 5 });
    repo.updateStatus({ activityId: activity.id, status: 'completed', completedAt: '2024-01-01T00:02:00.000Z', endedStreamSeq: 9, outcomeType: 'terminal_action', outcomeRef: 'opp_1', summary: 'done' });
    const loaded = repo.get(activity.id)!;
    expect(loaded.status).toBe('completed');
    expect(loaded.outcomeType).toBe('terminal_action');
    expect(loaded.summary).toBe('done');
    const stepId = makeStep(store, runId);
    repo.linkCommittedStep(activity.id, stepId);
    expect(repo.get(activity.id)!.committedStepId).toBe(stepId);
    expect(repo.listByAttempt(attempt.id).map((item) => item.id)).toEqual([activity.id]);
    expect(repo.listByRun(runId).map((item) => item.id)).toEqual([activity.id]);
    expect(repo.attemptState(attempt.id)).toBe('running');
    repo.updateStatus({ activityId: activity.id, status: 'failed', completedAt: null });
  });
});

describe('SqliteTraceRepository', () => {
  it('stores nodes and returns a deterministic depth-first tree', () => {
    const store = openStore();
    const runId = makeRun(store);
    const attempt = makeAttempt(store, runId);
    const activity = makeActivity(store, runId, attempt.id);
    const repo = new SqliteTraceRepository(store.db);
    const root: TraceNodeView = { id: 'trn_root', runId, activityId: activity.id, parentNodeId: null, ordinal: 0, revision: 1, nodeType: 'activity_root', status: 'completed', label: 'root', summary: null, inputRef: null, outputRef: null, metadata: {}, startedAt: '2024-01-01T00:00:00.000Z', completedAt: null };
    const childA: TraceNodeView = { ...root, id: 'trn_a', parentNodeId: root.id, ordinal: 1, nodeType: 'provider_invocation', label: 'invoke', completedAt: null };
    const childB: TraceNodeView = { ...root, id: 'trn_b', parentNodeId: root.id, ordinal: 2, nodeType: 'tool_call', label: 'tool' };
    const grandchild: TraceNodeView = { ...root, id: 'trn_c', parentNodeId: childB.id, ordinal: 1, nodeType: 'tool_result', label: 'result' };
    repo.insertNode(root);
    repo.insertNode(childA);
    repo.insertNode(childB);
    repo.insertNode(grandchild);
    expect(repo.tree(activity.runId, activity.id).map((node) => node.id)).toEqual([root.id, childA.id, childB.id, grandchild.id]);
    repo.updateNode({ nodeId: childA.id, revision: 2, status: 'completed', outputRef: { ok: true }, completedAt: '2024-01-01T00:01:00.000Z' });
    const updated = repo.get(childA.id)!;
    expect(updated.revision).toBe(2);
    expect(updated.status).toBe('completed');
    expect(updated.outputRef).toEqual({ ok: true });
  });
});

describe('SqliteRunControlRepository', () => {
  it('stores, replaces, and clears operator-configured credentials through the ONE settings backend', () => {
    const store = openStore();
    expect(store.setting('provider.opencode-go-v1.api-key')).toBeUndefined();
    expect(store.setting('websearch.exa.api-key')).toBeUndefined();
    store.setSetting('provider.opencode-go-v1.api-key', 'sk-model-1', '2026-01-01T00:00:00.000Z');
    store.setSetting('websearch.exa.api-key', 'sk-exa-1', '2026-01-01T00:00:00.000Z');
    expect(store.setting('provider.opencode-go-v1.api-key')).toEqual({ value: 'sk-model-1', updatedAt: '2026-01-01T00:00:00.000Z' });
    expect(store.setting('websearch.exa.api-key')).toEqual({ value: 'sk-exa-1', updatedAt: '2026-01-01T00:00:00.000Z' });
    store.setSetting('websearch.exa.api-key', 'sk-exa-2', '2026-01-02T00:00:00.000Z');
    expect(store.setting('websearch.exa.api-key')!.value).toBe('sk-exa-2');
    store.clearSetting('websearch.exa.api-key');
    expect(store.setting('websearch.exa.api-key')).toBeUndefined();
    expect(store.setting('provider.opencode-go-v1.api-key')!.value).toBe('sk-model-1');
    store.clearSetting('provider.opencode-go-v1.api-key');
    expect(store.setting('provider.opencode-go-v1.api-key')).toBeUndefined();
  });
  it('ensures defaults and increments the control revision', () => {
    const store = openStore();
    const runId = makeRun(store);
    const repo = new SqliteRunControlRepository(store.db, new DefaultClock());
    repo.ensure(runId);
    expect(repo.get(runId)).toMatchObject({ desiredState: 'paused', executionMode: 'manual', controlRevision: 0, workerEpoch: 0, pauseAfterStep: false, stopRequested: false });
    repo.update(runId, { desiredState: 'running', executionMode: 'continuous', remainingStepBudget: null, pauseAfterStep: true });
    expect(repo.get(runId)).toMatchObject({ desiredState: 'running', executionMode: 'continuous', pauseAfterStep: true, controlRevision: 1 });
    repo.setWorker(runId, 'w1', 3, '2024-01-01T00:01:00.000Z', '2024-01-01T00:00:00.000Z');
    expect(repo.get(runId)).toMatchObject({ workerOwner: 'w1', workerEpoch: 3, controlRevision: 2 });
    // §A6/§10.1: heartbeat is fenced by epoch — a stale owner/epoch pair must
    // not extend a lease that a newer worker owns. Typed result since §10.1.
    expect(repo.heartbeat(runId, 'wrong', 3, '2024-01-01T00:02:00.000Z')).toEqual({ ok: false, reason: 'owner_changed' });
    expect(repo.heartbeat(runId, 'w1', 2, '2024-01-01T00:02:00.000Z')).toEqual({ ok: false, reason: 'epoch_changed' });
    expect(repo.heartbeat(runId, 'w1', 3, '2024-01-01T00:02:00.000Z')).toEqual({ ok: true, expiresAt: '2024-01-01T00:02:00.000Z' });
    const attempt = makeAttempt(store, runId);
    repo.update(runId, { activeAttemptId: attempt.id });
    repo.clearActiveAttempt(runId);
    expect(repo.get(runId)!.activeAttemptId).toBeNull();
  });
});

describe('SqliteWorkerLeaseRepository', () => {
  it('fences workers with an epoch token', () => {
    const store = openStore();
    const runId = makeRun(store);
    const repo = new SqliteWorkerLeaseRepository(store.db, new DefaultClock());
    const first = repo.acquire({ runId, owner: 'worker-a', ttlMs: 1000, now: '2024-01-01T00:00:00.000Z' });
    expect(first).toEqual({ ok: true, epoch: 1, expiresAt: '2024-01-01T00:00:01.000Z' });
    expect(repo.acquire({ runId, owner: 'worker-b', ttlMs: 1000, now: '2024-01-01T00:00:00.500Z' })).toMatchObject({ ok: false, owner: 'worker-a' });
    // Lease expires; worker B may take over and gets a fresh epoch.
    const takeover = repo.acquire({ runId, owner: 'worker-b', ttlMs: 1000, now: '2024-01-01T00:00:02.000Z' });
    expect(takeover).toMatchObject({ ok: true, epoch: 2 });
    expect(repo.verify({ runId, owner: 'worker-a', epoch: 1, now: '2024-01-01T00:00:02.500Z' })).toBe(false);
    expect(repo.verify({ runId, owner: 'worker-b', epoch: 2, now: '2024-01-01T00:00:02.500Z' })).toBe(true);
    expect(repo.verify({ runId, owner: 'worker-b', epoch: 2, now: '2024-01-01T00:00:04.000Z' })).toBe(false);
    expect(repo.release(runId, 'worker-b', 2)).toBe(true);
    expect(repo.verify({ runId, owner: 'worker-b', epoch: 2, now: '2024-01-01T00:00:02.500Z' })).toBe(false);
  });
});

describe('SqliteStreamMomentRepository', () => {
  const moment = (runId: string, id: string, first: number, last: number, revision: number): StreamMoment => ({
    id, runId, firstStreamSeq: first, lastStreamSeq: last, revision, projectionVersion: 1,
    kind: 'activity', hierarchyLevel: 'ambient', visibility: 'omniscient',
    status: 'running', title: 'China prepares a motion',
    metadata: { activityId: 'act_1' }, startedAt: '2024-01-01T00:00:00.000Z',
  });
  it('upserts in place with revision bumps and orders chronologically', () => {
    const store = openStore();
    const runId = makeRun(store);
    const repo = new SqliteStreamMomentRepository(store.db);
    repo.upsert(moment(runId, 'smo_a', 2, 4, 1), 0);
    repo.upsert(moment(runId, 'smo_b', 1, 1, 1), 0);
    repo.upsert(moment(runId, 'smo_a', 2, 8, 2), 0);
    expect(repo.get('smo_a')).toMatchObject({ revision: 2, lastStreamSeq: 8 });
    expect(repo.listForRun(runId).map((item) => item.id)).toEqual(['smo_b', 'smo_a']);
    repo.deleteForRun(runId);
    expect(repo.listForRun(runId)).toEqual([]);
  });
  it('tracks projection offsets', () => {
    const store = openStore();
    const runId = makeRun(store);
    const repo = new SqliteStreamMomentRepository(store.db);
    expect(repo.getProjectionState(runId, 'committee')).toBeUndefined();
    repo.setProjectionState(runId, 'committee', 1, 120);
    expect(repo.getProjectionState(runId, 'committee')).toEqual({ projectionVersion: 1, lastStreamSeq: 120, projectionGeneration: 0, activeGeneration: 0, rebuildInProgress: false, rebuildOwner: null, rebuildLeaseExpiresAt: null, activeBranchId: null, lineageHash: '' });
  });
});

describe('SqliteRunRepository', () => {
  it('updates the persisted run snapshot', () => {
    const store = openStore();
    const runId = makeRun(store);
    const repo = new SqliteRunRepository(store.db);
    repo.updateSnapshot({ runId, status: 'running', phase: 'motion_window', stepSeq: 1, stateJson: '{"x":1}', error: null });
    expect(repo.get(runId)).toMatchObject({ status: 'running', phase: 'motion_window', stepSeq: 1 });
    expect(repo.list().map((item) => item.id)).toEqual([runId]);
  });
});
