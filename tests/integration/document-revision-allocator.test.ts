/**
 * v2 Task 1 — durable document revision allocator.
 *
 * Test A — divergence after rollback: revisions allocated on branch A are
 * never reused on branch B; B's next edit gets revision > 5 with
 * parentRevision = 3 (the checkpoint head), and branch A's head stays at 5.
 *
 * Test B — two SQLite connections interleave reservations for the same
 * document without duplicate revision numbers.
 *
 * Test C — restart: reservations survive close/reopen and always exceed
 * every persisted historical revision, even if the sequence row is lost.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteDocumentRepository, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';

async function setup(seed: string, dbPath?: string) {
  const root = mkdtempSync(join(tmpdir(), 'mun-doc-rev-'));
  const store = new HarnessDatabase(dbPath ?? join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
    pollIntervalMs: 0,
    engineFactory: () => new SimulationEngine(store, new DeterministicMockAdapter('happy_path')),
  });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed });
  return { store, app, runId: run.id, dbPath: dbPath ?? join(root, 'db.sqlite') };
}

function commitEffects(store: HarnessDatabase, runId: string, type: string, events: unknown[], effects: unknown): string {
  const run = store.getRun(runId)!;
  const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
  const attemptId = `sat_${runHash}_${String(run.stepSeq + 1).padStart(10, '0')}_e1_r1`;
  const owner = `worker-${runHash}`;
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: new Date().toISOString() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  try {
    store.insertAttempt(attemptId, runId, null, run.stepSeq + 1, run.phase, type, 'running', owner, acquired.epoch, 0, null, new Date().toISOString(), null, null);
    store.setActiveAttempt(runId, attemptId, owner);
    store.commitStep(runId, type, type, { phase: run.phase, state: store.state(runId), events: events as never[], effects: effects as never, attempt: { id: attemptId } });
  } finally {
    leases.release(runId, owner, acquired.epoch);
  }
  return `${runId}_step_${String(store.getRun(runId)!.stepSeq).padStart(6, '0')}`;
}

function speechStep(store: HarnessDatabase, runId: string, delegateId: string, marker: string, times: number): string {
  return commitEffects(store, runId, 'speech.delivered',
    Array.from({ length: times }, () => ({ visibility: 'public', type: 'speech.delivered', actorId: delegateId, content: marker, payload: {} })),
    { speakingCountIncrements: Array.from({ length: times }, () => delegateId) });
}

function commitRevision(store: HarnessDatabase, runId: string, docId: string, revision: number, parentRevision: number): string {
  return commitEffects(store, runId, 'speech.delivered', [], {
    documentRevisionCreates: [{
      id: `${docId}_r${String(revision).padStart(8, '0')}`,
      documentId: docId,
      revision,
      parentRevision,
      content: { clauses: [{ text: `rev ${revision}` }] },
      contentHash: createHash('sha256').update(`rev ${revision}`).digest('hex'),
      settlementCycle: null,
    }],
  });
}

function rollbackTo(store: HarnessDatabase, app: HarnessApplication, runId: string, checkpointId: string): void {
  const current = app.getRun(runId);
  const scheduledInstance = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
  store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
  app.rollbackJourney(runId, checkpointId, {
    expectedStepSeq: current.stepSeq,
    expectedPhase: current.phase,
    expectedActiveBranchId: store.timelines.activeBranch(runId)!.id,
    expectedScheduledSessionInstanceId: scheduledInstance,
  });
}

describe('v2 Task 1: durable document revision allocator', () => {
  it('Test A: revisions never reused after rollback; parent encodes ancestry; abandoned head untouched', async () => {
    const { store, app, runId } = await setup('doc-rev-a');
    const delegateA = store.delegates(runId)[0]!;

    speechStep(store, runId, delegateA.id, 'PRE', 2);

    // Create the document BEFORE the checkpoint (rev 0 bootstrap), then
    // commit revisions 1..3 on branch A — head A = 3.
    const docId = `${runId}_doc_draft_000001`;
    commitEffects(store, runId, 'speech.delivered', [], {
      documentCreates: [{
        id: docId, runId, documentType: 'draft_resolution', status: 'draft', editMode: 'editable',
        title: 'Doc X', topic: 'T', ownerDelegateId: delegateA.id, primaryRoomId: null,
        createdByDelegateId: delegateA.id, visibilityScope: 'committee', workflowKind: 'standard',
        content: { clauses: [] },
      }],
      documentRoleChanges: [{ action: 'add', documentId: docId, delegateId: delegateA.id, role: 'sponsor' }],
    });
    commitRevision(store, runId, docId, 1, 0);
    commitRevision(store, runId, docId, 2, 1);
    commitRevision(store, runId, docId, 3, 2);

    // Advance until a preparation checkpoint captures head = 3.
    let guard = 0;
    while ((store.db.prepare("SELECT COUNT(*) AS n FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation'").get(runId) as { n: number }).n === 0) {
      if (++guard > 40) throw new Error('Preparation checkpoint never appeared.');
      await app.advanceOneStep(runId);
    }
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string } | undefined;
    expect(checkpoint).toBeDefined();
    if (!checkpoint) return;

    // Branch A future: reserve + commit revisions 4 and 5.
    const repo = new SqliteDocumentRepository(store.db);
    expect(repo.reserveDocumentRevision(docId)).toBe(4);
    expect(repo.reserveDocumentRevision(docId)).toBe(5);
    commitRevision(store, runId, docId, 4, 3);
    commitRevision(store, runId, docId, 5, 4);
    const headA = store.db.prepare('SELECT current_revision AS r FROM committee_document_branch_heads WHERE run_id=? AND document_id=?').get(runId, docId) as { r: number };
    expect(headA.r).toBe(5);

    // Rollback to C -> branch B. B inherits head = 3 from the checkpoint.
    rollbackTo(store, app, runId, checkpoint.id);
    const branchB = store.timelines.activeBranch(runId)!;
    const headB = store.db.prepare('SELECT current_revision AS r FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?').get(runId, branchB.id, docId) as { r: number } | undefined;
    expect(headB).toBeDefined();
    if (!headB) return;
    expect(headB.r).toBe(3);

    // Branch B next edit: identity > 5 (never 4 again), parent = 3.
    expect(repo.reserveDocumentRevision(docId)).toBe(6);
    commitRevision(store, runId, docId, 6, 3);
    const headB2 = store.db.prepare('SELECT current_revision AS r FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?').get(runId, branchB.id, docId) as { r: number };
    expect(headB2.r).toBe(6);

    // Branch A head untouched; every revision identity persisted exactly once.
    const headA2 = store.db.prepare('SELECT current_revision AS r FROM committee_document_branch_heads WHERE run_id=? AND document_id=?').get(runId, docId) as { r: number };
    expect(headA2.r).toBe(5);
    const revisions = store.db.prepare('SELECT revision, parent_revision AS parent FROM committee_document_revisions WHERE document_id=? ORDER BY revision').all(docId) as Array<{ revision: number; parent: number | null }>;
    expect(revisions.map((row) => row.revision)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(revisions.find((row) => row.revision === 6)!.parent).toBe(3);
    store.close();
  });

  it('Test B: two SQLite connections interleave reservations without duplicates', async () => {
    const { store, runId, dbPath } = await setup('doc-rev-b');
    const delegateA = store.delegates(runId)[0]!;
    speechStep(store, runId, delegateA.id, 'PRE', 1);
    const docId = `${runId}_doc_draft_000001`;
    commitEffects(store, runId, 'speech.delivered', [], {
      documentCreates: [{
        id: docId, runId, documentType: 'draft_resolution', status: 'draft', editMode: 'editable',
        title: 'Doc X', topic: 'T', ownerDelegateId: delegateA.id, primaryRoomId: null,
        createdByDelegateId: delegateA.id, visibilityScope: 'committee', workflowKind: 'standard',
        content: { clauses: [] },
      }],
    });
    store.close();

    // Two independent connections to the SAME file, interleaved.
    const first = new SqliteDocumentRepository(new HarnessDatabase(dbPath).db);
    const second = new SqliteDocumentRepository(new HarnessDatabase(dbPath).db);
    const a: number[] = [];
    const b: number[] = [];
    for (let index = 0; index < 5; index += 1) {
      a.push(first.reserveDocumentRevision(docId));
      b.push(second.reserveDocumentRevision(docId));
    }
    const all = [...a, ...b];
    // The document's bootstrap revision 0 persisted, so the sequence starts
    // at 1: ten reservations cover 1..10, all distinct.
    expect(new Set(all).size).toBe(10);
    expect(Math.max(...all)).toBe(10);
    store.close();
  });

  it('Test C: restart — reservations survive close/reopen and exceed every persisted revision', async () => {
    const { store, runId, dbPath } = await setup('doc-rev-c');
    const delegateA = store.delegates(runId)[0]!;
    speechStep(store, runId, delegateA.id, 'PRE', 1);
    const docId = `${runId}_doc_draft_000001`;
    commitEffects(store, runId, 'speech.delivered', [], {
      documentCreates: [{
        id: docId, runId, documentType: 'draft_resolution', status: 'draft', editMode: 'editable',
        title: 'Doc X', topic: 'T', ownerDelegateId: delegateA.id, primaryRoomId: null,
        createdByDelegateId: delegateA.id, visibilityScope: 'committee', workflowKind: 'standard',
        content: { clauses: [] },
      }],
    });
    const repo = new SqliteDocumentRepository(store.db);
    expect(repo.reserveDocumentRevision(docId)).toBe(1);
    commitRevision(store, runId, docId, 1, 0);
    expect(repo.reserveDocumentRevision(docId)).toBe(2);
    commitRevision(store, runId, docId, 2, 1);
    store.close();

    // Reopen: the sequence row persisted — next reservation is 3.
    const reopened = new HarnessDatabase(dbPath);
    const repo2 = new SqliteDocumentRepository(reopened.db);
    expect(repo2.reserveDocumentRevision(docId)).toBe(3);
    expect(repo2.reserveDocumentRevision(docId)).toBe(4);

    // Even if the sequence row is LOST, bootstrap from persisted history
    // never trails: MAX(revision)=2 -> next reservation 3.
    reopened.db.prepare('DELETE FROM document_revision_sequences WHERE document_id=?').run(docId);
    expect(repo2.reserveDocumentRevision(docId)).toBe(3);
    reopened.close();
  });
});
