/**
 * Final phase: schema migrations boot fresh and upgrade a schema-11 database
 * to the current version (17) without losing or corrupting legacy data.
 *
 * - Fresh boot: `HarnessDatabase` applies every migration and a full mock run
 *   passes every integrity check.
 * - v11 upgrade: migrations 001-011 are applied to a bare database, a
 *   representative legacy dataset is inserted (the tables the 012-017
 *   rebuilds read: runs, step_attempts, activities, trace nodes, tool_calls,
 *   context_telemetry, run_control, stream state, create-run requests), and
 *   opening `HarnessDatabase` applies 012-017. Every legacy row survives,
 *   the new columns exist, and the upgraded store can still create and run a
 *   fresh run to completion with a clean integrity report.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { sha256Canonical } from '../../packages/domain/src/canonical-json.js';

const MIGRATIONS = [
  '001_initial.sql',
  '002_create_run_requests.sql',
  '003_add_message_payload.sql',
  '004_link_invocations_to_steps.sql',
  '005_add_runtime_stream.sql',
  '006_add_attempt_activity_links.sql',
  '007_add_run_control_and_worker_fencing.sql',
  '008_add_stream_projection.sql',
  '009_add_command_failure.sql',
  '010_add_boundary_execution_mode.sql',
  '011_drop_legacy_staged_flags.sql',
  '012_add_recovery_and_attempt_oc.sql',
  '013_attempt_identity_retry_ordinal.sql',
  '014_collision_safe_identities.sql',
  '015_activity_terminal_states.sql',
  '016_projection_generation.sql',
  '017_create_request_reservation.sql',
  '018_phase0_residual_integrity.sql',
  '019_export_audience.sql',
  '020_add_committee_sessions.sql',
  '021_add_generic_motions.sql',
  '022_add_committee_documents.sql',
  '023_repair_phase2_motion_backfill.sql',
  '024_add_runtime_event_scope.sql',
  '025_add_deliberation_rooms.sql',
  '026_add_draft_resolution_questions.sql',
  '027_add_chair_controls.sql',
  '028_participation_window_revision.sql',
  '029_delegate_suggestions.sql',
  '030_participation_window_responders.sql',
  '031_submission_opportunity_index.sql',
  '032_context_telemetry_count_method.sql',
  '033_create_run_reservation_fencing.sql',
  '034_participation_window_context.sql',
  '035_controller_effective_unique.sql',
  '036_blocking_query_indexes.sql',
  '037_planning_snapshot_indexes.sql',
  '038_control_assignment_created_at.sql',
  '039_submission_context_version.sql',
  '040_projection_effects_and_active_generation.sql',
  '041_generation_keyed_moments.sql',
  '042_submission_responder_index.sql',
  '043_runs_status_index.sql',
  '044_projection_rebuild_lease.sql',
  '045_conference_operations.sql',
  '046_repair_conference_operations_fks.sql',
  '047_add_document_templates.sql',
  '048_add_run_timelines.sql',
  '049_add_document_deadlines_and_substantive_votes.sql',
  '050_add_preparation_observatory.sql',
  '051_add_provider_credentials.sql',
  '052_add_web_search_credentials.sql',
  '053_add_settings_store.sql',
  '054_add_provider_incident_details.sql',
  '055_add_identity_sequences.sql',
  '056_add_agent_session_lineage.sql',
  '057_add_committee_session_lineage.sql',
  '058_add_delegate_execution_control.sql',
  '059_unify_settings_storage.sql',
  '060_add_session_history_repairs.sql',
  '061_timeline_snapshots_and_branch_heads.sql',
  '062_delegate_branch_stats.sql',
  '063_seed_identity_sequences.sql',
  '064_branch_owned_memory_heads.sql',
  '065_branch_owned_document_heads.sql',
  '066_active_lineage_stream_projection.sql',
  '067_document_revision_sequences.sql',
  '068_document_branch_head_backfill_repair.sql',
  '069_identity_namespace_completion.sql',
  '070_command_state_branch_identity.sql',
  '071_preparation_round_sequence.sql',
  '072_command_reservations.sql',
  '073_preparation_delegate_activity.sql',
  '074_preparation_unverified_round.sql',
  '075_increase_settings_store_length.sql',
  '076_roll_call.sql',
  '077_gsl.sql',
  '078_adaptive_hybrid_source_search.sql',
  '079_source_embedding_index_state.sql',
  '080_abandon_orphaned_scheduled_activities.sql',
  '081_unify_execution_control.sql',
  '082_attempt_discard_reason.sql',
];

const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex');
const canonicalJsonV2 = (payload: { topic: string }): string => JSON.stringify(payload);
const TS = '2026-01-01T00:00:00.000Z';
const CONTENT = JSON.stringify({ id: 'smoke-paros', title: 'Legacy corpus', sources: [] });
const SNAP_HASH = sha256Canonical(JSON.parse(CONTENT) as unknown);

function migrationSql(version: number): string {
  return readFileSync(new URL(`../../migrations/${MIGRATIONS[version - 1]}`, import.meta.url), 'utf8');
}

/** Apply migrations 1..upTo to a fresh file and record them (v11-era boot). */
function applyUpTo(path: string, upTo: number): Database.Database {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (let v = 1; v <= upTo; v += 1) db.exec(migrationSql(v));
  for (let v = 1; v <= upTo; v += 1) db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)').run(v, TS);
  return db;
}

