/**
 * Phase D — conference-operations persistence boundary.
 *
 * The service orchestrates; all SQL lives in the persistence repository.
 * Migration 046 repaired the 045 FKs to target `resolution_steps(id)`;
 * these tests prove real DML with committed step ids, clean
 * `foreign_key_check`, message-hash validity, and trusted author
 * provenance (never inferred by the service).
 */
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { ConferenceOperationsService } from '../../packages/application/src/conference-operations-service.js';
import { sha256Canonical } from '../../packages/domain/src/canonical-json.js';

async function setup(seed = 'confer-ops'): Promise<{ store: HarnessDatabase; app: HarnessApplication; ops: ConferenceOperationsService; runId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-confops-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed });
  const ops = new ConferenceOperationsService(store);
  return { store, app, ops, runId: run.id };
}

/** Drive the run until at least one resolution step has committed. */
async function commitOneStep(app: HarnessApplication, runId: string): Promise<void> {
  let guard = 0;
  while ((app.getRun(runId)?.stepSeq ?? 0) < 1 && guard < 40) {
    const done = await app.runToPause(runId);
    if (done.status === 'completed' || done.status === 'failed') break;
    guard += 1;
  }
  expect((app.getRun(runId)?.stepSeq ?? 0)).toBeGreaterThanOrEqual(1);
}

