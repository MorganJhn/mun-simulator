/**
 * §remediation Part VII: the generated export, not the repository, is the
 * acceptance surface.
 *
 * - the document export contains every Phase-3 record type and the revision
 *   history reconstructs from trace.jsonl alone;
 * - staged/abandoned document operations export as non-authoritative;
 * - document child rows never leak across runs;
 * - a completed two-window run exports both committee sessions, both
 *   windows' motions_v2, all draws, and the legacy records;
 * - the manifest verifies file for file.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { applyOperations, canonicalEqual } from '../../packages/domain/src/document-operations.js';
import { sha256Canonical } from '../../packages/domain/src/canonical-json.js';
import type { CommitEffects, ProposedTraceEvent } from '../../packages/domain/src/resolution-outcome.js';

const now = (): string => new Date().toISOString();
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

function commitDirect(store: HarnessDatabase, runId: string, type: string, summary: string, events: ProposedTraceEvent[], effects: CommitEffects, expectedPhase?: import('../../packages/contracts/src/index.js').ProceduralPhase): { stepId: string; stepSeq: number } {
  const run = store.getRun(runId)!;
  const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
  const attemptId = `sat_${runHash}_${String(run.stepSeq + 1).padStart(10, '0')}_e1_r1`;
  const owner = `worker-${runHash}`;
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: now() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  try {
    store.insertAttempt(attemptId, runId, null, run.stepSeq + 1, expectedPhase ?? run.phase, type, 'running', owner, acquired.epoch, 0, null, now(), null, null);
    store.setActiveAttempt(runId, attemptId, owner);
    return store.commitStep(runId, type, summary, { phase: expectedPhase ?? run.phase, state: store.state(runId), events, effects, attempt: { id: attemptId } });
  } finally {
    leases.release(runId, owner, acquired.epoch);
  }
}

interface ExportRecord { schema_version: number; run_id: string; record_type: string; ordinal: number; data: Record<string, unknown> & { authoritative?: boolean } }

function parseExport(app: HarnessApplication, runId: string): { directory: string; records: ExportRecord[]; manifest: { database_schema_version: number; files: Array<{ path: string; sha256: string; bytes: number }> } } {
  const output = app.createExports(runId);
  const manifest = JSON.parse(readFileSync(join(output.directory, 'manifest.json'), 'utf8')) as { database_schema_version: number; files: Array<{ path: string; sha256: string; bytes: number }> };
  const records = readFileSync(join(output.directory, 'trace.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as ExportRecord);
  return { directory: output.directory, records, manifest };
}

async function createCommittedDocument(app: HarnessApplication, runId: string): Promise<string> {
  const delegate = app.store.delegates(runId)[0]!;
  const created = app.documents.createDocument({ runId, delegateId: delegate.id, documentType: 'working_paper', title: 'Transparency and verification', topic: 'Transparency and verification', context: 'preparation' });
  commitDirect(app.store, runId, 'document.created', 'document.created', created.events, created.effects);
  return created.effects.documentCreates![0]!.id;
}

const add = (clauseId: string, afterClauseId: string | null, text: string) => ({ type: 'add_clause' as const, clauseId, section: 'operative' as const, afterClauseId, text });
const edit = (clauseId: string, text: string, expectedClauseRevision: number) => ({ type: 'edit_clause' as const, clauseId, expectedClauseRevision, text });

describe('export convergence (§remediation Part VII)', () => {
  it('exports the full document substrate and reconstructs revision history from trace.jsonl', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-export-doc-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'export-doc' });
    const delegate = store.delegates(run.id)[0]!;
    const sponsor = store.delegates(run.id)[1]!;
    const documentId = await createCommittedDocument(app, run.id);

    // Two committed revisions (add + edit) plus a role and a status
    // transition (submit → read_only) plus a staged→abandoned operation.
    const first = app.documents.settleAndStageDocumentOperations({
      runId: run.id, delegateId: delegate.id, documentId, opportunityId: 'opp_1', rationale: 'Draft.',
      operations: [add('c1', null, 'Requests verification.')], context: 'document_consolidation', isSponsor: true,
    });
    commitDirect(store, run.id, 'document_consolidation', 'document_consolidation', first.events, first.effects);
    const second = app.documents.settleAndStageDocumentOperations({
      runId: run.id, delegateId: delegate.id, documentId, opportunityId: 'opp_2', rationale: 'Revise.',
      operations: [edit('c1', 'Demands verification.', 1)], context: 'document_consolidation', isSponsor: true,
    });
    commitDirect(store, run.id, 'document_consolidation', 'document_consolidation', second.events, second.effects);
    const roles = app.documents.setRoles({ runId: run.id, documentId, delegateId: delegate.id, role: 'sponsor', action: 'add' });
    commitDirect(store, run.id, 'document.role_changed', 'document.role_changed', roles.events, roles.effects);
    // A staged operation row that settles accepted but is abandoned before
    // commit — the export must mark it non-authoritative.
    const runHash = createHash('sha256').update(run.id).digest('hex').slice(0, 24);
    const attemptId = `sat_${runHash}_${String(store.getRun(run.id)!.stepSeq + 1).padStart(10, '0')}_e1_r2`;
    store.insertAttempt(attemptId, run.id, null, store.getRun(run.id)!.stepSeq + 1, 'session_execution', 'document_consolidation', 'running', 'worker', 1, 0, null, now(), null, null, null, 2);
    const abandoned = app.documents.settleAndStageDocumentOperations({
      runId: run.id, delegateId: delegate.id, documentId, opportunityId: 'opp_4', rationale: 'Never settles.',
      operations: [add('c2', null, 'Unwanted clause.')], context: 'document_consolidation', isSponsor: true, attemptId,
    });
    store.abandonAttemptRecords(run.id, attemptId);
    expect(abandoned.effects.documentOperationResults![0]!.status).toBe('committed'); // settled outcome pre-staging
    expect((store.db.prepare('SELECT record_state FROM committee_document_operations WHERE id=?').get(abandoned.effects.documentOperationResults![0]!.id) as { record_state: string }).record_state).toBe('abandoned');

    const revision = app.documents.listRevisions(run.id, documentId).find((item) => item.revision === 2)!;
    const submitted = app.documents.submitDocument({ runId: run.id, documentId, delegateId: delegate.id, opportunityId: 'opp_3', submittedRevision: 2, contentHash: revision.contentHash });
    commitDirect(store, run.id, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);

    // The real export.
    const { directory, records, manifest } = parseExport(app, run.id);
    expect(manifest.database_schema_version).toBe(38);
    // Manifest verification: every listed file hashes to its entry.
    for (const entry of manifest.files) {
      const content = readFileSync(join(directory, entry.path), 'utf8');
      expect(sha256(content)).toBe(entry.sha256);
    }
    const byType = (type: string) => records.filter((record) => record.record_type === type);
    expect(byType('committee_document').map((record) => record.data.id)).toEqual([documentId]);
    expect(byType('committee_document_revision').map((record) => record.data.revision)).toEqual([0, 1, 2]);
    expect(byType('committee_document_operation').length).toBeGreaterThanOrEqual(2);
    expect(byType('committee_document_role')).toHaveLength(1);
    // The submit is the status transition (a lock row requires a Phase 4+
    // editing session; the exported document row carries the transition).

    // Reconstruct the revision history from the EXPORTED records.
    const documentRecords = byType('committee_document').map((record) => record.data);
    expect(documentRecords[0]).toMatchObject({ id: documentId, status: 'submitted', edit_mode: 'read_only', current_revision: 2, submitted_revision: 2 });
    const revisionRecords = byType('committee_document_revision').map((record) => record.data).sort((a, b) => Number(a.revision) - Number(b.revision));
    const operationRecords = byType('committee_document_operation').map((record) => record.data);
    // Committed ops are authoritative; the abandoned row is not — record_state
    // is decisive even though its status field said committed.
    const committedOps = operationRecords.filter((record) => record.authoritative === true && record.status === 'committed');
    expect(committedOps.length).toBeGreaterThanOrEqual(2);
    const abandonedOp = operationRecords.find((record) => record.record_state === 'abandoned')!;
    expect(abandonedOp.authoritative).toBe(false);
    expect(abandonedOp.status).toBe('abandoned');
    const base = JSON.parse(revisionRecords[0]!.content_json as string) as Parameters<typeof applyOperations>[0];
    let reconstructed = base;
    for (const revisionRecord of revisionRecords.slice(1)) {
      const stepOps = operationRecords
        .filter((record) => String(record.document_id) === documentId && record.committed_step_id === revisionRecord.committed_step_id && record.authoritative === true)
        .map((record) => JSON.parse(record.operation_json as string) as Parameters<typeof applyOperations>[1][number]);
      const applied = applyOperations(reconstructed, stepOps);
      const expected = JSON.parse(revisionRecord.content_json as string);
      expect(canonicalEqual(applied.content, expected)).toBe(true);
      expect(sha256Canonical(applied.content)).toBe(revisionRecord.content_hash);
      reconstructed = applied.content;
    }
    store.close();
  });

  it('scopes document child rows through the parent: no cross-run leakage', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-export-isolation-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    const first = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'iso-1' });
    const second = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'iso-2' });
    const firstDoc = await createCommittedDocument(app, first.id);
    const secondDoc = await createCommittedDocument(app, second.id);
    const firstProposal = app.documents.settleAndStageDocumentOperations({
      runId: first.id, delegateId: store.delegates(first.id)[0]!.id, documentId: firstDoc, opportunityId: 'opp_1', rationale: 'Draft.',
      operations: [add('c1', null, 'First run clause.')], context: 'document_consolidation', isSponsor: true,
    });
    commitDirect(store, first.id, 'document_consolidation', 'document_consolidation', firstProposal.events, firstProposal.effects);
    const secondProposal = app.documents.settleAndStageDocumentOperations({
      runId: second.id, delegateId: store.delegates(second.id)[0]!.id, documentId: secondDoc, opportunityId: 'opp_1', rationale: 'Draft.',
      operations: [add('c1', null, 'Second run clause.')], context: 'document_consolidation', isSponsor: true,
    });
    commitDirect(store, second.id, 'document_consolidation', 'document_consolidation', secondProposal.events, secondProposal.effects);

    const { records } = parseExport(app, first.id);
    const documentIds = new Set(records.filter((record) => record.record_type === 'committee_document').map((record) => record.data.id));
    expect(documentIds).toEqual(new Set([firstDoc]));
    for (const type of ['committee_document_revision', 'committee_document_operation', 'committee_document_lock', 'committee_document_role', 'committee_document_comment']) {
      for (const record of records.filter((item) => item.record_type === type)) {
        expect(documentIds.has(record.data.document_id as string)).toBe(true);
      }
    }
    store.close();
  });

  it('exports both committee sessions, both motion windows, all draws, and the legacy records', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-export-procedure-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'export-procedure' });
    let current = app.getRun(run.id);
    while (current.status !== 'completed' && current.status !== 'failed') {
      await app.advanceOneStep(run.id);
      current = app.getRun(run.id);
    }
    expect(current.status).toBe('completed');
    const { records } = parseExport(app, run.id);
    const sessions = records.filter((record) => record.record_type === 'committee_session');
    expect(sessions).toHaveLength(2);
    expect(sessions.every((record) => (record.data as { status: string }).status === 'closed')).toBe(true);
    const origins = sessions.map((record) => String((record.data as { origin_ref_id: string | null }).origin_ref_id)).filter(Boolean);
    expect(new Set(origins).size).toBe(2);
    const windowSteps = new Set(records.filter((record) => record.record_type === 'motion_v2').map((record) => record.data.created_step_seq as number));
    expect(windowSteps.size).toBe(2);
    expect(records.filter((record) => record.record_type === 'motion_v2').length).toBe(6);
    const draws = records.filter((record) => record.record_type === 'random_draw');
    expect(draws.length).toBeGreaterThan(0);
    // Every draw record carries its seed, candidates, and result (the
    // audit export keeps the raw JSON columns).
    for (const record of draws) {
      expect(record.data.seed).toBeTruthy();
      const candidates = JSON.parse(record.data.candidates_json as string) as string[];
      const result = JSON.parse(record.data.result_json as string) as string;
      expect(Array.isArray(candidates)).toBe(true);
      expect(candidates.length).toBeGreaterThanOrEqual(1);
      expect(candidates).toContain(result);
    }
    // Legacy records are retained: preparation/conference agent sessions
    // export as `session` (the legacy `motions` table is empty in fresh
    // runs — the record type stays wired in tableRecords).
    expect(records.filter((record) => record.record_type === 'session').length).toBeGreaterThan(0);
    store.close();
  });

  it('exports byte-identical files on every pass over the same database', async () => {
    // The whole record surface (steps, events, sessions, motions, draws,
    // ballots, document rows with same-step created_at ties) must order
    // deterministically — compound allowlisted ORDER BY, id as the final
    // tie-break — so two exports of one database are byte-identical.
    const root = mkdtempSync(join(tmpdir(), 'mun-export-determinism-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'export-determinism' });
    const delegate = store.delegates(run.id)[0]!;
    const documentId = await createCommittedDocument(app, run.id);
    // Same-step operations: the document rows share the commit timestamp,
    // which is exactly the tie the id tie-break must resolve.
    const proposal = app.documents.settleAndStageDocumentOperations({
      runId: run.id, delegateId: delegate.id, documentId, opportunityId: 'opp_1', rationale: 'Draft.',
      operations: [add('c1', null, 'Requests verification.'), add('c2', null, 'Calls for reporting.')], context: 'document_consolidation', isSponsor: true,
    });
    commitDirect(store, run.id, 'document_consolidation', 'document_consolidation', proposal.events, proposal.effects);
    let current = app.getRun(run.id);
    while (current.status !== 'completed' && current.status !== 'failed') {
      await app.advanceOneStep(run.id);
      current = app.getRun(run.id);
    }
    expect(current.status).toBe('completed');
    const first = app.createExports(run.id);
    const second = app.createExports(run.id);
    const firstFiles = new Map<string, string>();
    for (const file of first.files) firstFiles.set(file, readFileSync(join(first.directory, file), 'utf8'));
    for (const file of second.files) {
      expect(readFileSync(join(second.directory, file), 'utf8')).toBe(firstFiles.get(file));
    }
    store.close();
  });

  it('streams every row through iterator APIs — the materializing array methods are never called (§16.9)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-export-stream-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'export-stream' });
    // Committed substrate so every iterator has rows to yield.
    await createCommittedDocument(app, run.id);
    const delegate = store.delegates(run.id)[0]!;
    commitDirect(store, run.id, 'proceeding', 'proceeding', [], {});
    const boom = (): never => { throw new Error('createExports must stream rows — the materializing array API was called'); };
    const storeAsAny = store as unknown as { tableRows: unknown; publicEventLines: unknown; votesForRun: unknown; sourceDocuments: unknown };
    const original = {
      tableRows: storeAsAny.tableRows, publicEventLines: storeAsAny.publicEventLines,
      votesForRun: storeAsAny.votesForRun, sourceDocuments: storeAsAny.sourceDocuments,
    };
    storeAsAny.tableRows = boom;
    storeAsAny.publicEventLines = boom;
    storeAsAny.votesForRun = boom;
    storeAsAny.sourceDocuments = boom;
    try {
      const output = app.createExports(run.id, join(root, 'exports'), 'operator_audit');
      const trace = readFileSync(join(output.directory, 'trace.jsonl'), 'utf8');
      expect(trace).toContain('"record_type":"run"');
      expect(trace).toContain('"record_type":"delegates"');
      // A committed step row proves the resolution_steps iterator yielded.
      expect(trace).toContain('"record_type":"step"');
      // Session traces streamed per delegate.
      const sessionTrace = readFileSync(join(output.directory, 'delegates', delegate.id, 'session-trace.jsonl'), 'utf8');
      expect(sessionTrace.length).toBeGreaterThanOrEqual(0);
      // The public export also streams through the iterator API.
      storeAsAny.tableRows = boom;
      storeAsAny.publicEventLines = boom;
      storeAsAny.votesForRun = boom;
      storeAsAny.sourceDocuments = boom;
      const publicOutput = app.createExports(run.id, join(root, 'exports'), 'public');
      expect(publicOutput.files).toContain('trace.jsonl');
    } finally {
      storeAsAny.tableRows = original.tableRows;
      storeAsAny.publicEventLines = original.publicEventLines;
      storeAsAny.votesForRun = original.votesForRun;
      storeAsAny.sourceDocuments = original.sourceDocuments;
    }
    store.close();
  });
});