/** Representative v11-era dataset covering every table the 012-017 rebuilds read. */
function seedV11(db: Database.Database): void {
  const now = TS;
  db.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run('snap_v11', 'smoke-paros', CONTENT, SNAP_HASH, now);
  db.prepare('INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('run_v11', 'snap_v11', 'mock', 'seed11', 'paused', 'conference', 2, '{"rosterSize":1}', '{}', null, now, now);
  db.prepare('INSERT INTO run_delegates(id,run_id,country,roster_position,speaking_count) VALUES(?,?,?,?,?)').run('del_v11', 'run_v11', 'USA', 1, 0);
  db.prepare('INSERT INTO resolution_steps(id,run_id,step_seq,type,status,summary,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?)').run('stp_v11', 'run_v11', 1, 'prepare_motion', 'committed', 'Legacy step', now, now);
  db.prepare('INSERT INTO trace_events(id,run_id,step_id,event_seq,public_seq,visibility,type,actor_id,content,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('evt_v11', 'run_v11', 'stp_v11', 1, 1, 'public', 'proceeding', null, 'Legacy transcript', '{}', now);
  db.prepare('INSERT INTO procedural_snapshots(run_id,step_seq,state_json,hash,created_at) VALUES(?,?,?,?,?)').run('run_v11', 0, '{}', sha256Canonical({}), now);
  db.prepare('INSERT INTO agent_sessions(id,run_id,delegate_id,phase,generation,status,prompt_version,event_cursor,history_json) VALUES(?,?,?,?,?,?,?,?,?)').run('sess_v11', 'run_v11', 'del_v11', 'preparation', 1, 'active', 'v1', 0, '[]');
  db.prepare('INSERT INTO research_revisions(run_id,delegate_id,revision,content,code_points,hash,parent_revision,committed_step_seq) VALUES(?,?,?,?,?,?,?,?)').run('run_v11', 'del_v11', 0, 'Legacy research', 14, sha256Hex('Legacy research'), null, 1);
  db.prepare('INSERT INTO notebook_revisions(run_id,delegate_id,revision,content,code_points,hash,parent_revision,committed_step_seq) VALUES(?,?,?,?,?,?,?,?)').run('run_v11', 'del_v11', 0, 'Legacy notes', 11, sha256Hex('Legacy notes'), null, 1);
  db.prepare('INSERT INTO invocations(id,run_id,delegate_id,reason,status,payload_json,created_at,step_seq) VALUES(?,?,?,?,?,?,?,?)').run('inv_v11', 'run_v11', 'del_v11', 'preparation_research', 'validated', '{"x":1}', now, 1);
  db.prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('pmsg_v11', 'run_v11', 'sess_v11', 'inv_v11', 1, 'user', 'hello', null, null, null, now);
  db.prepare('INSERT INTO context_telemetry(id,run_id,delegate_id,session_id,invocation_id,estimated_tokens,level,estimated,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run('ctx_v11', 'run_v11', 'del_v11', 'sess_v11', 'inv_v11', 100, 'standard', 1, now);
  db.prepare('INSERT INTO tool_calls(id,run_id,invocation_id,provider_call_id,name,arguments_json,result_json,status,idempotency_hash,created_at,step_attempt_id,activity_id,record_state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run('tool_v11', 'run_v11', 'inv_v11', 'call_1', 'search_sources', '{}', '{}', 'completed', 'hash1', now, 'sat_v11', 'act_v11', 'committed');
  db.prepare('INSERT INTO step_attempts(id,run_id,retry_of_attempt_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,first_stream_seq,last_stream_seq,started_at,finished_at,failure_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('sat_v11', 'run_v11', null, 1, 'preparation', 'research', 'committed', 'engine', 1, 1, 1, now, now, null);
  db.prepare('INSERT INTO activities(id,run_id,step_attempt_id,committed_step_id,parent_activity_id,retry_of_activity_id,opportunity_id,actor_id,activity_type,trigger_type,trigger_ref,status,outcome_type,outcome_ref,summary,started_stream_seq,ended_stream_seq,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('act_v11', 'run_v11', 'sat_v11', 'stp_v11', null, null, 'opp_1', 'del_v11', 'research', 'opportunity', 'ref', 'completed', 'memory_write', 'ref2', 'Legacy activity', 1, 1, now, now);
  db.prepare('INSERT INTO activity_trace_nodes(id,run_id,activity_id,parent_node_id,ordinal,revision,node_type,status,label,summary,input_ref_json,output_ref_json,metadata_json,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('trn_v11', 'run_v11', 'act_v11', null, 1, 1, 'invocation', 'completed', 'Invocation', 'Legacy node', '{}', '{}', '{}', now, now);
  db.prepare('INSERT INTO run_control(run_id,desired_state,execution_mode,remaining_step_budget,pause_after_step,stop_requested,control_revision,worker_owner,worker_epoch,lease_expires_at,heartbeat_at,active_attempt_id,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run('run_v11', 'paused', 'boundary', null, 0, 0, 3, null, 0, null, null, null, now);
  db.prepare('INSERT INTO run_stream_sequences(run_id,next_stream_seq) VALUES(?,?)').run('run_v11', 10);
  db.prepare('INSERT INTO runtime_events(id,run_id,stream_seq,event_type,authority,visibility,channel,step_attempt_id,committed_step_id,activity_id,invocation_id,trace_node_id,actor_id,domain_event_id,status,summary,payload_json,occurred_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('rte_v11', 'run_v11', 1, 'activity.completed', 'observational', 'public', 'proceeding', 'sat_v11', 'stp_v11', 'act_v11', 'inv_v11', null, 'del_v11', null, 'completed', 'Legacy event', '{}', now);
  db.prepare('INSERT INTO stream_moments(id,run_id,first_stream_seq,last_stream_seq,revision,projection_version,kind,hierarchy_level,visibility,activity_id,step_attempt_id,committed_step_id,actor_id,status,title,summary,metadata_json,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('smo_v11', 'run_v11', 1, 1, 1, 1, 'activity', 'primary', 'public', 'act_v11', 'sat_v11', 'stp_v11', 'del_v11', 'completed', 'Legacy moment', 'sum', '{}', now, now);
  db.prepare('INSERT INTO stream_projection_state(run_id,projector_name,projection_version,last_stream_seq,updated_at) VALUES(?,?,?,?,?)').run('run_v11', 'committee-stream-v1', 1, 1, now);
  db.prepare('INSERT INTO create_run_requests(id,request_hash,result_json,created_at) VALUES(?,?,?,?)').run('req_v11', 'hash11', '{"id":"run_v11"}', now);
  db.prepare('INSERT INTO command_leases(run_id,owner,expires_at) VALUES(?,?,?)').run('run_v11', 'engine', '2999-01-01T00:00:00.000Z');
  db.prepare('INSERT INTO application_commands(id,run_id,type,request_hash,status,result_json,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?)').run('cmd_v11', 'run_v11', 'control.play_next', 'h11', 'completed', '{}', now, now);
  db.prepare('INSERT INTO exports(id,run_id,path,content_hash,created_at) VALUES(?,?,?,?,?)').run('exp_v11', 'run_v11', 'x/y.jsonl', 'a'.repeat(64), now);
  db.prepare('INSERT INTO random_draws(id,run_id,step_seq,purpose,algorithm,seed,candidates_json,result_json) VALUES(?,?,?,?,?,?,?,?)').run('draw_v11', 'run_v11', 1, 'speaker_selection', 'xoshiro128starstar', 'seed11', '["A","B"]', '"A"');
  db.prepare('INSERT INTO source_documents(id,scenario_snapshot_id,title,text,hash) VALUES(?,?,?,?,?)').run('src_v11', 'snap_v11', 'Legacy source', 'Legacy text', sha256Hex('Legacy text'));
  db.prepare('INSERT INTO source_chunks(id,source_document_id,chunk_index,text,start_offset,end_offset) VALUES(?,?,?,?,?,?)').run('chunk_v11', 'src_v11', 0, 'Legacy text', 0, 11);
  db.prepare('INSERT INTO source_chunks_fts(chunk_id,text) VALUES(?,?)').run('chunk_v11', 'Legacy text');
}

describe('schema migrations', () => {
  it('fresh database boots through every migration and a full run is clean', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-mig-fresh-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const versions = store.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>;
    expect(versions.map((row) => row.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
    const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'mig-fresh' });
    let done = (await app.advanceOneStep(run.id), app.getRun(run.id));
    while (done.status !== 'completed') done = (await app.advanceOneStep(run.id), app.getRun(run.id));
    const integrity = app.integrity(run.id);
    expect(integrity.checks).toMatchObject({
      foreignKeys: true,
      quickCheck: true,
      activeAttemptMatchesControl: true,
      liveWorkerLeaseIsConsistent: true,
      completedRunHasNoRunningControl: true,
      commitLeaseWasValid: true,
      attemptStateBeforeHashMatches: true,
      committedActivitiesHaveTerminalTraceNodes: true,
      globalIdsAreCollisionSafe: true,
      retryRowsArePreserved: true,
      streamCursorIsMonotonic: true,
      projectionVersionMatches: true,
      projectionRowsNeverRegress: true,
      entityQueriesAreRunScoped: true,
      publicProjectionContainsNoPrivateData: true,
      scenarioSnapshotHashValid: true,
      randomDrawsReproduce: true,
    });
    expect(integrity.ok).toBe(true);
    store.close();
  });

  it('schema-11 database upgrades to 29, preserves every legacy row, and stays functional', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-mig-up-'));
    const dbPath = join(root, 'db.sqlite');
    const legacy = applyUpTo(dbPath, 11);
    seedV11(legacy);
    legacy.close();

    const store = new HarnessDatabase(dbPath);
    const versions = store.db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>;
    expect(versions.map((row) => row.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));

    // Legacy rows survive the rebuilds unchanged.
    const attempt = store.db.prepare('SELECT id,status,worker_owner,worker_epoch,state_before_hash,retry_ordinal FROM step_attempts WHERE id=?').get('sat_v11') as Record<string, unknown>;
    expect(attempt).toMatchObject({ id: 'sat_v11', status: 'committed', worker_owner: 'engine', worker_epoch: 1, state_before_hash: null, retry_ordinal: 1 });
    const activity = store.db.prepare('SELECT id,status,activity_type FROM activities WHERE id=?').get('act_v11') as Record<string, unknown>;
    expect(activity).toMatchObject({ id: 'act_v11', status: 'completed', activity_type: 'research' });
    const node = store.db.prepare('SELECT id,status FROM activity_trace_nodes WHERE id=?').get('trn_v11') as Record<string, unknown>;
    expect(node).toMatchObject({ id: 'trn_v11', status: 'completed' });
    const tool = store.db.prepare('SELECT id,provider_call_id,record_state FROM tool_calls WHERE id=?').get('tool_v11') as Record<string, unknown>;
    expect(tool).toMatchObject({ id: 'tool_v11', provider_call_id: 'call_1', record_state: 'committed' });
    // The legacy staged column was dropped by the 014 rebuild.
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('tool_calls') WHERE name='staged'").get()).toMatchObject({ n: 0 });
    const telemetry = store.db.prepare('SELECT id,estimated_tokens FROM context_telemetry WHERE id=?').get('ctx_v11') as Record<string, unknown>;
    expect(telemetry).toMatchObject({ id: 'ctx_v11', estimated_tokens: 100 });
    const control = store.db.prepare('SELECT run_id,desired_state,execution_mode FROM run_control WHERE run_id=?').get('run_v11') as Record<string, unknown>;
    expect(control).toMatchObject({ run_id: 'run_v11', desired_state: 'paused', execution_mode: 'boundary' });
    const proj = store.db.prepare('SELECT run_id,projection_version,projection_generation,rebuild_in_progress FROM stream_projection_state WHERE run_id=?').get('run_v11') as Record<string, unknown>;
    expect(proj).toMatchObject({ run_id: 'run_v11', projection_version: 1, projection_generation: 0, rebuild_in_progress: 0 });
    // The legacy create_run_requests row was migrated verbatim by 072 into
    // the canonical command reservation record (§11, command_type 'create_run').
    const request = store.db.prepare('SELECT command_id,result_json,command_type FROM command_reservations WHERE command_id=?').get('req_v11') as Record<string, unknown>;
    expect(request).toMatchObject({ command_id: 'req_v11', result_json: '{"id":"run_v11"}', command_type: 'create_run' });
    const runRow = store.db.prepare('SELECT id,failure_json FROM runs WHERE id=?').get('run_v11') as Record<string, unknown>;
    expect(runRow).toMatchObject({ id: 'run_v11', failure_json: null });
    // The old trace event and its FTS rows are intact.
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM trace_events WHERE run_id=?').get('run_v11')).toMatchObject({ n: 1 });
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM source_chunks_fts WHERE chunk_id='chunk_v11'").get()).toMatchObject({ n: 1 });

    // The upgraded store is fully functional: a fresh run completes cleanly.
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
    const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'mig-up' });
    let done = (await app.advanceOneStep(run.id), app.getRun(run.id));
    while (done.status !== 'completed') done = (await app.advanceOneStep(run.id), app.getRun(run.id));
    const integrity = app.integrity(run.id);
    expect(integrity.ok).toBe(true);
    store.close();
  });

  it('pre-timeline database (v60) upgrades to 61 with immutable branch snapshots and heads', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-mig-061-'));
    const dbPath = join(root, 'db.sqlite');
    const legacy = applyUpTo(dbPath, 60);
    const now = TS;
    legacy.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run('snap_061', 'smoke-paros', CONTENT, SNAP_HASH, now);
    legacy.prepare('INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('run_061', 'snap_061', 'mock', 's061', 'paused', 'conference', 3, '{"rosterSize":1}', '{}', null, now, now);
    // A real v60-era database already ran 048, so the root branch exists.
    legacy.prepare("INSERT INTO run_timeline_branches(id,run_id,parent_branch_id,fork_checkpoint_id,ordinal,branch_seed,status,created_at) VALUES(?,?,NULL,NULL,1,?,'active',?)").run('run_061_branch_001', 'run_061', 's061', now);
    legacy.prepare("UPDATE runs SET active_branch_id='run_061_branch_001' WHERE id='run_061'").run();
    legacy.prepare('INSERT INTO run_delegates(id,run_id,country,roster_position,speaking_count) VALUES(?,?,?,?,?)').run('del_061', 'run_061', 'USA', 1, 0);
    // Two provable steps plus one whose legacy snapshot was overwritten by
    // the old rollback model (hash differs from the step's committed state).
    const steps: Array<[string, number, string, string]> = [
      ['run_061_step_000001', 1, sha256Canonical({}), sha256Canonical({ phase: 'a' })],
      ['run_061_step_000002', 2, sha256Canonical({ phase: 'a' }), sha256Canonical({ phase: 'b' })],
      ['run_061_step_000003', 3, sha256Canonical({ phase: 'b' }), sha256Canonical({ phase: 'c' })],
    ];
    for (const [id, seq, before, after] of steps) {
      legacy.prepare('INSERT INTO resolution_steps(id,run_id,step_seq,type,status,summary,created_at,completed_at,state_before_hash,state_after_hash) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, 'run_061', seq, 'prepare_motion', 'committed', 's' + seq, now, now, before, after);
    }
    legacy.prepare('INSERT INTO procedural_snapshots(run_id,step_seq,state_json,hash,created_at) VALUES(?,?,?,?,?)').run('run_061', 0, '{}', sha256Canonical({}), now);
    legacy.prepare('INSERT INTO procedural_snapshots(run_id,step_seq,state_json,hash,created_at) VALUES(?,?,?,?,?)').run('run_061', 1, '{"phase":"a"}', sha256Canonical({ phase: 'a' }), now);
    legacy.prepare('INSERT INTO procedural_snapshots(run_id,step_seq,state_json,hash,created_at) VALUES(?,?,?,?,?)').run('run_061', 2, '{"phase":"b"}', sha256Canonical({ phase: 'b' }), now);
    legacy.prepare('INSERT INTO procedural_snapshots(run_id,step_seq,state_json,hash,created_at) VALUES(?,?,?,?,?)').run('run_061', 3, '{"phase":"clobbered"}', sha256Canonical({ phase: 'clobbered' }), now);
    legacy.close();

    const store = new HarnessDatabase(dbPath);
    // 048 backfilled the synthetic root branch; 061 assigned branch
    // ownership to the steps and backfilled one snapshot per step plus root.
    const branch = store.db.prepare("SELECT id FROM run_timeline_branches WHERE run_id='run_061' AND status='active'").get() as { id: string };
    const snapshots = store.db.prepare('SELECT branch_step_seq AS seq,committed_step_id AS step FROM timeline_snapshots WHERE run_id=? ORDER BY branch_step_seq').all('run_061') as Array<{ seq: number; step: string | null }>;
    expect(snapshots).toEqual([
      { seq: 0, step: null },
      { seq: 1, step: 'run_061_step_000001' },
      { seq: 2, step: 'run_061_step_000002' },
      { seq: 3, step: 'run_061_step_000003' },
    ]);
    // Head points at the newest snapshot on the active branch.
    const head = store.db.prepare('SELECT head_snapshot_id AS sid,head_step_id AS step FROM timeline_branch_heads WHERE run_id=? AND branch_id=?').get('run_061', branch.id) as { sid: string; step: string | null };
    expect(head).toMatchObject({ sid: 'run_061_step_000003_snap', step: 'run_061_step_000003' });
    // Provable before/after links are set; the clobbered step-3 after-link
    // stays NULL (never falsely linked).
    const step1 = store.db.prepare('SELECT state_before_snapshot_id AS before,state_after_snapshot_id AS after FROM resolution_steps WHERE id=?').get('run_061_step_000001') as { before: string | null; after: string | null };
    expect(step1).toMatchObject({ before: 'run_061_snap_root', after: 'run_061_step_000001_snap' });
    const step3 = store.db.prepare('SELECT state_before_snapshot_id AS before,state_after_snapshot_id AS after FROM resolution_steps WHERE id=?').get('run_061_step_000003') as { before: string | null; after: string | null };
    expect(step3).toMatchObject({ before: 'run_061_step_000002_snap', after: null });
    // Legacy rows survive untouched; the migration is re-open safe.
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM procedural_snapshots WHERE run_id=?').get('run_061')).toMatchObject({ n: 4 });
    store.close();
    const reopened = new HarnessDatabase(dbPath);
    expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM timeline_snapshots WHERE run_id=?').get('run_061')).toMatchObject({ n: 4 });
    // A fresh run on the upgraded store completes with a clean integrity
    // report, including the §timeline-061 checks.
    const app = new HarnessApplication(reopened, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
    const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'mig-061' });
    let done = (await app.advanceOneStep(run.id), app.getRun(run.id));
    while (done.status !== 'completed') done = (await app.advanceOneStep(run.id), app.getRun(run.id));
    const integrity = app.integrity(run.id);
    expect(integrity.checks).toMatchObject({
      committedStepSnapshotsImmutable: true,
      branchHeadPointsToOwnLineage: true,
      runsStateMatchesActiveBranchHead: true,
      stateBeforeMatchesParentSnapshot: true,
      stateAfterHashMatchesSnapshot: true,
      inactiveBranchSnapshotSequencesContiguous: true,
    });
    expect(integrity.ok).toBe(true);
    reopened.close();
  });

  it('v63 database with fork history upgrades to 064: memory heads follow branch lineage, active head below run-global MAX', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-mig-064-'));
    const dbPath = join(root, 'db.sqlite');
    const legacy = applyUpTo(dbPath, 63);
    const now = TS;
    legacy.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run('snap_064', 'smoke-paros', CONTENT, SNAP_HASH, now);
    legacy.prepare('INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('run_064', 'snap_064', 'mock', 's064', 'paused', 'conference', 5, '{"rosterSize":1}', '{}', null, now, now);
    legacy.prepare('INSERT INTO run_delegates(id,run_id,country,roster_position,speaking_count) VALUES(?,?,?,?,?)').run('del_064', 'run_064', 'USA', 1, 0);
    // Root branch R: steps 1..2 (checkpoint C at step 2).
    legacy.prepare("INSERT INTO run_timeline_branches(id,run_id,parent_branch_id,fork_checkpoint_id,ordinal,branch_seed,status,created_at) VALUES(?,?,NULL,NULL,1,?,'inactive',?)").run('run_064_branch_001', 'run_064', 's064', now);
    legacy.prepare('INSERT INTO run_phase_checkpoints(id,run_id,branch_id,checkpoint_kind,step_seq,state_json,state_hash,manifest_json,manifest_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run('cp_064', 'run_064', 'run_064_branch_001', 'preparation', 2, '{}', sha256Canonical({}), '{}', sha256Canonical({}), now);
    // Abandoned-future branch A forked at C: steps 3..4.
    legacy.prepare("INSERT INTO run_timeline_branches(id,run_id,parent_branch_id,fork_checkpoint_id,ordinal,branch_seed,status,created_at) VALUES(?,?,?,?,2,?,'inactive',?)").run('run_064_branch_002', 'run_064', 'run_064_branch_001', 'cp_064', 's064a', now);
    // Active branch B forked at C: step 5.
    legacy.prepare("INSERT INTO run_timeline_branches(id,run_id,parent_branch_id,fork_checkpoint_id,ordinal,branch_seed,status,created_at) VALUES(?,?,?,?,3,?,'active',?)").run('run_064_branch_003', 'run_064', 'run_064_branch_001', 'cp_064', 's064b', now);
    legacy.prepare("UPDATE runs SET active_branch_id='run_064_branch_003' WHERE id='run_064'").run();
    const steps: Array<[string, number, string]> = [
      ['run_064_step_000001', 1, 'run_064_branch_001'],
      ['run_064_step_000002', 2, 'run_064_branch_001'],
      ['run_064_step_000003', 3, 'run_064_branch_002'],
      ['run_064_step_000004', 4, 'run_064_branch_002'],
      ['run_064_step_000005', 5, 'run_064_branch_003'],
    ];
    for (const [id, seq, branch] of steps) {
      legacy.prepare('INSERT INTO resolution_steps(id,run_id,step_seq,type,status,summary,created_at,completed_at,state_before_hash,state_after_hash,branch_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id, 'run_064', seq, 'prepare_motion', 'committed', 's' + seq, now, now, sha256Canonical({}), sha256Canonical({}), branch);
    }
    // Memory revisions: 1..2 before C on R, 3..4 abandoned-future on A, 5 on B.
    const revisions: Array<[number, number | null, string]> = [
      [1, 1, 'PRE_C_1'],
      [2, 2, 'PRE_C_2'],
      [3, 3, 'FUTURE_A_3'],
      [4, 4, 'FUTURE_A_4'],
      [5, 5, 'ACTIVE_B_5'],
    ];
    for (const [rev, step, content] of revisions) {
      legacy.prepare('INSERT INTO notebook_revisions(run_id,delegate_id,revision,content,code_points,hash,parent_revision,committed_step_seq) VALUES(?,?,?,?,?,?,?,?)').run('run_064', 'del_064', rev, content, content.length, sha256Hex(content), rev - 1, step);
    }
    legacy.close();

    const store = new HarnessDatabase(dbPath);
    // Root head: newest pre-fork revision (2), NOT run-global MAX (5).
    const rootHead = store.db.prepare('SELECT revision FROM memory_branch_heads WHERE run_id=? AND branch_id=? AND delegate_id=? AND kind=?').get('run_064', 'run_064_branch_001', 'del_064', 'notebook') as { revision: number };
    expect(rootHead.revision).toBe(2);
    // Abandoned branch A keeps its own future head (4).
    const futureHead = store.db.prepare('SELECT revision FROM memory_branch_heads WHERE run_id=? AND branch_id=? AND delegate_id=? AND kind=?').get('run_064', 'run_064_branch_002', 'del_064', 'notebook') as { revision: number };
    expect(futureHead.revision).toBe(4);
    // Active branch B owns step 5: its head is its own newest revision (5),
    // while the ROOT head stays at the pre-fork 2 — the run-global MAX (5)
    // must never leak into the root/ancestor heads.
    const activeHead = store.db.prepare('SELECT revision FROM memory_branch_heads WHERE run_id=? AND branch_id=? AND delegate_id=? AND kind=?').get('run_064', 'run_064_branch_003', 'del_064', 'notebook') as { revision: number };
    expect(activeHead.revision).toBe(5);
    // Sequence never trails persisted ordinals: next revision > 5.
    const next = (store.db.prepare('SELECT next_revision FROM memory_revision_sequences WHERE run_id=? AND delegate_id=? AND kind=?').get('run_064', 'del_064', 'notebook') as { next_revision: number }).next_revision;
    expect(next).toBeGreaterThan(5);
    // Re-open is idempotent: no new head rows, sequence unchanged.
    store.close();
    const reopened = new HarnessDatabase(dbPath);
    expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM memory_branch_heads WHERE run_id=?').get('run_064')).toMatchObject({ n: 3 });
    const nextAfter = (reopened.db.prepare('SELECT next_revision FROM memory_revision_sequences WHERE run_id=? AND delegate_id=? AND kind=?').get('run_064', 'del_064', 'notebook') as { next_revision: number }).next_revision;
    expect(nextAfter).toBe(next);
    reopened.close();
  });

  it('v64 database with document fork history upgrades to 068: active branch keeps the mirror state, root and abandoned forks keep only provable state', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-mig-068-'));
    const dbPath = join(root, 'db.sqlite');
    const legacy = applyUpTo(dbPath, 64);
    const now = TS;
    legacy.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run('snap_068', 'smoke-paros', CONTENT, SNAP_HASH, now);
    legacy.prepare('INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('run_068', 'snap_068', 'mock', 's068', 'paused', 'conference', 5, '{"rosterSize":1}', '{}', null, now, now);
    for (const [id, pos] of [['del_068_a', 1], ['del_068_b', 2], ['del_068_c', 3]] as Array<[string, number]>) {
      legacy.prepare('INSERT INTO run_delegates(id,run_id,country,roster_position,speaking_count) VALUES(?,?,?,?,?)').run(id, 'run_068', id, pos, 0);
    }
    // Root R (steps 1..2, checkpoint C at step 2), abandoned fork A (3..4,
    // checkpoint at 4), active fork B (step 5).
    legacy.prepare("INSERT INTO run_timeline_branches(id,run_id,parent_branch_id,fork_checkpoint_id,ordinal,branch_seed,status,created_at) VALUES(?,?,NULL,NULL,1,?,'inactive',?)").run('run_068_branch_001', 'run_068', 's068', now);
    legacy.prepare("INSERT INTO run_timeline_branches(id,run_id,parent_branch_id,fork_checkpoint_id,ordinal,branch_seed,status,created_at) VALUES(?,?,?,?,2,?,'inactive',?)").run('run_068_branch_002', 'run_068', 'run_068_branch_001', 'cp_068_r', 's068a', now);
    legacy.prepare("INSERT INTO run_timeline_branches(id,run_id,parent_branch_id,fork_checkpoint_id,ordinal,branch_seed,status,created_at) VALUES(?,?,?,?,3,?,'active',?)").run('run_068_branch_003', 'run_068', 'run_068_branch_001', 'cp_068_r', 's068b', now);
    legacy.prepare("UPDATE runs SET active_branch_id='run_068_branch_003' WHERE id='run_068'").run();
    for (const [id, seq, branch] of [
      ['run_068_step_000001', 1, 'run_068_branch_001'],
      ['run_068_step_000002', 2, 'run_068_branch_001'],
      ['run_068_step_000003', 3, 'run_068_branch_002'],
      ['run_068_step_000004', 4, 'run_068_branch_002'],
      ['run_068_step_000005', 5, 'run_068_branch_003'],
    ] as Array<[string, number, string]>) {
      legacy.prepare('INSERT INTO resolution_steps(id,run_id,step_seq,type,status,summary,created_at,completed_at,state_before_hash,state_after_hash,branch_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id, 'run_068', seq, 'prepare_motion', 'committed', 's' + seq, now, now, sha256Canonical({}), sha256Canonical({}), branch);
    }
    const docArtifact = (status: string, editMode: string, revision: number, approvedStepId: string | null, symbol: string | null) => ({
      id: 'doc_068', title: 'Doc', topic: 'T', status, editMode, currentRevision: revision,
      submittedRevision: revision, submittedContentHash: `h${revision}`, submittedStepId: `run_068_step_${String(revision).padStart(6, '0')}`,
      reviewedStepId: null, approvedStepId, rejectionCode: null, rejectionSummary: null, assignedSymbol: symbol,
    });
    const manifest = (doc: unknown, roles: unknown[]) => JSON.stringify({ artifactHeads: { documents: [doc], roles } });
    // Root checkpoint C: provable pre-fork state (rev 2, draft, A sponsor).
    legacy.prepare('INSERT INTO run_phase_checkpoints(id,run_id,branch_id,checkpoint_kind,step_seq,state_json,state_hash,manifest_json,manifest_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run('cp_068_r', 'run_068', 'run_068_branch_001', 'preparation', 2, '{}', sha256Canonical({}),
        manifest(docArtifact('draft', 'editable', 2, null, null), [{ documentId: 'doc_068', delegateId: 'del_068_a', role: 'sponsor' }]), sha256Canonical({}), now);
    // Abandoned fork A: provable future (rev 4, approved, B sponsor + A signatory).
    legacy.prepare('INSERT INTO run_phase_checkpoints(id,run_id,branch_id,checkpoint_kind,step_seq,state_json,state_hash,manifest_json,manifest_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run('cp_068_a', 'run_068', 'run_068_branch_002', 'preparation', 4, '{}', sha256Canonical({}),
        manifest(docArtifact('approved', 'frozen', 4, 'run_068_step_000004', 'A-4'), [
          { documentId: 'doc_068', delegateId: 'del_068_b', role: 'sponsor' },
          { documentId: 'doc_068', delegateId: 'del_068_a', role: 'signatory' },
        ]), sha256Canonical({}), now);
    // Legacy mirror reflects the ACTIVE fork B: submitted, rev 5.
    legacy.prepare('INSERT INTO committee_documents(id,run_id,document_type,status,edit_mode,title,topic,owner_delegate_id,primary_room_id,created_by_delegate_id,created_step_id,current_revision,submitted_revision,submitted_content_hash,submitted_step_id,reviewed_step_id,approved_step_id,rejection_code,rejection_summary,visibility_scope,workflow_kind,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('doc_068', 'run_068', 'draft_resolution', 'submitted', 'frozen', 'Doc', 'T', 'del_068_c', null, 'del_068_c', 'run_068_step_000001', 5, 5, 'h5', 'run_068_step_000005', null, null, null, null, 'committee', 'standard', now, now);
    for (let revision = 1; revision <= 5; revision += 1) {
      legacy.prepare('INSERT INTO committee_document_revisions(id,document_id,revision,parent_revision,content_json,content_hash,settlement_cycle,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(`doc_068_r${String(revision).padStart(8, '0')}`, 'doc_068', revision, revision - 1, '{"clauses":[]}', `h${revision}`, null, `run_068_step_${String(revision).padStart(6, '0')}`, now);
    }
    // Mirror roles = B's distinct set (C sponsor, B signatory).
    legacy.prepare('INSERT INTO committee_document_roles(document_id,delegate_id,role,created_at) VALUES(?,?,?,?)').run('doc_068', 'del_068_c', 'sponsor', now);
    legacy.prepare('INSERT INTO committee_document_roles(document_id,delegate_id,role,created_at) VALUES(?,?,?,?)').run('doc_068', 'del_068_b', 'signatory', now);
    legacy.close();

    const store = new HarnessDatabase(dbPath);
    // Active branch B keeps the LIVE mirror state (065/068 must not regress it).
    const headB = store.db.prepare('SELECT status, edit_mode AS editMode, current_revision AS revision, submitted_revision AS submitted, approved_step_id AS approved FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?').get('run_068', 'run_068_branch_003', 'doc_068') as { status: string; editMode: string; revision: number; submitted: number; approved: string | null };
    expect(headB).toMatchObject({ status: 'submitted', editMode: 'frozen', revision: 5, submitted: 5, approved: null });
    // Root R: provable pre-fork state only — draft/rev 2, NOT B's submission.
    const headR = store.db.prepare('SELECT status, edit_mode AS editMode, current_revision AS revision, approved_step_id AS approved FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?').get('run_068', 'run_068_branch_001', 'doc_068') as { status: string; editMode: string; revision: number; approved: string | null };
    expect(headR).toMatchObject({ status: 'draft', editMode: 'editable', revision: 2, approved: null });
    // Abandoned fork A: provable A state — approved/rev 4.
    const headA = store.db.prepare('SELECT status, current_revision AS revision, assigned_symbol AS symbol FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?').get('run_068', 'run_068_branch_002', 'doc_068') as { status: string; revision: number; symbol: string | null };
    expect(headA).toMatchObject({ status: 'approved', revision: 4, symbol: 'A-4' });
    // Roles: B = mirror set, R = manifest set, A = manifest set.
    const roles = (branchId: string) => (store.db.prepare('SELECT delegate_id AS d, role FROM committee_document_branch_roles WHERE run_id=? AND branch_id=? AND document_id=? ORDER BY role, delegate_id').all('run_068', branchId, 'doc_068') as Array<{ d: string; role: string }>).map((r) => `${r.role}:${r.d}`);
    expect(roles('run_068_branch_003')).toEqual(['signatory:del_068_b', 'sponsor:del_068_c']);
    expect(roles('run_068_branch_001')).toEqual(['sponsor:del_068_a']);
    expect(roles('run_068_branch_002')).toEqual(['signatory:del_068_a', 'sponsor:del_068_b']);
    // Root never absorbed B's revision/status and the mirror was not rewritten.
    expect(store.db.prepare('SELECT status FROM committee_documents WHERE id=?').get('doc_068')).toMatchObject({ status: 'submitted' });
    // Reopen idempotence: no new head/role rows, same state.
    store.close();
    const reopened = new HarnessDatabase(dbPath);
    expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM committee_document_branch_heads WHERE run_id=?').get('run_068')).toMatchObject({ n: 3 });
    expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM committee_document_branch_roles WHERE run_id=?').get('run_068')).toMatchObject({ n: 5 });
    const headB2 = reopened.db.prepare('SELECT status, current_revision AS revision FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?').get('run_068', 'run_068_branch_003', 'doc_068') as { status: string; revision: number };
    expect(headB2).toMatchObject({ status: 'submitted', revision: 5 });
    const fk = reopened.db.prepare('PRAGMA foreign_key_check').all() as unknown[];
    expect(fk).toEqual([]);
    reopened.close();
  });


  it('v77 database upgrades to 079 with ranked FTS and semantic schema', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-mig-078-'));
    const dbPath = join(root, 'db.sqlite');
    const legacy = applyUpTo(dbPath, 77);
    // Seed a source so FTS backfill has a row to migrate.
    legacy.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run('snap_078', 'smoke-paros', CONTENT, SNAP_HASH, TS);
    legacy.prepare('INSERT INTO source_documents(id,scenario_snapshot_id,title,text,hash) VALUES(?,?,?,?,?)').run('src_078', 'snap_078', 'Title 078', 'hello world plastic waste', 'hash078');
    legacy.prepare('INSERT INTO source_chunks(id,source_document_id,chunk_index,text,start_offset,end_offset) VALUES(?,?,?,?,?,?)').run('chunk_078', 'src_078', 0, 'hello world', 0, 11);
    legacy.prepare('INSERT INTO source_chunks_fts(chunk_id,text) VALUES(?,?)').run('chunk_078', 'hello world');
    legacy.close();

    const store = new HarnessDatabase(dbPath);
    expect(store.schemaVersion()).toBe(82);
    const tableNames = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
    expect(tableNames).toEqual(expect.arrayContaining([
      'embedding_vectors',
      'source_embedding_segments',
      'scenario_source_index_state',
      'source_embedding_index_state',
    ]));
    const ftsColumns = (store.db.prepare("SELECT name FROM pragma_table_info('source_chunks_fts')").all() as Array<{ name: string }>).map((r) => r.name);
    expect(ftsColumns).toEqual(['chunk_id', 'title', 'text']);
    // FTS backfill preserved title/text.
    const ftsRow = store.db.prepare('SELECT chunk_id,title,text FROM source_chunks_fts WHERE chunk_id=?').get('chunk_078') as { chunk_id: string; title: string; text: string };
    expect(ftsRow).toMatchObject({ chunk_id: 'chunk_078', title: 'Title 078', text: 'hello world' });
    store.close();
  });

  it('v78 source-index states backfill their expected segment counts', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-mig-079-'));
    const dbPath = join(root, 'db.sqlite');
    const legacy = applyUpTo(dbPath, 78);
    expect(legacy.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='source_embedding_index_state'").get()).toBeUndefined();
    const vector = new Float32Array(384);
    vector[0] = 1;
    const blob = Buffer.from(vector.buffer);
    legacy.prepare('INSERT INTO embedding_vectors(model_fingerprint,input_hash,dimensions,vector,created_at) VALUES(?,?,?,?,?)')
      .run('model-a', 'complete-input', 384, blob, TS);
    legacy.prepare('INSERT INTO embedding_vectors(model_fingerprint,input_hash,dimensions,vector,created_at) VALUES(?,?,?,?,?)')
      .run('model-a', 'partial-input', 384, blob, TS);
    legacy.prepare('INSERT INTO source_embedding_segments(model_fingerprint,source_hash,source_chunk_index,segment_index,start_offset,end_offset,input_hash,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run('model-a', 'complete-hash', 0, 0, 0, 5, 'complete-input', TS);
    legacy.prepare('INSERT INTO source_embedding_segments(model_fingerprint,source_hash,source_chunk_index,segment_index,start_offset,end_offset,input_hash,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run('model-a', 'partial-hash', 0, 0, 0, 5, 'partial-input', TS);
    const state = legacy.prepare('INSERT INTO scenario_source_index_state(scenario_id,resource_id,model_fingerprint,source_hash,segment_count,indexed_at) VALUES(?,?,?,?,?,?)');
    state.run('scenario-a', 'complete', 'model-a', 'complete-hash', 1, TS);
    state.run('scenario-a', 'partial', 'model-a', 'partial-hash', 2, TS);
    state.run('scenario-a', 'empty', 'model-a', 'empty-hash', 0, TS);
    legacy.close();

    const store = new HarnessDatabase(dbPath);
    expect(store.schemaVersion()).toBe(82);
    expect(store.semanticIndex.hasCompleteSource('complete-hash', 'model-a')).toBe(true);
    expect(store.semanticIndex.hasCompleteSource('partial-hash', 'model-a')).toBe(false);
    expect(store.semanticIndex.hasCompleteSource('empty-hash', 'model-a')).toBe(true);
    store.close();
  });

  it('v79 orphaned scheduled activities of terminal attempts are abandoned', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-mig-080-'));
    const dbPath = join(root, 'db.sqlite');
    const legacy = applyUpTo(dbPath, 79);
    legacy.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run('snap_080', 'smoke-paros', CONTENT, SNAP_HASH, TS);
    legacy.prepare('INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('run_080', 'snap_080', 'mock', 's', 'paused', 'roll_call', 6, '{}', '{}', null, TS, TS);
    const attempt = legacy.prepare('INSERT INTO step_attempts(id,run_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,first_stream_seq,started_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
    attempt.run('att_dead', 'run_080', 7, 'roll_call', 'procedural', 'abandoned', 'w', 6, 1, TS);
    attempt.run('att_live', 'run_080', 7, 'roll_call', 'procedural', 'running', 'w', 7, 1, TS);
    const activity = legacy.prepare("INSERT INTO activities(id,run_id,step_attempt_id,activity_type,trigger_type,status,started_stream_seq,started_at) VALUES(?,?,?,?,?,?,?,?)");
    activity.run('act_orphan', 'run_080', 'att_dead', 'submit_roll_call', 'delegate', 'scheduled', 1, TS);
    activity.run('act_live', 'run_080', 'att_live', 'submit_roll_call', 'delegate', 'scheduled', 1, TS);
    activity.run('act_done', 'run_080', 'att_dead', 'submit_roll_call', 'delegate', 'completed', 1, TS);
    legacy.close();

    const store = new HarnessDatabase(dbPath);
    expect(store.schemaVersion()).toBe(82);
    const status = (id: string) => (store.db.prepare('SELECT status FROM activities WHERE id=?').get(id) as { status: string }).status;
    expect(status('act_orphan')).toBe('abandoned');
    expect(status('act_live')).toBe('scheduled');
    expect(status('act_done')).toBe('completed');
    store.close();
  });

describe('legacy motion backfill repair (§remediation Part VI)', () => {
  /** runs + legacy motions on a pre-21 schema (migration 21's JS backfill
   * has not run yet). */
  function seedLegacyMotions(db: Database.Database): { runA: string; runB: string; motionA: string; motionB: string } {
    const TS_A = '2024-01-01T00:00:00.000Z';
    const TS_B = '2025-06-01T00:00:00.000Z';
    db.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run('snap_a', 'smoke-paros', CONTENT, SNAP_HASH, TS_A);
    db.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run('snap_b', 'smoke-paros', CONTENT, SNAP_HASH, TS_B);
    db.prepare('INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('run_a', 'snap_a', 'mock', 's', 'paused', 'preparation', 0, '{}', '{}', null, TS_A, TS_A);
    db.prepare('INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('run_b', 'snap_b', 'mock', 's', 'paused', 'preparation', 0, '{}', '{}', null, TS_B, TS_B);
    db.prepare('INSERT INTO run_delegates(id,run_id,country,roster_position,speaking_count) VALUES(?,?,?,?,?)').run('del_a1', 'run_a', 'China', 1, 0);
    db.prepare('INSERT INTO run_delegates(id,run_id,country,roster_position,speaking_count) VALUES(?,?,?,?,?)').run('del_b1', 'run_b', 'France', 1, 0);
    db.prepare('INSERT INTO motions(id,run_id,delegate_id,topic,total_seconds,speaker_seconds,valid,ruling,created_step_seq) VALUES(?,?,?,?,?,?,?,?,?)').run('mot_a1', 'run_a', 'del_a1', 'Topic A', 300, 60, 1, 'accepted', 3);
    db.prepare('INSERT INTO motions(id,run_id,delegate_id,topic,total_seconds,speaker_seconds,valid,ruling,created_step_seq) VALUES(?,?,?,?,?,?,?,?,?)').run('mot_b1', 'run_b', 'del_b1', 'Topic B', 300, 60, 1, 'accepted', 4);
    return { runA: 'run_a', runB: 'run_b', motionA: 'mot_a1', motionB: 'mot_b1' };
  }

  const MOTIONS_V2_COLUMNS = '(id,run_id,step_attempt_id,activity_id,proposer_delegate_id,motion_type,payload_json,payload_hash,validity,ruling_code,ruling_summary,created_step_seq,created_at)';

  it('a fresh upgrade backfills each legacy motion with its OWN run timestamp', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-mig-backfill-fresh-'));
    const dbPath = join(root, 'db.sqlite');
    const legacy = applyUpTo(dbPath, 20);
    const { motionA, motionB } = seedLegacyMotions(legacy);
    legacy.close();
    const store = new HarnessDatabase(dbPath);
    const rows = store.db.prepare(`SELECT id,created_at FROM motions_v2 WHERE id IN (?,?)`).all(motionA, motionB) as Array<{ id: string; created_at: string }>;
    expect(rows.find((row) => row.id === motionA)?.created_at).toBe('2024-01-01T00:00:00.000Z');
    expect(rows.find((row) => row.id === motionB)?.created_at).toBe('2025-06-01T00:00:00.000Z');
    // Canonical payloads + hashes from the fresh backfill.
    const rowA = store.db.prepare('SELECT payload_json,payload_hash,validity FROM motions_v2 WHERE id=?').get(motionA) as { payload_json: string; payload_hash: string; validity: string };
    const payload = JSON.parse(rowA.payload_json);
    expect(payload).toEqual({ motionType: 'moderated_caucus', topic: 'Topic A', totalDurationSeconds: 300, speakerTimeSeconds: 60 });
    expect(rowA.payload_hash).toBe(sha256Canonical(payload));
    expect(rowA.validity).toBe('valid');
    // No duplicate rows; foreign keys are clean; startup is idempotent.
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM motions_v2 WHERE id=?').get(motionA)).toMatchObject({ n: 1 });
    expect(store.db.pragma('foreign_key_check')).toHaveLength(0);
    store.close();
    const reopened = new HarnessDatabase(dbPath);
    const again = reopened.db.prepare('SELECT created_at FROM motions_v2 WHERE id=?').get(motionB) as { created_at: string };
    expect(again.created_at).toBe('2025-06-01T00:00:00.000Z');
    reopened.close();
  });

  it('migration 023 repairs a database that already applied 21 with the wrong timestamps', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-mig-backfill-repair-'));
    const dbPath = join(root, 'db.sqlite');
    const legacy = applyUpTo(dbPath, 21);
    const { motionA, motionB } = seedLegacyMotions(legacy);
    // Simulate the Phase-2 bug: every backfilled row got run A's timestamp.
    legacy.prepare(`INSERT INTO motions_v2 ${MOTIONS_V2_COLUMNS} VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(motionA, 'run_a', null, null, 'del_a1', 'moderated_caucus', canonicalJsonV2({ topic: 'Topic A' }), 'h', 'valid', null, 'accepted', 3, '2024-01-01T00:00:00.000Z');
    legacy.prepare(`INSERT INTO motions_v2 ${MOTIONS_V2_COLUMNS} VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(motionB, 'run_b', null, null, 'del_b1', 'moderated_caucus', canonicalJsonV2({ topic: 'Topic B' }), 'h', 'valid', null, 'accepted', 4, '2024-01-01T00:00:00.000Z');
    // A NATIVE motions_v2 row (no legacy twin) must stay untouched.
    legacy.prepare(`INSERT INTO motions_v2 ${MOTIONS_V2_COLUMNS} VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('mot_native_0000000005_000001', 'run_a', null, null, 'del_a1', 'moderated_caucus', '{}', 'h', 'valid', null, null, 5, '2026-02-02T00:00:00.000Z');
    legacy.close();
    const store = new HarnessDatabase(dbPath);
    const rows = store.db.prepare('SELECT id,created_at FROM motions_v2 WHERE id IN (?,?,?)').all(motionA, motionB, 'mot_native_0000000005_000001') as Array<{ id: string; created_at: string }>;
    expect(rows.find((row) => row.id === motionA)?.created_at).toBe('2024-01-01T00:00:00.000Z');
    expect(rows.find((row) => row.id === motionB)?.created_at).toBe('2025-06-01T00:00:00.000Z');
    expect(rows.find((row) => row.id === 'mot_native_0000000005_000001')?.created_at).toBe('2026-02-02T00:00:00.000Z');
    expect(store.db.pragma('foreign_key_check')).toHaveLength(0);
    expect(store.schemaVersion()).toBe(82);
    store.close();
  });
});
});