describe('conference operations (Phase D)', () => {
  it('creates a channel with membership; list and detail agree; run scoping holds', async () => {
    const { store, app, ops, runId } = await setup('conf-channels');
    const runB = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'conf-channels-b' });
    const delegates = store.delegates(runId);
    const other = store.delegates(runB.id);
    const created = ops.createChannel(runId, { title: 'Bilateral talks', purpose: 'Resolve the annex dispute', memberDelegateIds: [delegates[0]!.id, delegates[1]!.id, delegates[2]!.id] });
    expect(created.status).toBe('open');
    expect(created.memberDelegateIds).toHaveLength(3);
    // The first member is the host.
    const members = store.db.prepare('SELECT delegate_id,role FROM diplomatic_channel_members WHERE channel_id=? AND left_step_seq IS NULL ORDER BY delegate_id').all(created.id) as Array<{ delegate_id: string; role: string }>;
    const host = members.find((member) => member.role === 'host');
    expect(host?.delegate_id).toBe(delegates[0]!.id);
    // List + detail agree.
    const listed = ops.listChannels(runId).find((channel) => channel.id === created.id);
    expect(listed).toBeDefined();
    expect(ops.channel(created.id)).toEqual(created);
    // Run scoping: the run-B list never shows run-A channels.
    expect(ops.listChannels(runB.id)).toHaveLength(0);
    expect(ops.listChannels(runId, other[0]!.id)).toHaveLength(0);
    store.close();
  });

  it('rejects channels with fewer than two members or non-roster members', async () => {
    const { store, ops, runId } = await setup('conf-invalid');
    const delegates = store.delegates(runId);
    expect(() => ops.createChannel(runId, { title: 'x', purpose: 'y', memberDelegateIds: [delegates[0]!.id] })).toThrow(/at least two roster delegates/);
    expect(() => ops.createChannel(runId, { title: 'x', purpose: 'y', memberDelegateIds: [delegates[0]!.id, 'not-a-delegate'] })).toThrow(/at least two roster delegates/);
    store.close();
  });

  it('sends a message with a REAL text hash and TRUSTED author metadata; deliveries cover every recipient', async () => {
    const { store, app, ops, runId } = await setup('conf-message');
    await commitOneStep(app, runId);
    const committedStepId = ops['repo'].latestCommittedStepId(runId);
    expect(committedStepId).not.toBeNull();
    const delegates = store.delegates(runId);
    const channel = ops.createChannel(runId, { title: 'Crisis channel', purpose: 'Coordination', memberDelegateIds: [delegates[0]!.id, delegates[1]!.id, delegates[2]!.id] });
    const author = { controllerType: 'operator' as const, principalId: 'chair-1', invocationId: null, commandId: 'cmd-42' };
    const text = 'Proposed text for the joint statement.';
    const updated = ops.sendMessage(runId, channel.id, { senderDelegateId: delegates[0]!.id, text }, author);
    const message = updated.messages.find((item) => item.text === text);
    expect(message).toBeDefined();
    // Deterministic hash of the stored text — never a placeholder literal.
    expect(message!.textHash).toBe(sha256Canonical({ text }));
    expect(message!.textHash).not.toBe('operator');
    // Provenance row: controller type, principal, command persisted verbatim.
    const row = store.db.prepare('SELECT text,text_hash,author_controller_type,author_principal_id,author_invocation_id,author_command_id,branch_id,branch_step_seq,committed_step_id FROM delegate_messages WHERE id=?').get(message!.id) as Record<string, unknown>;
    expect(row).toMatchObject({
      text,
      text_hash: sha256Canonical({ text }),
      author_controller_type: 'operator',
      author_principal_id: 'chair-1',
      author_invocation_id: null,
      author_command_id: 'cmd-42',
      committed_step_id: committedStepId,
    });
    const activeRun = store.getRun(runId)!;
    expect(row.branch_id).toBe(activeRun.activeBranchId);
    expect(row.branch_step_seq).toBe(activeRun.stepSeq + 1);
    // One delivery per recipient (all members except the sender), bound to
    // the same committed step.
    const deliveries = store.db.prepare('SELECT recipient_delegate_id,delivered_step_id FROM delegate_message_deliveries WHERE message_id=? ORDER BY recipient_delegate_id').all(message!.id) as Array<{ recipient_delegate_id: string; delivered_step_id: string }>;
    expect(deliveries.map((item) => item.recipient_delegate_id).sort()).toEqual([delegates[1]!.id, delegates[2]!.id].sort());
    expect(deliveries.every((item) => item.delivered_step_id === committedStepId)).toBe(true);
    store.close();
  });

  it('rejects messages before any committed step (FK target must exist)', async () => {
    const { store, ops, runId } = await setup('conf-nostep');
    const delegates = store.delegates(runId);
    // No committed step yet → the message cannot bind to a resolution step.
    expect(ops['repo'].latestCommittedStepId(runId)).toBeNull();
    const channel = ops.createChannel(runId, { title: 'Early channel', purpose: 'Pre-step', memberDelegateIds: [delegates[0]!.id, delegates[1]!.id] });
    expect(() => ops.sendMessage(runId, channel.id, { senderDelegateId: delegates[0]!.id, text: 'too early' }, { controllerType: 'operator', principalId: null, invocationId: null, commandId: null })).toThrow(/committed procedural step/);
    store.close();
  });

  it('closes a channel; double-close and foreign-run close are not_found', async () => {
    const { store, app, ops, runId } = await setup('conf-close');
    const runB = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'conf-close-b' });
    const delegates = store.delegates(runId);
    const channel = ops.createChannel(runId, { title: 'Closing', purpose: 'End of talks', memberDelegateIds: [delegates[0]!.id, delegates[1]!.id] });
    const closed = ops.closeChannel(runId, channel.id);
    expect(closed.status).toBe('closed');
    expect(closed.closedAt).not.toBeNull();
    expect(() => ops.closeChannel(runId, channel.id)).toThrow(/not found/);
    expect(() => ops.closeChannel(runB.id, channel.id)).toThrow(/not found/);
    store.close();
  });

  it('runs the crisis lifecycle: issue, respond, resolve; resolved crises reject further responses', async () => {
    const { store, app, ops, runId } = await setup('conf-crisis');
    await commitOneStep(app, runId);
    const committedStepId = ops['repo'].latestCommittedStepId(runId)!;
    const delegates = store.delegates(runId);
    const crisisId = 'crisis_1';
    ops.insertCrisis(runId, crisisId, {
      title: 'Border escalation', summary: 'Troops massing at the border.', severity: 'critical',
      affectedDelegateIds: [delegates[0]!.id, delegates[1]!.id], responseDeadlineTurns: 3, source: 'intel',
    }, committedStepId);
    const listed = ops.listCrises(runId);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: crisisId, status: 'active', issuedStepId: committedStepId, responses: [] });
    // Respond.
    const afterResponse = ops.addCrisisResponse(runId, crisisId, {
      delegateId: delegates[0]!.id, responseType: 'public_directive', visibility: 'public',
      text: 'We demand de-escalation.', targetDelegateIds: [delegates[1]!.id],
    }, { invocationId: 'inv-9', activityId: 'act-9' });
    expect(afterResponse.responses).toHaveLength(1);
    expect(afterResponse.responses[0]).toMatchObject({ delegateId: delegates[0]!.id, responseType: 'public_directive', visibility: 'public', committedStepId: null });
    const responseRow = store.db.prepare('SELECT author_invocation_id,author_activity_id FROM crisis_responses WHERE crisis_id=?').get(crisisId) as Record<string, unknown>;
    expect(responseRow).toMatchObject({ author_invocation_id: 'inv-9', author_activity_id: 'act-9' });
    // A non-roster responder is rejected.
    expect(() => ops.addCrisisResponse(runId, crisisId, { delegateId: 'ghost', responseType: 'communique', visibility: 'chair_private', text: 'x', targetDelegateIds: [] }, { invocationId: null, activityId: null })).toThrow(/not on the roster/);
    // Resolve; further responses are rejected.
    const resolved = ops.resolveCrisis(runId, crisisId);
    expect(resolved.status).toBe('resolved');
    expect(resolved.resolvedAt).not.toBeNull();
    expect(() => ops.addCrisisResponse(runId, crisisId, { delegateId: delegates[1]!.id, responseType: 'communique', visibility: 'chair_private', text: 'too late', targetDelegateIds: [] }, { invocationId: null, activityId: null })).toThrow(/already resolved/);
    expect(() => ops.resolveCrisis(runId, crisisId)).toThrow(/not found/);
    // Run scoping: a foreign run cannot see or resolve it.
    const runB = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'conf-crisis-b' });
    expect(ops.listCrises(runB.id)).toHaveLength(0);
    expect(() => ops.resolveCrisis(runB.id, crisisId)).toThrow(/not found/);
    store.close();
  });

  it('every step FK targets resolution_steps; foreign_key_check is clean end to end', async () => {
    const { store, app, ops, runId } = await setup('conf-fk');
    await commitOneStep(app, runId);
    const committedStepId = ops['repo'].latestCommittedStepId(runId)!;
    const delegates = store.delegates(runId);
    // The step FKs must reference resolution_steps (migration 046 repair).
    const stepRefs = store.db.prepare("SELECT [table] AS tbl,[from] AS [from],[to] AS [to] FROM pragma_foreign_key_list('diplomatic_channels') UNION ALL SELECT [table],[from],[to] FROM pragma_foreign_key_list('crisis_updates') UNION ALL SELECT [table],[from],[to] FROM pragma_foreign_key_list('crisis_responses')").all() as Array<{ tbl: string; from: string; to: string }>;
    expect(stepRefs.length).toBeGreaterThan(0);
    for (const ref of stepRefs) {
      if (ref.from === 'created_step_id' || ref.from === 'issued_step_id' || ref.from === 'completed_step_id' || ref.from === 'committed_step_id') {
        expect(ref.tbl).toBe('resolution_steps');
      }
    }
    const channel = ops.createChannel(runId, { title: 'FK channel', purpose: 'Integrity', memberDelegateIds: [delegates[0]!.id, delegates[1]!.id] });
    ops.sendMessage(runId, channel.id, { senderDelegateId: delegates[0]!.id, text: 'FK-safe message' }, { controllerType: 'operator', principalId: 'p1', invocationId: null, commandId: null });
    const crisisId = 'crisis_fk';
    ops.insertCrisis(runId, crisisId, { title: 'FK crisis', summary: 's', severity: 'medium', affectedDelegateIds: [delegates[0]!.id], responseDeadlineTurns: 2, source: 's' }, committedStepId);
    ops.addCrisisResponse(runId, crisisId, { delegateId: delegates[0]!.id, responseType: 'communique', visibility: 'chair_private', text: 'FK-safe response', targetDelegateIds: [] }, { invocationId: null, activityId: null });
    expect(store.db.pragma('foreign_key_check')).toHaveLength(0);
    expect(app.integrity(runId).checks.foreignKeys).toBe(true);
    store.close();
  });
});

