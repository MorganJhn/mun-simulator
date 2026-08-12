/**
 * v2 Task 5 (mandatory) — inherited-document fork regression (§7).
 *
 * The full failure class end to end: a draft that exists at a checkpoint is
 * forked into an abandoned branch A future (revisions, roles, approval,
 * symbol) and a live branch B. B inherits ONLY the checkpoint state, its
 * next revision identity is globally allocated (> 5, parent 3), all B
 * workflow transitions succeed despite A's mirror values, and A's head and
 * revisions are never rewritten by rollback or by B's mutations.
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

async function setup(seed: string) {
  const root = mkdtempSync(join(tmpdir(), 'mun-doc-diverge-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
    pollIntervalMs: 0,
    engineFactory: () => new SimulationEngine(store, new DeterministicMockAdapter('happy_path')),
  });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed });
  return { store, app, runId: run.id };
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

function createDoc(store: HarnessDatabase, runId: string, docId: string, delegateId: string): string {
  return commitEffects(store, runId, 'speech.delivered', [], {
    documentCreates: [{
      id: docId, runId, documentType: 'draft_resolution', status: 'draft', editMode: 'editable',
      title: 'Doc X', topic: 'T', ownerDelegateId: delegateId, primaryRoomId: null,
      createdByDelegateId: delegateId, visibilityScope: 'committee', workflowKind: 'standard',
      content: { clauses: [] },
    }],
  });
}

function commitRevision(store: HarnessDatabase, runId: string, docId: string, revision: number, parentRevision: number | null, text: string): void {
  commitEffects(store, runId, 'speech.delivered', [], {
    documentRevisionCreates: [{
      id: `${docId}_r${String(revision).padStart(8, '0')}`, documentId: docId, revision, parentRevision,
      content: { clauses: [{ text }] }, contentHash: `hash-${revision}`, settlementCycle: null,
    }],
  });
}

async function reachPreparationCheckpoint(app: HarnessApplication, store: HarnessDatabase, runId: string): Promise<string> {
  let guard = 0;
  while ((store.db.prepare("SELECT COUNT(*) AS n FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation'").get(runId) as { n: number }).n === 0) {
    if (++guard > 40) throw new Error('Preparation checkpoint never appeared.');
    await app.advanceOneStep(runId);
  }
  const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string };
  return checkpoint.id;
}

describe('v2 Task 5: inherited documents diverge correctly after rollback', () => {
  it('branch B inherits checkpoint state; revisions/roles/approval stay branch-local; A is never rewritten', async () => {
    const { store, app, runId } = await setup('doc-diverge');
    const delegates = store.delegates(runId);
    const delegateA = delegates[0]!;
    const delegateB = delegates[1]!;
    const repo = new SqliteDocumentRepository(store.db);
    const docId = `${runId}_doc_draft_000001`;

    // 1. Create draft X; A sponsor, B signatory; revisions through rev 3.
    createDoc(store, runId, docId, delegateA.id);
    commitEffects(store, runId, 'speech.delivered', [], {
      documentRoleChanges: [
        { action: 'add', documentId: docId, delegateId: delegateA.id, role: 'sponsor' },
        { action: 'add', documentId: docId, delegateId: delegateB.id, role: 'signatory' },
      ],
    });
    for (let revision = 1; revision <= 3; revision += 1) commitRevision(store, runId, docId, revision, revision - 1, `rev ${revision}`);

    // 2. Checkpoint C.
    const checkpointId = await reachPreparationCheckpoint(app, store, runId);
    const headAtCheckpoint = repo.activeDocumentHead(runId, docId)!;
    expect(headAtCheckpoint.currentRevision).toBe(3);

    // 3. Branch A future: rev 4 + 5, roles swapped, submitted, approved, symbol.
    const branchA = store.timelines.activeBranch(runId)!;
    commitRevision(store, runId, docId, 4, 3, 'rev 4');
    commitRevision(store, runId, docId, 5, 4, 'rev 5');
    commitEffects(store, runId, 'speech.delivered', [], {
      documentRoleChanges: [
        { action: 'remove', documentId: docId, delegateId: delegateA.id, role: 'sponsor' },
        { action: 'remove', documentId: docId, delegateId: delegateB.id, role: 'signatory' },
        { action: 'add', documentId: docId, delegateId: delegateB.id, role: 'sponsor' },
        { action: 'add', documentId: docId, delegateId: delegateA.id, role: 'signatory' },
      ],
    });
    commitEffects(store, runId, 'speech.delivered', [], {
      documentStatusChanges: [{ documentId: docId, status: 'submitted', editMode: 'frozen' }],
    });
    commitEffects(store, runId, 'speech.delivered', [], {
      documentStatusChanges: [{ documentId: docId, status: 'approved', editMode: 'frozen', assignedSymbol: 'A-7' }],
    });

    // 4. Rollback to C -> branch B.
    const current = app.getRun(runId);
    const scheduledInstance = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    app.rollbackJourney(runId, checkpointId, {
      expectedStepSeq: current.stepSeq,
      expectedPhase: current.phase,
      expectedActiveBranchId: branchA.id,
      expectedScheduledSessionInstanceId: scheduledInstance,
    });
    const branchB = store.timelines.activeBranch(runId)!;
    expect(branchB.id).not.toBe(branchA.id);

    // 5. Branch B inherits checkpoint state only.
    const headB = repo.activeDocumentHead(runId, docId)!;
    expect(headB.branchId).toBe(branchB.id);
    expect(headB.currentRevision).toBe(3);
    expect(headB.status).toBe('draft');
    expect(headB.editMode).toBe('editable');
    expect(headB.approvedStepId).toBeNull();
    expect(headB.assignedSymbol).toBeNull();
    expect(repo.activeDocumentRoleDelegateIds(runId, docId, 'sponsor')).toEqual([delegateA.id]);
    expect(repo.activeDocumentRoleDelegateIds(runId, docId, 'signatory')).toEqual([delegateB.id]);

    // 6. New operation on B: globally allocated revision > 5, parent 3.
    const next = repo.reserveDocumentRevision(docId);
    expect(next).toBeGreaterThan(5);
    expect(next).toBe(6);
    commitRevision(store, runId, docId, next, 3, 'rev 6 (branch B)');
    expect(repo.activeDocumentHead(runId, docId)!.currentRevision).toBe(6);
    expect(repo.documentHeadOnBranch(runId, branchA.id, docId)!.currentRevision).toBe(5);

    // 7. B changes roles, submits and approves — A's mirror values (approved/
    //    frozen/rev 5/B-as-sponsor) must not block or leak into B.
    commitEffects(store, runId, 'speech.delivered', [], {
      documentRoleChanges: [
        { action: 'remove', documentId: docId, delegateId: delegateA.id, role: 'sponsor' },
        { action: 'remove', documentId: docId, delegateId: delegateB.id, role: 'signatory' },
        { action: 'add', documentId: docId, delegateId: delegateB.id, role: 'sponsor' },
        { action: 'add', documentId: docId, delegateId: delegateA.id, role: 'signatory' },
      ],
    });
    commitEffects(store, runId, 'speech.delivered', [], {
      documentStatusChanges: [{ documentId: docId, status: 'submitted', editMode: 'frozen', submittedRevision: next, submittedContentHash: `hash-${next}` }],
    });
    commitEffects(store, runId, 'speech.delivered', [], {
      documentStatusChanges: [{ documentId: docId, status: 'approved', editMode: 'frozen', assignedSymbol: 'B-1' }],
    });
    const headB2 = repo.activeDocumentHead(runId, docId)!;
    expect(headB2.status).toBe('approved');
    expect(headB2.editMode).toBe('frozen');
    expect(headB2.assignedSymbol).toBe('B-1');
    expect(headB2.approvedStepId).not.toBeNull();
    expect(repo.activeDocumentRoleDelegateIds(runId, docId, 'sponsor')).toEqual([delegateB.id]);
    expect(repo.listApprovedDraftResolutionIds(runId)).toEqual([docId]);

    // 8. Audit: A's evidence is untouched — rev 5 exists with parent 4; A
    //    head still approved/A-7/rev 5; no rollback or B mutation rewrote it.
    const rev5 = store.db.prepare('SELECT parent_revision AS parentRevision FROM committee_document_revisions WHERE document_id=? AND revision=5').get(docId) as { parentRevision: number | null };
    expect(rev5.parentRevision).toBe(4);
    const rev6 = store.db.prepare('SELECT parent_revision AS parentRevision FROM committee_document_revisions WHERE document_id=? AND revision=6').get(docId) as { parentRevision: number | null };
    expect(rev6.parentRevision).toBe(3);
    const headA = repo.documentHeadOnBranch(runId, branchA.id, docId)!;
    expect(headA.status).toBe('approved');
    expect(headA.assignedSymbol).toBe('A-7');
    expect(headA.currentRevision).toBe(5);
    const rolesA = store.db.prepare('SELECT delegate_id AS delegateId, role FROM committee_document_branch_roles WHERE run_id=? AND branch_id=? AND document_id=? ORDER BY role').all(runId, branchA.id, docId) as Array<{ delegateId: string; role: string }>;
    expect(rolesA.map((row) => `${row.role}:${row.delegateId}`)).toEqual([`signatory:${delegateA.id}`, `sponsor:${delegateB.id}`]);
    store.close();
  });
});
