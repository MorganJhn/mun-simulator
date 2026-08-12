/**
 * Phase 2 acceptance: the generic motion system.
 *
 * - legacy moderated rows migrate into motions_v2 with canonical payloads
 *   and hashes when migration 021 applies;
 * - generic motions persist canonical payloads through the engine path;
 * - the ballot references the generic motion and the passed motion opens the
 *   correct session kind;
 * - a valid-but-unimplemented motion kind fails explicitly before its
 *   implementation phase;
 * - public event text matches the motion type.
 */
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult, type TokenCountMethod } from '../../packages/providers/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';
import { canonicalJson, sha256Canonical } from '../../packages/domain/src/canonical-json.js';
import type { CommitEffects, ProposedTraceEvent } from '../../packages/domain/src/resolution-outcome.js';

const MIGRATIONS = [
  '001_initial.sql', '002_create_run_requests.sql', '003_add_message_payload.sql',
  '004_link_invocations_to_steps.sql', '005_add_runtime_stream.sql', '006_add_attempt_activity_links.sql',
  '007_add_run_control_and_worker_fencing.sql', '008_add_stream_projection.sql', '009_add_command_failure.sql',
  '010_add_boundary_execution_mode.sql', '011_drop_legacy_staged_flags.sql', '012_add_recovery_and_attempt_oc.sql',
  '013_attempt_identity_retry_ordinal.sql', '014_collision_safe_identities.sql', '015_activity_terminal_states.sql',
  '016_projection_generation.sql', '017_create_request_reservation.sql', '018_phase0_residual_integrity.sql',
  '019_export_audience.sql', '020_add_committee_sessions.sql',
];
function migrationSql(version: number): string {
  return readFileSync(new URL(`../../migrations/${MIGRATIONS[version - 1]}`, import.meta.url), 'utf8');
}
function applyUpTo(path: string, upTo: number): Database.Database {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (let v = 1; v <= upTo; v += 1) db.exec(migrationSql(v));
  for (let v = 1; v <= upTo; v += 1) db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)').run(v, '2026-01-01T00:00:00.000Z');
  return db;
}

const now = (): string => new Date().toISOString();

/** Fenced direct commit (document flows — mirrors committee-documents). */
function commitDirect(store: HarnessDatabase, runId: string, type: string, summary: string, events: ProposedTraceEvent[], effects: CommitEffects): void {
  const run = store.getRun(runId)!;
  const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
  const attemptId = `sat_${runHash}_${String(run.stepSeq + 1).padStart(10, '0')}_e1_r1`;
  const owner = `worker-${runHash}`;
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: now() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  store.insertAttempt(attemptId, runId, null, run.stepSeq + 1, run.phase, type, 'running', owner, acquired.epoch, 0, null, now(), null, null);
  store.setActiveAttempt(runId, attemptId, owner);
  store.commitStep(runId, type, summary, { phase: run.phase, state: store.state(runId), events, effects, attempt: { id: attemptId } });
  leases.release(runId, owner, acquired.epoch);
}