describe('migration 046 (Phase D)', () => {
  it('a fresh database applies 046 and supports real DML with committed step ids', async () => {
    const { store, app, runId } = await setup('mig046-fresh');
    expect(store.schemaVersion()).toBeGreaterThanOrEqual(46);
    await commitOneStep(app, runId);
    const stepId = (store.db.prepare('SELECT id FROM resolution_steps WHERE run_id=? ORDER BY step_seq DESC LIMIT 1').get(runId) as { id: string }).id;
    const delegates = store.delegates(runId);
    // Diplomatic channel with a real created_step_id.
    store.db.prepare("INSERT INTO diplomatic_channels(id,run_id,title,purpose,status,created_by_delegate_id,created_step_id,created_at,closed_at) VALUES(?,?,?,?, 'open',NULL,?,?,NULL)").run('dip_mig', runId, 'Migrated', 'p', stepId, '2026-01-01T00:00:00.000Z');
    // Crisis with real issued/completed step ids.
    store.db.prepare("INSERT INTO crisis_updates(id,run_id,title,summary,severity,status,affected_delegate_ids_json,response_deadline_turns,issued_step_id,source,created_at,completed_step_id,resolved_at) VALUES(?,?,?,?,?,'active',?,?,?,?,?,?,NULL)").run('crisis_mig', runId, 'C', 's', 'high', JSON.stringify([delegates[0]!.id]), 2, stepId, 'src', '2026-01-01T00:00:00.000Z', stepId);
    // Crisis response with a real committed_step_id.
    store.db.prepare("INSERT INTO crisis_responses(id,run_id,crisis_id,delegate_id,response_type,visibility,text,target_delegate_ids_json,author_invocation_id,author_activity_id,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run('resp_mig', runId, 'crisis_mig', delegates[0]!.id, 'communique', 'public', 'text', '[]', null, null, stepId, '2026-01-01T00:00:00.000Z');
    // All reads succeed and FK integrity is clean.
    expect((store.db.prepare('SELECT title FROM diplomatic_channels WHERE id=?').get('dip_mig') as { title: string }).title).toBe('Migrated');
    expect((store.db.prepare('SELECT status FROM crisis_updates WHERE id=?').get('crisis_mig') as { status: string }).status).toBe('active');
    expect((store.db.prepare('SELECT response_type FROM crisis_responses WHERE id=?').get('resp_mig') as { response_type: string }).response_type).toBe('communique');
    expect(store.db.pragma('foreign_key_check')).toHaveLength(0);
    store.close();
  });

  it('upgrades a database that already applied 045: data preserved, FKs repaired', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-mig-046-'));
    const dbPath = join(root, 'db.sqlite');
    // Build a REAL 045-era database: apply migrations 1..45 (empty DB), then
    // insert legacy conference rows. The 045 tables FK'd to the non-existent
    // `steps` table, so the legacy rows carry NULL step ids (the only state
    // the buggy service could produce).
    const migrationsDir = fileURLToPath(new URL('../../migrations/', import.meta.url));
    const files = readdirSync(migrationsDir).filter((file) => file.endsWith('.sql') && Number(file.split('_')[0]) <= 45).sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0]));
    expect(files.length).toBe(45);
    const legacy = new Database(dbPath);
    legacy.pragma('journal_mode = WAL');
    legacy.pragma('foreign_keys = ON');
    legacy.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const file of files) legacy.exec(readFileSync(join(migrationsDir, file), 'utf8'));
    for (let v = 1; v <= 45; v += 1) legacy.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)').run(v, '2026-01-01T00:00:00.000Z');
    // Migration 045 FK'd to a `steps` table that never existed; a deployed
    // 045 database may still reference it, so the legacy inserts need the
    // phantom parent present to satisfy FK enforcement at DML time.
    legacy.exec('CREATE TABLE steps (id TEXT PRIMARY KEY);');
    legacy.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run('snap_045', 'smoke-paros', '{}', sha256Canonical({}), '2026-01-01T00:00:00.000Z');
    legacy.prepare("INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run('run_045', 'snap_045', 'mock', 's', 'paused', 'conference', 1, '{}', '{}', null, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    legacy.prepare('INSERT INTO run_delegates(id,run_id,country,roster_position,speaking_count) VALUES(?,?,?,?,?)').run('del_045', 'run_045', 'USA', 1, 0);
    legacy.prepare('INSERT INTO resolution_steps(id,run_id,step_seq,type,status,summary,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?)').run('stp_045', 'run_045', 1, 'prepare_motion', 'committed', 'Legacy', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    legacy.prepare("INSERT INTO diplomatic_channels(id,run_id,title,purpose,status,created_by_delegate_id,created_step_id,created_at,closed_at) VALUES(?,?,?,?, 'open',NULL,NULL,?,NULL)").run('dip_045', 'run_045', 'Legacy', 'p', '2026-01-01T00:00:00.000Z');
    legacy.prepare("INSERT INTO crisis_updates(id,run_id,title,summary,severity,status,affected_delegate_ids_json,response_deadline_turns,issued_step_id,source,created_at,completed_step_id,resolved_at) VALUES(?,?,?,?,?,'active',?,?,NULL,?,?,NULL,NULL)").run('crisis_045', 'run_045', 'C', 's', 'high', '[]', 2, 'src', '2026-01-01T00:00:00.000Z');
    legacy.prepare("INSERT INTO crisis_responses(id,run_id,crisis_id,delegate_id,response_type,visibility,text,target_delegate_ids_json,author_invocation_id,author_activity_id,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,NULL,NULL,NULL,?)").run('resp_045', 'run_045', 'crisis_045', 'del_045', 'communique', 'public', 't', '[]', '2026-01-01T00:00:00.000Z');
    legacy.close();

    const store = new HarnessDatabase(dbPath);
    expect(store.schemaVersion()).toBeGreaterThanOrEqual(46);
    // Data survived the rebuild.
    expect((store.db.prepare('SELECT title FROM diplomatic_channels WHERE id=?').get('dip_045') as { title: string }).title).toBe('Legacy');
    expect((store.db.prepare('SELECT status FROM crisis_updates WHERE id=?').get('crisis_045') as { status: string }).status).toBe('active');
    expect((store.db.prepare('SELECT response_type FROM crisis_responses WHERE id=?').get('resp_045') as { response_type: string }).response_type).toBe('communique');
    // FKs now target resolution_steps.
    const refs = store.db.prepare("SELECT [table] AS tbl,[from] AS [from] FROM pragma_foreign_key_list('diplomatic_channels')").all() as Array<{ tbl: string; from: string }>;
    const stepRef = refs.find((ref) => ref.from === 'created_step_id');
    expect(stepRef?.tbl).toBe('resolution_steps');
    expect(store.db.pragma('foreign_key_check')).toHaveLength(0);
    store.close();
  });
});
