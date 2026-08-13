/**
 * Phase 3 acceptance: the collaborative document substrate.
 *
 * - attempt-scoped operation rows abandon on cancellation;
 * - accepted operations produce one revision per settlement;
 * - the submitted revision is immutable;
 * - approval freezes the document;
 * - rejection preserves the prior submission;
 * - visibility excludes private documents from the committee public-record
 *   projection and the roster;
 * - the export fixture reconstructs the revision history.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteDocumentRepository, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { applyOperations, canonicalEqual } from '../../packages/domain/src/document-operations.js';
import { sha256Canonical } from '../../packages/domain/src/canonical-json.js';
import type { ProceduralPhase } from '../../packages/contracts/src/index.js';
import type { CommitEffects, ProposedTraceEvent } from '../../packages/domain/src/resolution-outcome.js';

async function setup(seed = 'documents-seed') {
  const root = mkdtempSync(join(tmpdir(), 'mun-documents-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed });
  return { store, app, run, root };
}

const now = (): string => new Date().toISOString();

/** Fenced direct commit: a real running attempt + worker lease, then
 * commitStep — exactly what a phase handler does at settlement time. */
function commitDirect(store: HarnessDatabase, runId: string, type: string, summary: string, events: ProposedTraceEvent[], effects: CommitEffects, expectedPhase?: ProceduralPhase): { stepId: string; stepSeq: number } {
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

/** Create a working paper + commit its creation step; returns the id. */
async function createWorkingPaper(app: HarnessApplication, runId: string): Promise<string> {
  const delegate = app.store.delegates(runId)[0]!;
  const created = app.documents.createDocument({ runId, delegateId: delegate.id, documentType: 'working_paper', title: 'Transparency and verification', topic: 'Transparency and verification', context: 'preparation' });
  commitDirect(app.store, runId, 'document.created', 'document.created', created.events, created.effects);
  return created.effects.documentCreates![0]!.id;
}

const edit = (clauseId: string, text: string, expectedClauseRevision: number) => ({ type: 'edit_clause' as const, clauseId, expectedClauseRevision, text });
const add = (clauseId: string, afterClauseId: string | null, text: string) => ({ type: 'add_clause' as const, clauseId, section: 'operative' as const, afterClauseId, text });

describe('committee documents (§Phase-3)', () => {
  it('§remediation: only approved frozen draft resolutions are presentation-eligible, within their own run', async () => {
    const { store, app, run } = await setup('approved-eligibility');
    const repo = new SqliteDocumentRepository(store.db);
    const delegate = store.delegates(run.id)[0]!;
    // A working paper — even a submitted one — is never eligible.
    const paper = await createWorkingPaper(app, run.id);
    expect(repo.listApprovedDraftResolutionIds(run.id)).toEqual([]);
    const rev0 = app.documents.listRevisions(run.id, paper).find((item) => item.revision === 0)!;
    const submitted = app.documents.submitDocument({ runId: run.id, documentId: paper, delegateId: delegate.id, opportunityId: 'opp_1', submittedRevision: 0, contentHash: rev0.contentHash });
    commitDirect(store, run.id, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);
    expect(repo.listApprovedDraftResolutionIds(run.id)).toEqual([]);
    // Approved + frozen + stamped pointers: eligible.
    const approved = app.documents.reviewDraftResolution({ runId: run.id, delegateId: delegate.id, action: 'approve_draft_resolution', documentId: paper, expectedRevision: 0, assignedSymbol: 'A/RES/2026/1' });
    commitDirect(store, run.id, 'document.approved', 'document.approved', approved.events, approved.effects);
    expect(repo.listApprovedDraftResolutionIds(run.id)).toEqual([paper]);
    // A rejected draft resolution is not eligible.
    const second = app.documents.createDocument({ runId: run.id, delegateId: delegate.id, documentType: 'draft_resolution', title: 'Second draft', topic: 'Verification', context: 'preparation' });
    commitDirect(store, run.id, 'document.created', 'document.created', second.events, second.effects);
    const secondId = second.effects.documentCreates![0]!.id;
    const rev = app.documents.listRevisions(run.id, secondId).find((item) => item.revision === 0)!;
    const sub2 = app.documents.submitDocument({ runId: run.id, documentId: secondId, delegateId: delegate.id, opportunityId: 'opp_2', submittedRevision: 0, contentHash: rev.contentHash });
    commitDirect(store, run.id, 'document.submitted', 'document.submitted', sub2.events, sub2.effects);
    const rejected = app.documents.reviewDraftResolution({ runId: run.id, delegateId: delegate.id, action: 'reject_draft_resolution', documentId: secondId, expectedRevision: 0, rejectionCode: 'content_insufficient', summary: 'No operative clause.', revisable: false });
    commitDirect(store, run.id, 'document.rejected', 'document.rejected', rejected.events, rejected.effects);
    expect(repo.listApprovedDraftResolutionIds(run.id)).toEqual([paper]);
    // An approved document in ANOTHER run never qualifies this run.
    const other = await setup('approved-eligibility-other');
    const otherDelegate = other.store.delegates(other.run.id)[0]!;
    const otherPaper = other.app.documents.createDocument({ runId: other.run.id, delegateId: otherDelegate.id, documentType: 'working_paper', title: 'Other run paper', topic: 'Other', context: 'preparation' });
    commitDirect(other.store, other.run.id, 'document.created', 'document.created', otherPaper.events, otherPaper.effects);
    const otherId = otherPaper.effects.documentCreates![0]!.id;
    const otherRev = other.app.documents.listRevisions(other.run.id, otherId).find((item) => item.revision === 0)!;
    const otherSub = other.app.documents.submitDocument({ runId: other.run.id, documentId: otherId, delegateId: otherDelegate.id, opportunityId: 'opp_1', submittedRevision: 0, contentHash: otherRev.contentHash });
    commitDirect(other.store, other.run.id, 'document.submitted', 'document.submitted', otherSub.events, otherSub.effects);
    const otherApproved = other.app.documents.reviewDraftResolution({ runId: other.run.id, delegateId: otherDelegate.id, action: 'approve_draft_resolution', documentId: otherId, expectedRevision: 0, assignedSymbol: 'A/RES/2026/2' });
    commitDirect(other.store, other.run.id, 'document.approved', 'document.approved', otherApproved.events, otherApproved.effects);
    expect(other.store.db.prepare('SELECT id FROM committee_documents WHERE run_id=? AND status=?').all(other.run.id, 'approved')).toHaveLength(1);
    expect(repo.listApprovedDraftResolutionIds(run.id)).toEqual([paper]);
    expect(new SqliteDocumentRepository(other.store.db).listApprovedDraftResolutionIds(other.run.id)).toEqual([otherId]);
    other.store.close();
    store.close();
  });
  it('abandons attempt-scoped operation rows on cancellation', async () => {
    const { store, app, run } = await setup('abandon-seed');
    const documentId = await createWorkingPaper(app, run.id);
    const delegate = store.delegates(run.id)[0]!;
    const runHash = createHash('sha256').update(run.id).digest('hex').slice(0, 24);
    // Distinct retry ordinal: the creation step already consumed e1_r1.
    const attemptId = `sat_${runHash}_${String(1).padStart(10, '0')}_e1_r2`;
    store.insertAttempt(attemptId, run.id, null, 1, 'preparation', 'document_consolidation', 'running', 'worker', 1, 0, null, now(), null, null, null, 2);

    const proposal = app.documents.settleAndStageDocumentOperations({
      runId: run.id,
      delegateId: delegate.id,
      documentId,
      opportunityId: 'opp_1',
      rationale: 'First draft.',
      operations: [add('c9', null, 'Establishes a verification mechanism.')],
      context: 'document_consolidation',
      isSponsor: true,
      attemptId,
    });
    const staged = store.db.prepare('SELECT id,status,record_state FROM committee_document_operations WHERE run_id=? AND batch_id=?').all(run.id, proposal.effects.documentOperationResults![0]!.batchId) as Array<{ id: string; status: string; record_state: string }>;
    expect(staged).toHaveLength(1);
    // The settled outcome is recorded up front; record_state carries the
    // attempt scoping until commitStep flips it.
    expect(staged[0]).toMatchObject({ status: 'committed', record_state: 'staged' });

    store.abandonAttemptRecords(run.id, attemptId);
    const abandoned = store.db.prepare('SELECT status,record_state FROM committee_document_operations WHERE run_id=?').all(run.id) as Array<{ status: string; record_state: string }>;
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]).toMatchObject({ status: 'abandoned', record_state: 'abandoned' });
    store.close();
  });

  it('allocates direct document-operation batches from the durable run sequence', async () => {
    const { store, app, run } = await setup('document-batch-sequence');
    const documentId = await createWorkingPaper(app, run.id);
    const delegate = store.delegates(run.id)[0]!;

    const proposal = app.documents.settleAndStageDocumentOperations({
      runId: run.id, delegateId: delegate.id, documentId, opportunityId: 'opp_batch', rationale: 'Draft a verification clause.',
      operations: [add('batch_clause', null, 'Establishes independent verification.')], context: 'document_consolidation', isSponsor: true,
    });

    expect(proposal.effects.documentOperationResults![0]!.batchId).toBe(`dbat_${run.id}_000001`);
    expect(store.db.prepare("SELECT next_ordinal FROM run_identity_sequences WHERE run_id=? AND namespace='document_operation_batch'").get(run.id)).toMatchObject({ next_ordinal: 2 });
    store.close();
  });

  it('settles accepted operations into exactly one revision', async () => {
    const { store, app, run } = await setup('revision-seed');
    const documentId = await createWorkingPaper(app, run.id);
    const delegate = store.delegates(run.id)[0]!;
    const proposal = app.documents.settleAndStageDocumentOperations({
      runId: run.id,
      delegateId: delegate.id,
      documentId,
      opportunityId: 'opp_1',
      rationale: 'Add the operative clause.',
      operations: [add('c1', null, 'Calls for full transparency.')],
      context: 'document_consolidation',
      isSponsor: true,
    });
    const committed = commitDirect(store, run.id, 'document_consolidation', 'document_consolidation', proposal.events, proposal.effects);

    const view = app.documents.get(run.id, documentId)!;
    expect(view.currentRevision).toBe(1);
    const revisions = store.db.prepare('SELECT revision,content_json,content_hash FROM committee_document_revisions WHERE document_id=? ORDER BY revision').all(documentId) as Array<{ revision: number; content_json: string; content_hash: string }>;
    expect(revisions.map((row) => row.revision)).toEqual([0, 1]);
    expect(revisions[1]!.content_hash).toBe(sha256Canonical(JSON.parse(revisions[1]!.content_json)));
    expect(JSON.parse(revisions[1]!.content_json)).toMatchObject({ operativeClauses: [{ id: 'c1', text: 'Calls for full transparency.', revision: 1 }] });
    const ops = store.db.prepare('SELECT status,record_state,committed_step_id,committed_revision FROM committee_document_operations WHERE document_id=?').all(documentId) as Array<{ status: string; record_state: string; committed_step_id: string | null; committed_revision: number | null }>;
    expect(ops).toMatchObject([{ status: 'committed', record_state: 'committed', committed_step_id: committed.stepId, committed_revision: 1 }]);
    // §audit PRIV-01: working papers are committee-scope; their events never
    // enter the public stream (present on the operator stream only).
    const publicEvents = store.events(run.id, 'public');
    expect(publicEvents.some((item) => item.type === 'document.operation_accepted')).toBe(false);
    expect(publicEvents.some((item) => item.type === 'document.operation_proposed')).toBe(false);
    const operatorEvents = store.events(run.id);
    expect(operatorEvents.some((item) => item.type === 'document.operation_accepted')).toBe(true);
    expect(operatorEvents.some((item) => item.type === 'document.operation_proposed')).toBe(true);
    store.close();
  });

  it('keeps the submitted revision immutable', async () => {
    const { store, app, run } = await setup('submit-seed');
    const documentId = await createWorkingPaper(app, run.id);
    const delegate = store.delegates(run.id)[0]!;
    const first = app.documents.settleAndStageDocumentOperations({
      runId: run.id, delegateId: delegate.id, documentId, opportunityId: 'opp_1', rationale: 'Draft the clause.',
      operations: [add('c1', null, 'Requests verification.')], context: 'document_consolidation', isSponsor: true,
    });
    commitDirect(store, run.id, 'document_consolidation', 'document_consolidation', first.events, first.effects);
    const revision = app.documents.listRevisions(run.id, documentId).find((item) => item.revision === 1)!;
    const submitted = app.documents.submitDocument({ runId: run.id, documentId, delegateId: delegate.id, opportunityId: 'opp_2', submittedRevision: 1, contentHash: revision.contentHash });
    commitDirect(store, run.id, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);

    const afterSubmit = app.documents.get(run.id, documentId)!;
    expect(afterSubmit).toMatchObject({ status: 'submitted', editMode: 'read_only', currentRevision: 1, submittedRevision: 1, submittedContentHash: revision.contentHash });

    // A further proposal is rejected by the lock (backend-authoritative)
    // and no revision is created.
    const blocked = app.documents.settleAndStageDocumentOperations({
      runId: run.id, delegateId: delegate.id, documentId, opportunityId: 'opp_3', rationale: 'Try to amend.',
      operations: [add('c2', null, 'Unwanted clause.')], context: 'document_consolidation', isSponsor: true,
    });
    commitDirect(store, run.id, 'document_consolidation', 'document_consolidation', blocked.events, blocked.effects);
    expect(blocked.effects.documentOperationResults![0]!.status).toBe('rejected');
    expect(blocked.effects.documentOperationResults![0]!.rejectionCode).toBe('document_not_editable');
    expect(app.documents.get(run.id, documentId)!.currentRevision).toBe(1);
    const rejectedEvent = store.events(run.id).find((item) => item.type === 'document.operation_rejected');
    expect(rejectedEvent?.content).toContain('not editable');
    expect(store.events(run.id, 'public').find((item) => item.type === 'document.operation_rejected')).toBeUndefined();
    store.close();
  });

  it('freezes an approved draft resolution', async () => {
    const { store, app, run } = await setup('approve-seed');
    const documentId = await createWorkingPaper(app, run.id);
    const delegate = store.delegates(run.id)[0]!;
    const revision = app.documents.listRevisions(run.id, documentId).find((item) => item.revision === 0)!;
    const submitted = app.documents.submitDocument({ runId: run.id, documentId, delegateId: delegate.id, opportunityId: 'opp_1', submittedRevision: 0, contentHash: revision.contentHash });
    commitDirect(store, run.id, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);

    const approved = app.documents.reviewDraftResolution({ runId: run.id, delegateId: delegate.id, action: 'approve_draft_resolution', documentId, expectedRevision: 0, assignedSymbol: 'A/RES/2026/1' });
    commitDirect(store, run.id, 'document.approved', 'document.approved', approved.events, approved.effects);

    const view = app.documents.get(run.id, documentId)!;
    expect(view).toMatchObject({ status: 'approved', editMode: 'frozen', documentType: 'draft_resolution', currentRevision: 0, submittedRevision: 0 });
    const row = store.db.prepare('SELECT assigned_symbol,approved_step_id FROM committee_documents WHERE id=?').get(documentId) as { assigned_symbol: string | null; approved_step_id: string | null };
    expect(row.assigned_symbol).toBe('A/RES/2026/1');
    expect(row.approved_step_id).not.toBeNull();

    const blocked = app.documents.settleAndStageDocumentOperations({
      runId: run.id, delegateId: delegate.id, documentId, opportunityId: 'opp_2', rationale: 'Try to amend the frozen text.',
      operations: [add('c1', null, 'No.')], context: 'document_consolidation', isSponsor: true,
    });
    expect(blocked.effects.documentOperationResults![0]!.rejectionCode).toBe('document_not_editable');
    // The working paper was committee-scope at creation; approval promotes
    // the type, not the scope — its approval event stays off the public stream.
    const approvedEvent = store.events(run.id).find((item) => item.type === 'document.approved');
    expect(approvedEvent?.content).toContain('A/RES/2026/1');
    expect(store.events(run.id, 'public').find((item) => item.type === 'document.approved')).toBeUndefined();
    store.close();
  });

  it('preserves the prior submission when a rejection is recorded', async () => {
    const { store, app, run } = await setup('reject-seed');
    const documentId = await createWorkingPaper(app, run.id);
    const delegate = store.delegates(run.id)[0]!;
    const revision = app.documents.listRevisions(run.id, documentId).find((item) => item.revision === 0)!;
    const submitted = app.documents.submitDocument({ runId: run.id, documentId, delegateId: delegate.id, opportunityId: 'opp_1', submittedRevision: 0, contentHash: revision.contentHash });
    commitDirect(store, run.id, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);

    const rejected = app.documents.reviewDraftResolution({ runId: run.id, delegateId: delegate.id, action: 'reject_draft_resolution', documentId, expectedRevision: 0, rejectionCode: 'content_insufficient', summary: 'Missing operative clause.', revisable: false });
    commitDirect(store, run.id, 'document.rejected', 'document.rejected', rejected.events, rejected.effects);

    const view = app.documents.get(run.id, documentId)!;
    expect(view).toMatchObject({ status: 'rejected', editMode: 'read_only', submittedRevision: 0, submittedContentHash: revision.contentHash, rejectionCode: 'content_insufficient', rejectionSummary: 'Missing operative clause.' });

    // A revisable rejection reopens drafting but keeps the frozen candidate.
    const second = app.documents.reviewDraftResolution({ runId: run.id, delegateId: delegate.id, action: 'reject_draft_resolution', documentId, expectedRevision: 0, rejectionCode: 'spelling', summary: 'Polish the text.', revisable: true });
    commitDirect(store, run.id, 'document.rejected', 'document.rejected', second.events, second.effects);
    const reopened = app.documents.get(run.id, documentId)!;
    expect(reopened).toMatchObject({ status: 'active', editMode: 'editable', submittedRevision: 0, submittedContentHash: revision.contentHash, rejectionCode: 'spelling' });
    store.close();
  });

  it('hides private documents from the committee public-record projection and the roster', async () => {
    const { store, app, run } = await setup('visibility-seed');
    const delegates = store.delegates(run.id);
    const owner = delegates[0]!;
    const other = delegates[1]!;
    const paper = app.documents.createDocument({ runId: run.id, delegateId: owner.id, documentType: 'position_paper', title: 'Position of China', topic: 'Transparency', context: 'preparation' });
    commitDirect(store, run.id, 'document.created', 'document.created', paper.events, paper.effects);
    const working = app.documents.createDocument({ runId: run.id, delegateId: owner.id, documentType: 'working_paper', title: 'Joint working paper', topic: 'Verification', context: 'preparation' });
    commitDirect(store, run.id, 'document.created', 'document.created', working.events, working.effects);

    // §14: operator sees everything; there is no spectator projection.
    const operatorView = app.documents.listVisible(run.id, null, true);
    expect(operatorView).toHaveLength(2);
    expect(app.listDocuments(run.id, 'operator_audit').map((document) => document.documentType).sort()).toEqual(['position_paper', 'working_paper']);
    // The owner sees their private paper; a non-owner delegate does not.
    expect(app.documents.listVisible(run.id, owner.id, false).map((document) => document.documentType).sort()).toEqual(['position_paper', 'working_paper']);
    expect(app.documents.listVisible(run.id, other.id, false).map((document) => document.documentType)).toEqual(['working_paper']);
    store.close();
  });

  it('reconstructs the revision history from the export fixture', async () => {
    const { store, app, run } = await setup('export-seed');
    const documentId = await createWorkingPaper(app, run.id);
    const delegate = store.delegates(run.id)[0]!;
    const proposal = app.documents.settleAndStageDocumentOperations({
      runId: run.id, delegateId: delegate.id, documentId, opportunityId: 'opp_1', rationale: 'Draft.',
      operations: [add('c1', null, 'Requests verification.')], context: 'document_consolidation', isSponsor: true,
    });
    commitDirect(store, run.id, 'document_consolidation', 'document_consolidation', proposal.events, proposal.effects);
    const second = app.documents.settleAndStageDocumentOperations({
      runId: run.id, delegateId: delegate.id, documentId, opportunityId: 'opp_2', rationale: 'Revise.',
      operations: [edit('c1', 'Demands verification.', 1)], context: 'document_consolidation', isSponsor: true,
    });
    commitDirect(store, run.id, 'document_consolidation', 'document_consolidation', second.events, second.effects);

    // The export fixture exposes the same rows the audit export ships.
    const documents = store.tableRows(run.id, 'committeeDocuments') as Array<{ id: string }>;
    expect(documents.map((row) => row.id)).toContain(documentId);
    const revisions = store.tableRows(run.id, 'committeeDocumentRevisions') as Array<{ document_id: string; revision: number; content_json: string; content_hash: string; committed_step_id: string }>;
    const operations = store.tableRows(run.id, 'committeeDocumentOperations') as Array<{ document_id: string; operation_json: string; status: string; committed_step_id: string }>;
    const docRevisions = revisions.filter((row) => row.document_id === documentId);
    expect(docRevisions.map((row) => row.revision)).toEqual([0, 1, 2]);

    // Reconstruct: start at revision 0 and apply each committed operation
    // grouped by its committed step; every step must reproduce the revision.
    const base = JSON.parse(docRevisions[0]!.content_json) as Parameters<typeof applyOperations>[0];
    let reconstructed = base;
    for (const revision of docRevisions.slice(1)) {
      const stepOps = operations
        .filter((row) => row.document_id === documentId && row.committed_step_id === revision.committed_step_id && row.status === 'committed')
        .map((row) => JSON.parse(row.operation_json) as Parameters<typeof applyOperations>[1][number]);
      const applied = applyOperations(reconstructed, stepOps);
      const expected = JSON.parse(revision.content_json);
      expect(canonicalEqual(applied.content, expected)).toBe(true);
      expect(sha256Canonical(applied.content)).toBe(revision.content_hash);
      reconstructed = applied.content;
    }
    store.close();
  });

  it('a rejected operation never suppresses a later identical proposal; an accepted one does', async () => {
    const { store, app, run } = await setup('dup-accepted-only-seed');
    const documentId = await createWorkingPaper(app, run.id);
    const delegate = store.delegates(run.id)[0]!;
    const repo = new SqliteDocumentRepository(store.db);
    const revision = app.documents.listRevisions(run.id, documentId).find((item) => item.revision === 0)!;
    const submitted = app.documents.submitDocument({ runId: run.id, documentId, delegateId: delegate.id, opportunityId: 'opp_1', submittedRevision: 0, contentHash: revision.contentHash });
    commitDirect(store, run.id, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);

    // The read_only lock rejects the proposal authoritatively; the rejected
    // ruling row commits at base revision 0.
    const blocked = app.documents.settleAndStageDocumentOperations({
      runId: run.id, delegateId: delegate.id, documentId, opportunityId: 'opp_2', rationale: 'Draft the clause.',
      operations: [add('c1', null, 'Calls for transparency.')], context: 'document_consolidation', isSponsor: true,
    });
    const op = blocked.effects.documentOperationResults![0]!;
    expect(op.status).toBe('rejected');
    commitDirect(store, run.id, 'document_consolidation', 'document_consolidation', blocked.events, blocked.effects);
    const ruling = store.db.prepare('SELECT status,record_state,base_document_revision FROM committee_document_operations WHERE id=?').get(op.id) as { status: string; record_state: string; base_document_revision: number };
    expect(ruling).toMatchObject({ status: 'rejected', record_state: 'committed', base_document_revision: 0 });
    // A committed REJECTED ruling is not a resolved duplicate.
    expect(repo.hasResolvedDuplicate(run.id, documentId, delegate.id, op.operationHash, 0)).toBe(false);

    // A revisable rejection reopens drafting at the SAME base revision.
    const reopened = app.documents.reviewDraftResolution({ runId: run.id, delegateId: delegate.id, action: 'reject_draft_resolution', documentId, expectedRevision: 0, rejectionCode: 'spelling', summary: 'Polish the text.', revisable: true });
    commitDirect(store, run.id, 'document.rejected', 'document.rejected', reopened.events, reopened.effects);
    expect(app.documents.get(run.id, documentId)!).toMatchObject({ status: 'active', editMode: 'editable', currentRevision: 0 });

    // The identical proposal is now ACCEPTED — the rejected ruling did not
    // authoritatively suppress it.
    const retry = app.documents.settleAndStageDocumentOperations({
      runId: run.id, delegateId: delegate.id, documentId, opportunityId: 'opp_3', rationale: 'Draft the clause.',
      operations: [add('c1', null, 'Calls for transparency.')], context: 'document_consolidation', isSponsor: true,
    });
    expect(retry.effects.documentOperationResults![0]!.status).toBe('committed');
    expect(retry.effects.documentOperationResults![0]!.operationHash).toBe(op.operationHash);
    commitDirect(store, run.id, 'document_consolidation', 'document_consolidation', retry.events, retry.effects);
    expect(app.documents.get(run.id, documentId)!.currentRevision).toBe(1);
    // Once the identical operation is ACCEPTED AND COMMITTED, it becomes a
    // resolved duplicate for any further identical proposal at that base
    // revision.
    expect(repo.hasResolvedDuplicate(run.id, documentId, delegate.id, op.operationHash, 0)).toBe(true);
    store.close();
  });
});