/** Provider that raises a specific motion variant for the lead delegate. */
class MotionVariantProvider implements ProviderAdapter {
  readonly id = 'motion-variant-mock';
  constructor(private readonly inner: ProviderAdapter, private readonly variant: ProviderCallResult['toolCalls'][number]['arguments']) {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    const lead = input.delegateId === 'del_1' || input.delegateId.endsWith('_0001');
    if (input.reason === 'motion_intent') {
      if (lead) return this.inner.complete({ ...input, reason: 'motion_intent' }).then((result) => ({ ...result, toolCalls: [{ id: result.toolCalls[0]?.id ?? 'call_variant', name: 'raise_motion', arguments: { opportunity_id: input.opportunityId, ...this.variant } }] }));
      // Only the lead delegate raises, so the variant is the only ordered
      // motion and the ballot must decide on it.
      return this.inner.complete(input).then((result) => ({ ...result, toolCalls: [{ id: result.toolCalls[0]?.id ?? 'call_end', name: 'end_turn', arguments: { opportunity_id: input.opportunityId, outcome: 'no_action' } }] }));
    }
    return this.inner.complete(input);
  }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return this.inner.countTokens(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

async function setup(seed = 'generic-motions') {
  const root = mkdtempSync(join(tmpdir(), 'mun-generic-motions-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed, messaging: { enabled: false, mode: 'round_robin', intervalTurns: 6 } });
  return { store, app, run, root };
}

/** Allow every motion kind for the run's scenario snapshot. */
function allowAllMotionTypes(store: HarnessDatabase, runId: string): void {
  const scenario = store.scenario(runId) as unknown as Record<string, unknown> & { procedure: Record<string, unknown> };
  store.db.prepare('UPDATE scenario_snapshots SET content_json=? WHERE id=(SELECT scenario_snapshot_id FROM runs WHERE id=?)')
    .run(JSON.stringify({ ...scenario, procedure: { ...scenario.procedure, allowedMotionTypes: ['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole', 'present_draft_resolution'] } }), runId);
}

describe('generic motions (§Phase-2)', () => {
  it('migrates legacy moderated motions into motions_v2 with canonical payloads and hashes', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-gen-migrate-'));
    const dbPath = join(root, 'db.sqlite');
    const legacy = applyUpTo(dbPath, 20);
    const now = '2026-01-01T00:00:00.000Z';
    legacy.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run('snap_legacy', 'smoke-paros', '{"id":"smoke-paros","sources":[]}', 'h', now);
    legacy.prepare('INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('run_legacy', 'snap_legacy', 'mock', 's', 'paused', 'motion_window', 3, '{"rosterSize":1}', '{}', null, now, now);
    legacy.prepare('INSERT INTO run_delegates(id,run_id,country,roster_position,speaking_count) VALUES(?,?,?,?,?)').run('del_legacy', 'run_legacy', 'USA', 1, 0);
    legacy.prepare('INSERT INTO motions(id,run_id,delegate_id,topic,total_seconds,speaker_seconds,valid,ruling,created_step_seq) VALUES(?,?,?,?,?,?,?,?,?)').run('mot_legacy', 'run_legacy', 'del_legacy', 'Legacy topic', 300, 60, 1, 'accepted', 3);
    legacy.prepare('INSERT INTO motions(id,run_id,delegate_id,topic,total_seconds,speaker_seconds,valid,ruling,created_step_seq) VALUES(?,?,?,?,?,?,?,?,?)').run('mot_invalid', 'run_legacy', 'del_legacy', 'Bad topic', 60, 15, 0, 'The Chair requires a caucus duration from 180 through 480 seconds.', 3);
    legacy.close();
    const store = new HarnessDatabase(dbPath);
    expect(store.schemaVersion()).toBe(46);
    const rows = store.db.prepare('SELECT id,motion_type,payload_json,payload_hash,validity,ruling_code,ruling_summary,proposer_delegate_id,created_step_seq FROM motions_v2 WHERE run_id=?').all('run_legacy') as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    const valid = rows.find((row) => row.id === 'mot_legacy')!;
    const payload = { motionType: 'moderated_caucus', topic: 'Legacy topic', totalDurationSeconds: 300, speakerTimeSeconds: 60 };
    expect(valid.payload_json).toBe(canonicalJson(payload));
    expect(valid.payload_hash).toBe(sha256Canonical(payload));
    expect(valid).toMatchObject({ motion_type: 'moderated_caucus', validity: 'valid', ruling_code: null, proposer_delegate_id: 'del_legacy', created_step_seq: 3 });
    const invalid = rows.find((row) => row.id === 'mot_invalid')!;
    expect(invalid).toMatchObject({ validity: 'invalid', ruling_code: 'procedure_invalid' });
    expect(store.listValidForWindow('run_legacy', ['mot_legacy', 'mot_invalid']).map((motion) => motion.id)).toEqual(['mot_legacy']);
    store.close();
  });

  it('persists generic motion payloads canonically and the ballot references them', async () => {
    const { store, app, run } = await setup();
    let runv = app.getRun(run.id);
    while (runv.phase !== 'motion_validation' && runv.status !== 'completed' && runv.status !== 'failed') {
      await app.advanceOneStep(run.id);
      runv = app.getRun(run.id);
    }
    const rows = store.db.prepare('SELECT id,payload_json,payload_hash,validity,ruling_code,ruling_summary FROM motions_v2 WHERE run_id=? ORDER BY id').all(run.id) as Array<{ id: string; payload_json: string; payload_hash: string; validity: string; ruling_code: string | null; ruling_summary: string | null }>;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as { motionType: string; topic: string; totalDurationSeconds: number; speakerTimeSeconds: number };
      expect(payload.motionType).toBe('moderated_caucus');
      expect(row.payload_json).toBe(canonicalJson(payload));
      expect(row.payload_hash).toBe(sha256Canonical(payload));
      expect(row.validity).toBe('valid');
      expect(row.ruling_code).toBeNull();
    }
    // Ballot: the passed motion refers to a motions_v2 id and opens the
    // moderated-caucus session with the motion's payload.
    while (runv.phase !== 'session_execution' && runv.status !== 'completed' && runv.status !== 'failed') {
      await app.advanceOneStep(run.id);
      runv = app.getRun(run.id);
    }
    const ballot = store.db.prepare('SELECT motion_id FROM ballots WHERE run_id=? ORDER BY created_step_seq DESC LIMIT 1').get(run.id) as { motion_id: string } | undefined;
    expect(ballot).toBeDefined();
    const motion = store.get(run.id, ballot!.motion_id);
    expect(motion).toBeDefined();
    expect(motion!.motionType).toBe('moderated_caucus');
    const sessions = store.sessionHistory(run.id);
    expect(sessions[0]).toMatchObject({ originType: 'passed_motion', kind: 'moderated_caucus', stage: 'opening' });
    expect(store.sessionRow(sessions[0]!.id)!.originRefId).toBe(motion!.id);
    expect((store.sessionRow(sessions[0]!.id)!.config as { topic?: string }).topic).toBe(motion!.payload.motionType === 'moderated_caucus' ? motion!.payload.topic : '');
    store.close();
  });

  it('§remediation: a valid implemented motion kind opens its session; never an engine failure', async () => {
    const { store, run } = await setup('variant-seed');
    allowAllMotionTypes(store, run.id);
    const provider = new MotionVariantProvider(new DeterministicMockAdapter('happy_path'), { motion_type: 'consultation_of_whole', topic: 'Agenda item', total_duration_seconds: 600, turn_duration_seconds: 60 });
    const engine = new SimulationEngine(store, provider);
    // Jump to the motion window; the lead delegate raises the COTW motion
    // (§Phase-5: consultation of the whole is now a registered stage machine).
    store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(run.id);
    const window = await leasedAdvance(store, engine, run.id);
    expect((window as { phase?: string }).phase).toBe('motion_validation');
    const motion = store.listMotions(run.id)[0]!;
    expect(motion).toMatchObject({ motionType: 'consultation_of_whole', validity: 'valid', rulingCode: null });
    const events = store.events(run.id, 'public');
    expect(events.some((item) => item.type === 'motion.submitted')).toBe(true);
    // The ballot passes and the COTW session opens from the passed motion.
    const validation = await leasedAdvance(store, engine, run.id);
    expect((validation as { phase?: string }).phase).toBe('motion_ballot');
    const ballot = await leasedAdvance(store, engine, run.id);
    expect((ballot as { phase?: string }).phase).toBe('session_execution');
    const history = store.sessionHistory(run.id);
    expect(history[0]).toMatchObject({ originType: 'passed_motion', kind: 'consultation_of_whole' });
    expect(store.sessionRow(history[0]!.id)!.originRefId).toBe(motion.id);
    // The run stays healthy; the defensive exception is unreachable.
    const next = await leasedAdvance(store, engine, run.id);
    expect((next as { phase?: string }).phase).toBe('session_execution');
    store.close();
  });

  it('§remediation: the motion variant matrix rules every kind through the normal motion-window path', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-motion-matrix-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'motion-matrix', mode: 'mock', mockProfile: 'happy_path', seed: 'matrix', messaging: { enabled: false, mode: 'round_robin', intervalTurns: 6 } });
    const delegates = store.delegates(run.id);
    expect(delegates).toHaveLength(4);
    const provider = new DeterministicMockAdapter('happy_path', {
      motionByRosterPosition: {
        1: { motionType: 'moderated_caucus', topic: 'Transparency measures', totalDurationSeconds: 300, speakerTimeSeconds: 60 },
        2: { motionType: 'unmoderated_caucus', purpose: 'Informal drafting of the working paper', totalDurationSeconds: 600 },
        3: { motionType: 'consultation_of_whole', topic: 'Agenda item', totalDurationSeconds: 600, turnDurationSeconds: 60 },
        4: { motionType: 'present_draft_resolution', draftResolutionId: 'doc_missing' },
      },
    });
    const engine = new SimulationEngine(store, provider);
    store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(run.id);
    const window = await leasedAdvance(store, engine, run.id);
    expect((window as { phase?: string }).phase).toBe('motion_validation');
    const motions = store.listMotions(run.id);
    expect(motions).toHaveLength(4);
    const byPosition = new Map(motions.map((motion) => [delegates.findIndex((item) => item.id === motion.proposerDelegateId) + 1, motion]));
    expect(byPosition.get(1)).toMatchObject({ motionType: 'moderated_caucus', validity: 'valid', rulingCode: null });
    // §31: unmoderated became ballot-capable in Phase 4; COTW in Phase 5;
    // approved presentation remains unimplemented until Phase 6.
    expect(byPosition.get(2)).toMatchObject({ motionType: 'unmoderated_caucus', validity: 'valid', rulingCode: null });
    expect(byPosition.get(3)).toMatchObject({ motionType: 'consultation_of_whole', validity: 'valid', rulingCode: null });
    expect(byPosition.get(4)).toMatchObject({ motionType: 'present_draft_resolution', validity: 'invalid', rulingCode: 'document_not_approved' });
    // The three ballot-capable motions order by precedence (moderated 200
    // before the 100-priority unmoderated/COTW pair, longer duration then
    // submission order); the ruled-out motion never reaches a ballot.
    const validation = await leasedAdvance(store, engine, run.id);
    expect((validation as { phase?: string }).phase).toBe('motion_ballot');
    const orderEvent = store.events(run.id, 'public').filter((item) => item.type === 'chair.motion_order').at(-1)!;
    expect(orderEvent.payload.motionIds).toEqual([byPosition.get(1)!.id, byPosition.get(2)!.id, byPosition.get(3)!.id]);
    const ballot = await leasedAdvance(store, engine, run.id);
    expect((ballot as { phase?: string }).phase).toBe('session_execution');
    expect(store.sessionRow(store.sessionHistory(run.id)[0]!.id)!.originRefId).toBe(byPosition.get(1)!.id);
    store.close();
  });

  it('§remediation: persisted motion-order draws carry the shrinking eligible candidate set', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-matrix-draws-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'motion-matrix', mode: 'mock', mockProfile: 'happy_path', seed: 'matrix-draws' });
    // Three equal-priority equal-duration moderated motions form ONE
    // deterministic-draw group; the fourth motion is ruled out, so the
    // group stays at exactly three candidates.
    const provider = new DeterministicMockAdapter('happy_path', {
      motionByRosterPosition: {
        1: { motionType: 'moderated_caucus', topic: 'Transparency measures', totalDurationSeconds: 300, speakerTimeSeconds: 60 },
        2: { motionType: 'moderated_caucus', topic: 'Transparency measures', totalDurationSeconds: 300, speakerTimeSeconds: 60 },
        3: { motionType: 'moderated_caucus', topic: 'Transparency measures', totalDurationSeconds: 300, speakerTimeSeconds: 60 },
        4: { motionType: 'unmoderated_caucus', purpose: 'Informal drafting', totalDurationSeconds: 600 },
      },
    });
    const engine = new SimulationEngine(store, provider);
    store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(run.id);
    const window = await leasedAdvance(store, engine, run.id);
    expect((window as { phase?: string }).phase).toBe('motion_validation');
    const validation = await leasedAdvance(store, engine, run.id);
    expect((validation as { phase?: string }).phase).toBe('motion_ballot');
    const draws = store.db.prepare("SELECT purpose,candidates_json,result_json FROM random_draws WHERE run_id=? AND purpose LIKE 'motion_order_tie_break%' ORDER BY purpose").all(run.id) as Array<{ purpose: string; candidates_json: string; result_json: string }>;
    expect(draws).toHaveLength(2);
    expect(draws.map((row) => row.purpose)).toEqual(['motion_order_tie_break_g001_p001', 'motion_order_tie_break_g001_p002']);
    // The persisted candidate list is the ELIGIBLE set at pick time: the
    // full group, then the group minus the previous pick's result — never
    // a stale full-group copy.
    const first = JSON.parse(draws[0]!.candidates_json) as string[];
    const second = JSON.parse(draws[1]!.candidates_json) as string[];
    const firstResult = JSON.parse(draws[0]!.result_json) as string;
    expect(first).toHaveLength(3);
    expect(second).toHaveLength(2);
    expect(second).toEqual(first.filter((id) => id !== firstResult));
    expect(JSON.parse(draws[1]!.result_json) as string).not.toBe(firstResult);
    store.close();
  });

  it('§remediation: an approved presentation passes the document gate and opens its session', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-matrix-approved-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'motion-matrix', mode: 'mock', mockProfile: 'happy_path', seed: 'matrix-approved' });
    const chair = store.delegates(run.id)[0]!;
    // Phase 3 flow: working paper → submitted → approved (frozen, symbol).
    const created = app.documents.createDocument({ runId: run.id, delegateId: chair.id, documentType: 'working_paper', title: 'Transparency and verification', topic: 'Transparency and verification', context: 'preparation' });
    commitDirect(store, run.id, 'document.created', 'document.created', created.events, created.effects);
    const documentId = created.effects.documentCreates![0]!.id;
    const revision = app.documents.listRevisions(run.id, documentId).find((item) => item.revision === 0)!;
    const submitted = app.documents.submitDocument({ runId: run.id, documentId, delegateId: chair.id, opportunityId: 'opp_1', submittedRevision: 0, contentHash: revision.contentHash });
    commitDirect(store, run.id, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);
    const approved = app.documents.reviewDraftResolution({ runId: run.id, delegateId: chair.id, action: 'approve_draft_resolution', documentId, expectedRevision: 0, assignedSymbol: 'A/RES/2026/1' });
    commitDirect(store, run.id, 'document.approved', 'document.approved', approved.events, approved.effects);
    // Position 1 raises the presentation for the approved document; the
    // other positions raise out-of-bounds motions so the window holds no
    // other valid candidate.
    const provider = new DeterministicMockAdapter('happy_path', {
      motionByRosterPosition: {
        1: { motionType: 'present_draft_resolution', draftResolutionId: documentId },
        2: { motionType: 'moderated_caucus', topic: 'Too short', totalDurationSeconds: 60, speakerTimeSeconds: 15 },
        3: { motionType: 'moderated_caucus', topic: 'Too short', totalDurationSeconds: 60, speakerTimeSeconds: 15 },
        4: { motionType: 'moderated_caucus', topic: 'Too short', totalDurationSeconds: 60, speakerTimeSeconds: 15 },
      },
    });
    const engine = new SimulationEngine(store, provider);
    store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(run.id);
    await leasedAdvance(store, engine, run.id);
    const presentation = store.listMotions(run.id).find((motion) => motion.motionType === 'present_draft_resolution')!;
    // §Phase-6: the presentation handler is registered — the document gate
    // passes and the motion is valid, so the ballot opens its session.
    expect(presentation).toMatchObject({ motionType: 'present_draft_resolution', validity: 'valid', rulingCode: null });
    await leasedAdvance(store, engine, run.id);
    await leasedAdvance(store, engine, run.id);
    const history = store.sessionHistory(run.id);
    expect(history[0]).toMatchObject({ originType: 'passed_motion', kind: 'draft_resolution_presentation' });
    expect(store.sessionRow(history[0]!.id)!.originRefId).toBe(presentation.id);
    store.close();
  });

  it('§remediation: a scenario-disabled motion kind is ruled motion_not_allowed before capability', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-matrix-disabled-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'matrix-disabled' });
    // smoke-paros permits moderated_caucus ONLY; script an unmoderated motion.
    const provider = new DeterministicMockAdapter('happy_path', {
      motionByRosterPosition: { 1: { motionType: 'unmoderated_caucus', purpose: 'Drafting', totalDurationSeconds: 600 } },
    });
    const engine = new SimulationEngine(store, provider);
    store.db.prepare("UPDATE runs SET phase='motion_window' WHERE id=?").run(run.id);
    await leasedAdvance(store, engine, run.id);
    const unmoderated = store.listMotions(run.id).find((motion) => motion.motionType === 'unmoderated_caucus')!;
    expect(unmoderated.validity).toBe('invalid');
    expect(unmoderated.rulingCode).toBe('motion_not_allowed');
    store.close();
  });

  it('the v2 motions API serves typed payloads for a completed run', async () => {
    const { store, app, run } = await setup('api-seed');
    let runv = app.getRun(run.id);
    while (runv.phase !== 'motion_validation' && runv.status !== 'completed' && runv.status !== 'failed') {
      await app.advanceOneStep(run.id);
      runv = app.getRun(run.id);
    }
    const motion = store.listMotions(run.id)[0]!;
    expect(motion.payloadHash).toMatch(/^[a-f0-9]{64}$/);
    expect(motion.createdStepSeq).toBeGreaterThan(0);
    // The snapshot round-trips through the repository mapping.
    const viaRepo = store.get(run.id, motion.id)!;
    expect(viaRepo.payload).toEqual(motion.payload);
    expect(viaRepo.payloadHash).toBe(sha256Canonical(viaRepo.payload));
    expect(createHash('sha256').update('0').digest('hex')).toHaveLength(64);
    store.close();
  });
});
