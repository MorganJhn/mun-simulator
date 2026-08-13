/**
 * Addendum §15/§16/§17/§18: transactional bootstrap, canonical hashing,
 * snapshot-consistent exports, and random-draw audit correctness.
 */
import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
const failNextWrite = vi.hoisted(() => ({ value: false }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (failNextWrite.value) { failNextWrite.value = false; throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }
      return actual.writeFileSync(...args);
    },
  };
});
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { canonicalJson, sha256Canonical } from '../../packages/domain/src/canonical-json.js';
import { Xoshiro128StarStar } from '../../packages/domain/src/prng.js';
import type { RuntimeDeliveryBroker } from '../../packages/application/src/runtime-delivery-broker.js';
import { chunkText, type Scenario } from '../../packages/scenario/src/index.js';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-audit-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  return { root, store, app };
}

const noPartialRecords = (store: HarnessDatabase, id: string, snapshotId: string): void => {
  const byRunId = ['run_control', 'run_stream_sequences', 'run_delegates', 'research_revisions', 'agent_sessions', 'procedural_snapshots'];
  for (const table of byRunId) {
    const count = store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE run_id=?`).get(id) as { n: number };
    expect(count.n, `${table} must have no partial rows for ${id}`).toBe(0);
  }
  expect((store.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE id=?').get(id) as { n: number }).n).toBe(0);
  expect((store.db.prepare('SELECT COUNT(*) AS n FROM scenario_snapshots WHERE id=?').get(snapshotId) as { n: number }).n).toBe(0);
  expect((store.db.prepare("SELECT COUNT(*) AS n FROM source_documents WHERE scenario_snapshot_id=?").get(snapshotId) as { n: number }).n).toBe(0);
  expect((store.db.prepare("SELECT COUNT(*) AS n FROM source_chunks WHERE source_document_id LIKE ?").get(`src_${snapshotId}_%`) as { n: number }).n).toBe(0);
  expect((store.db.prepare("SELECT COUNT(*) AS n FROM source_chunks_fts WHERE chunk_id LIKE ?").get(`chunk_${snapshotId}_%`) as { n: number }).n).toBe(0);
};

describe('transactional run bootstrap (§15)', () => {
  it('persists original source offsets for overlapping astral-Unicode chunks (§audit 36–37)', () => {
    const { store } = setup();
    const text = `${'😀'.repeat(260)}${' Sentence evidence.'.repeat(80)}`;
    const chunks = chunkText(text, 200, 30);
    const scenario = {
      id: 'source-offsets',
      sources: [{ id: 'unicode-source', title: 'Unicode source', publisher: 'test', publishedDate: '2026-01-01', sourceUrl: 'https://example.test/source', origin: 'external', knowledgeDate: '2026-01-01', documentType: 'report', text, hash: createHash('sha256').update(text).digest('hex'), chunks }],
    } as unknown as Scenario;
    store.createRun({
      id: 'run_source_offsets', snapshotId: 'snap_source_offsets', scenario, mode: 'mock', seed: 'source-offsets',
      config: { scenarioId: scenario.id, seed: 'source-offsets', mode: 'mock', mockProfile: 'happy_path', rosterSize: 2, provider: { endpoint: 'mock', model: 'mock', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 60, concurrency: 2 }, limits: { preparationContinuations: 2, sourceReads: 2, bankCodePoints: 1000, notebookCodePoints: 1000, conferenceContinuations: 2, speechRate: 120 } },
      countries: ['A', 'B'], state: { phase: 'preparation' },
    });

    const rows = store.db.prepare(`
      SELECT c.text AS text,c.start_offset AS startOffset,c.end_offset AS endOffset,d.text AS sourceText
      FROM source_chunks c JOIN source_documents d ON d.id=c.source_document_id
      WHERE d.scenario_snapshot_id=? ORDER BY c.chunk_index
    `).all('snap_source_offsets') as Array<{ text: string; startOffset: number; endOffset: number; sourceText: string }>;
    expect(rows).toHaveLength(chunks.length);
    for (const row of rows) expect(row.sourceText.slice(row.startOffset, row.endOffset)).toBe(row.text);
    store.close();
  });

  it('a mid-bootstrap failure leaves no partial run visible', () => {
    const { store } = setup();
    const id = 'run_partial';
    const snapshotId = 'snap_partial';
    // A non-string chunk text makes the source insertion throw mid-bootstrap.
    const scenario = {
      id: 'x', name: 'x', committee: 'c', agenda: 'a', knowledgeDate: '2024-01-01', defaultSeed: 's', delegations: ['A', 'B'],
      delegateProfiles: [], procedure: { allowedMotion: 'moderated_caucus' as const, allowPointsOfInformation: false, fallbackCaucus: { topic: 't', totalDurationSeconds: 10, speakerTimeSeconds: 3 } },
      backgroundGuide: '', rulesExcerpt: '', hash: 'h', sources: [{ id: 'src1', title: 't', publisher: 'p', publishedDate: 'd', sourceUrl: 'u', origin: 'harness', knowledgeDate: 'd', documentType: 'doc', text: 'body', hash: 'h', chunks: [{ index: 0, text: {} as unknown as string }] }],
    };
    expect(() => store.createRun({ id, snapshotId, scenario: scenario as unknown as Scenario, mode: 'mock', seed: 's', config: { scenarioId: 'x', seed: 's', mode: 'mock', mockProfile: 'happy_path', rosterSize: 2, provider: { endpoint: 'mock', model: 'mock', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 60, concurrency: 2 }, limits: { preparationContinuations: 2, sourceReads: 2, bankCodePoints: 1000, notebookCodePoints: 1000, conferenceContinuations: 2, speechRate: 120 } }, countries: ['A', 'B'], state: { phase: 'preparation' } })).toThrow();
    noPartialRecords(store, id, snapshotId);
  });

  it('a near-end bootstrap failure (initial snapshot) leaves no partial run visible', () => {
    const { store } = setup();
    const id = 'run_late_fail';
    const snapshotId = 'snap_late';
    // A circular state makes the initial-snapshot canonical hash throw AFTER
    // every other record was inserted — the transaction must roll back all.
    const circular: Record<string, unknown> = { phase: 'preparation' };
    circular.self = circular;
    expect(() => store.createRun({ id, snapshotId, scenario: { id: 'x', sources: [] } as unknown as Scenario, mode: 'mock', seed: 's', config: { scenarioId: 'x', seed: 's', mode: 'mock', mockProfile: 'happy_path', rosterSize: 1, provider: { endpoint: 'mock', model: 'mock', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 60, concurrency: 1 }, limits: { preparationContinuations: 1, sourceReads: 1, bankCodePoints: 1000, notebookCodePoints: 1000, conferenceContinuations: 1, speechRate: 120 } }, countries: ['A'], state: circular })).toThrow();
    noPartialRecords(store, id, snapshotId);
  });

  it('a post-commit publish failure does not remove the durable run (§15.2)', async () => {
    const { root } = setup();
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const broken: RuntimeDeliveryBroker = {
      subscribe: () => () => undefined,
      publishThrough: () => { throw new Error('publisher down'); },
      publishRange: () => { throw new Error('publisher down'); },
      catchUpRun: () => { throw new Error('publisher down'); },
      seedAtTail: () => 0,
      initializeCursorIfAbsent: () => 0,
      cursor: () => 0,
    };
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), broken, { pollIntervalMs: 0 });
    const run = await app.createRun({ scenarioId: 'smoke-paros' });
    expect(store.getRun(run.id)).toBeDefined();
    const events = store.db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id=? AND event_type='run.status_changed'").get(run.id) as { n: number };
    expect(events.n).toBe(1);
    // The idempotent path completes the reservation inside the bootstrap, so a
    // publish failure cannot strand the key either.
    const rerun = await app.createRunIdempotent('create-publish-fail', { scenarioId: 'smoke-paros' });
    expect(rerun.id).toBeDefined();
    expect(store.db.prepare('SELECT result_json FROM create_run_requests WHERE id=?').get('create-publish-fail')).toMatchObject({ result_json: expect.any(String) });
  });

  it('the seven bootstrap integrity checks pass for a complete run (§15.3)', async () => {
    const { store, app } = setup();
    const run = await app.createRun({ scenarioId: 'smoke-paros' });
    const checks = store.integrity(run.id).checks;
    for (const key of ['runHasScenarioSnapshot', 'runHasControlRow', 'runHasStreamSequence', 'runHasInitialSnapshot', 'runHasAllDelegates', 'runHasPreparationSessions', 'runSourcesComplete']) {
      expect(checks[key], key).toBe(true);
    }
    // Deleting the initial snapshot trips the detector. The branch head
    // references the root snapshot, so foreign keys are suspended for the
    // tamper (mirrors what a broken legacy database could contain).
    store.db.pragma('foreign_keys = OFF');
    store.db.prepare('DELETE FROM timeline_snapshots WHERE run_id=? AND branch_step_seq=0').run(run.id);
    store.db.pragma('foreign_keys = ON');
    expect(store.integrity(run.id)).toMatchObject({ ok: false, checks: { runHasInitialSnapshot: false } });
  });
});

describe('canonical hashing (§16)', () => {
  const base = {
    a: { z: 1, y: [1, 2], x: { nested: true, value: 'v' } },
    b: 'text',
    c: null,
    d: [3, { k: 'v' }],
  };

  it('nested object key order does not affect the hash', () => {
    const reordered = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
    const a = reordered.a as Record<string, unknown>;
    const x = a.x;
    const z = a.z;
    const y = a.y;
    reordered.a = { x, z, y };
    expect(canonicalJson(reordered)).toBe(canonicalJson(base));
    expect(sha256Canonical(reordered)).toBe(sha256Canonical(base));
  });

  it('changing one nested procedure field changes the hash', () => {
    const changed = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
    (changed.a as Record<string, unknown>).x = { nested: true, value: 'different' };
    expect(sha256Canonical(changed)).not.toBe(sha256Canonical(base));
  });

  it('changing delegate profiles or source metadata changes the scenario hash', () => {
    const scenario = { id: 's', name: 'n', committee: 'c', agenda: 'a', knowledgeDate: 'd', defaultSeed: 'seed', delegations: ['A'], delegateProfiles: [{ id: 'A', country: 'A', style: 'moderate' }], procedure: {}, backgroundGuide: 'bg', rulesExcerpt: 'rules', sources: [{ id: 'src', title: 't', publisher: 'p', publishedDate: 'd', sourceUrl: 'u', origin: 'harness', knowledgeDate: 'd', documentType: 'doc', text: 'body', hash: 'h', chunks: [] }], hash: 'h' };
    const withProfile = structuredClone(scenario);
    withProfile.delegateProfiles = [{ id: 'A', country: 'A', style: 'aggressive' }];
    expect(sha256Canonical(withProfile)).not.toBe(sha256Canonical(scenario));
    const withMetadata = structuredClone(scenario);
    withMetadata.sources = [{ ...withMetadata.sources[0]!, title: 'renamed' }];
    expect(sha256Canonical(withMetadata)).not.toBe(sha256Canonical(scenario));
  });

  it('arrays remain order-sensitive', () => {
    const swapped = JSON.parse(JSON.stringify(base)) as { d: unknown[] };
    swapped.d = [swapped.d[1], swapped.d[0]];
    expect(sha256Canonical(swapped)).not.toBe(sha256Canonical(base));
  });
});

describe('snapshot-consistent atomic exports (§17)', () => {
  it('an export is one consistent state, before and after a concurrent commit', async () => {
    const { store, app } = setup();
    const run = await app.createRun({ scenarioId: 'smoke-paros' });
    app.store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
    await app.advanceOneStep(run.id);
    await app.advanceOneStep(run.id);
    // A second connection (another "process") commits step 3.
    const other = new HarnessDatabase(store.db.name);
    const otherApp = new HarnessApplication(other, resolve(process.cwd(),'tests/fixtures/scenarios'), join(resolve(process.cwd(),'tests/fixtures/scenarios'), 'other-exports'), undefined, { pollIntervalMs: 0 });
    otherApp.store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
    await otherApp.advanceOneStep(run.id);
    // Export on the first connection: the newest committed state, consistently.
    const output = app.createExports(run.id);
    const lines = readFileSync(join(output.directory, 'trace.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { record_type: string; data: Record<string, unknown> });
    const stepSeqs = lines.filter((line) => line.record_type === 'step').map((line) => line.data.step_seq as number);
    const snapshotSeqs = lines.filter((line) => line.record_type === 'state_snapshot').map((line) => line.data.step_seq as number);
    expect(Math.max(...stepSeqs)).toBe(3);
    expect(Math.max(...snapshotSeqs)).toBe(3);
    // Every committed step has its state snapshot and vice versa (no mixed
    // state); snapshot 0 is the initial bootstrap snapshot.
    expect([...snapshotSeqs].sort((a, b) => a - b)).toEqual([0, ...[...stepSeqs].sort((a, b) => a - b)]);
    // The run record is part of the same state.
    expect(lines.filter((line) => line.record_type === 'run')[0]?.data.stepSeq).toBe(3);
    other.close();
  });

  it('a crash during file writing leaves no final export directory', async () => {
    const { store, app } = setup();
    const run = await app.createRun({ scenarioId: 'smoke-paros' });
    const exportRoot = (app as unknown as { exportRoot: string }).exportRoot;
    failNextWrite.value = true;
    expect(() => app.createExports(run.id)).toThrow(/disk full/);
    expect(failNextWrite.value).toBe(false);
    const runDir = join(exportRoot, run.id);
    expect(existsSync(runDir) ? readdirSync(runDir).length : 0).toBe(0);
    expect(readdirSync(join(exportRoot, '.tmp'))).toEqual([]);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM exports WHERE run_id=?').get(run.id)).toHaveProperty('n', 0);
  });

  it('repeated exports create distinct export records (§17.4)', async () => {
    const { store, app } = setup();
    const run = await app.createRun({ scenarioId: 'smoke-paros' });
    const first = app.createExports(run.id);
    const second = app.createExports(run.id);
    expect(first.directory).not.toBe(second.directory);
    const rows = store.db.prepare('SELECT id,path FROM exports WHERE run_id=? ORDER BY created_at').all(run.id) as Array<{ id: string; path: string }>;
    expect(rows).toHaveLength(2 * first.files.length); // every file of every export
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    expect(new Set(rows.map((row) => row.path)).size).toBe(rows.length);
  });

  it('the manifest verifies every file (§17.2.3)', async () => {
    const { app } = setup();
    const run = await app.createRun({ scenarioId: 'smoke-paros' });
    const output = app.createExports(run.id);
    const manifest = JSON.parse(readFileSync(join(output.directory, 'manifest.json'), 'utf8')) as { files: Array<{ path: string; sha256: string; bytes: number }> };
    for (const entry of manifest.files) {
      const content = readFileSync(join(output.directory, entry.path), 'utf8');
      expect(createHash('sha256').update(content).digest('hex')).toBe(entry.sha256);
      expect(Buffer.byteLength(content)).toBe(entry.bytes);
    }
    expect(readdirSync(output.directory)).toContain('manifest.json');
  });

  it('the export embeds enough scenario data to reconstruct the run input (§17.3)', async () => {
    const { store, app } = setup();
    const run = await app.createRun({ scenarioId: 'smoke-paros', seed: 'reconstruct-me' });
    const output = app.createExports(run.id);
    const lines = readFileSync(join(output.directory, 'trace.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { record_type: string; data: Record<string, unknown> });
    const runRecord = lines.find((line) => line.record_type === 'run')!.data;
    const snapshot = lines.find((line) => line.record_type === 'scenario_snapshot')!.data;
    expect(runRecord.config).toMatchObject({ scenarioId: 'smoke-paros' });
    expect(runRecord.seed).toBe('reconstruct-me');
    expect(snapshot.content).toMatchObject({ id: 'smoke-paros' });
    const sourceDocs = lines.filter((line) => line.record_type === 'source_document');
    expect(sourceDocs.length).toBeGreaterThan(0);
    expect(store.integrity(run.id).ok).toBe(true);
  });
});

describe('random-draw audit correctness (§18)', () => {
  it('every recorded draw replays to its exact result (§18.4)', async () => {
    const { store, app } = setup();
    const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'draw-audit' });
    app.store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
    for (let index = 0; index < 80; index += 1) {
      const current = app.getRun(run.id);
      if (current.status === 'completed' || current.status === 'paused') break;
      await app.advanceOneStep(run.id);
    }
    const draws = store.db.prepare('SELECT purpose,algorithm,seed,candidates_json,result_json FROM random_draws WHERE run_id=? ORDER BY step_seq,purpose').all(run.id) as Array<{ purpose: string; algorithm: string; seed: string; candidates_json: string; result_json: string }>;
    expect(draws.length).toBeGreaterThan(0);
    for (const draw of draws) {
      expect(draw.algorithm).toBe('xoshiro128**-v1');
      const candidates = JSON.parse(draw.candidates_json) as string[];
      const replay = candidates[Math.floor(new Xoshiro128StarStar(draw.seed).next() * candidates.length)];
      expect(replay, `draw ${draw.purpose} (seed ${draw.seed.slice(0, 8)}) must replay to its recorded result`).toBe(JSON.parse(draw.result_json));
    }
    // §18.3: draw ids are unique per run+step+purpose+stage.
    const ids = store.db.prepare('SELECT id FROM random_draws WHERE run_id=?').all(run.id) as Array<{ id: string }>;
    expect(new Set(ids.map((row) => row.id)).size).toBe(ids.length);
    expect(ids.every((row) => /^run_[0-9a-f]+_draw_\d{6}_/.test(row.id))).toBe(true);
  });
});
