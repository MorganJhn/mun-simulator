/**
 * v2 Task 2 — one authoritative active document-head API.
 *
 * activeDocumentHead / documentHeadOnBranch / activeDocumentRoleDelegateIds
 * are the ONLY live document-state reads: presence is proven by the head
 * row's identity (a LEFT JOIN yields NULL, never a fake head), each branch
 * answers its own state, and a document created only in abandoned future
 * has NO active head (fail closed — no mirror fabrication).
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
  const root = mkdtempSync(join(tmpdir(), 'mun-doc-head-api-'));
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

describe('v2 Task 2: authoritative active document-head API', () => {
  it('each branch answers its own head and roles; abandoned-future state never leaks to the active branch', async () => {
    const { store, app, runId } = await setup('doc-head-api');
    const delegates = store.delegates(runId);
    const delegateA = delegates[0]!;
    const delegateB = delegates[1]!;
    const repo = new SqliteDocumentRepository(store.db);
    speechStep(store, runId, delegateA.id, 'PRE', 2);

    // Doc X exists at the checkpoint with A as sponsor.
    const docId = `${runId}_doc_draft_000001`;
    createDoc(store, runId, docId, delegateA.id);
    commitEffects(store, runId, 'speech.delivered', [], {
      documentRoleChanges: [
        { action: 'add', documentId: docId, delegateId: delegateA.id, role: 'sponsor' },
        { action: 'add', documentId: docId, delegateId: delegateB.id, role: 'signatory' },
      ],
    });

    let guard = 0;
    while ((store.db.prepare("SELECT COUNT(*) AS n FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation'").get(runId) as { n: number }).n === 0) {
      if (++guard > 40) throw new Error('Preparation checkpoint never appeared.');
      await app.advanceOneStep(runId);
    }
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string } | undefined;
    expect(checkpoint).toBeDefined();
    if (!checkpoint) return;

    // Branch A future: doc X approved (draft -> submitted -> approved),
    // roles swapped; doc Y created (A-only).
    commitEffects(store, runId, 'speech.delivered', [], {
      documentStatusChanges: [{ documentId: docId, status: 'submitted', editMode: 'frozen' }],
      documentRoleChanges: [
        { action: 'remove', documentId: docId, delegateId: delegateA.id, role: 'sponsor' },
        { action: 'remove', documentId: docId, delegateId: delegateB.id, role: 'signatory' },
        { action: 'add', documentId: docId, delegateId: delegateB.id, role: 'sponsor' },
        { action: 'add', documentId: docId, delegateId: delegateA.id, role: 'signatory' },
      ],
    });
    commitEffects(store, runId, 'speech.delivered', [], {
      documentStatusChanges: [{ documentId: docId, status: 'approved', editMode: 'frozen' }],
    });
    const docY = `${runId}_doc_draft_000002`;
    createDoc(store, runId, docY, delegateA.id);
    const branchA = store.timelines.activeBranch(runId)!;

    // Rollback to C -> branch B.
    const current = app.getRun(runId);
    const scheduledInstance = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    app.rollbackJourney(runId, checkpoint.id, {
      expectedStepSeq: current.stepSeq,
      expectedPhase: current.phase,
      expectedActiveBranchId: branchA.id,
      expectedScheduledSessionInstanceId: scheduledInstance,
    });
    const branchB = store.timelines.activeBranch(runId)!;
    expect(branchB.id).not.toBe(branchA.id);

    // Active head = checkpoint state (draft/editable); branch A head keeps
    // its approved future; doc Y has NO head on B (fail closed, no mirror).
    const active = repo.activeDocumentHead(runId, docId);
    expect(active).toBeDefined();
    if (!active) return;
    expect(active.branchId).toBe(branchB.id);
    expect(active.status).toBe('draft');
    expect(active.editMode).toBe('editable');
    const headA = repo.documentHeadOnBranch(runId, branchA.id, docId);
    expect(headA).toBeDefined();
    if (!headA) return;
    expect(headA.status).toBe('approved');
    expect(headA.branchId).toBe(branchA.id);
    expect(repo.activeDocumentHead(runId, docY)).toBeUndefined();

    // Active roles = checkpoint roles (A sponsor, B signatory); branch A
    // keeps its swapped roles.
    expect(repo.activeDocumentRoleDelegateIds(runId, docId, 'sponsor')).toEqual([delegateA.id]);
    expect(repo.activeDocumentRoleDelegateIds(runId, docId, 'signatory')).toEqual([delegateB.id]);
    const rolesA = store.db.prepare('SELECT delegate_id AS delegateId, role FROM committee_document_branch_roles WHERE run_id=? AND branch_id=? AND document_id=? ORDER BY role, delegate_id').all(runId, branchA.id, docId) as Array<{ delegateId: string; role: string }>;
    expect(rolesA.map((row) => `${row.role}:${row.delegateId}`)).toContain(`sponsor:${delegateB.id}`);
    expect(rolesA.map((row) => `${row.role}:${row.delegateId}`)).toContain(`signatory:${delegateA.id}`);

    // v2 Task 3: mutation preconditions read the ACTIVE BRANCH HEAD, never
    // the mirror. The mirror still shows branch A's approved future, but
    // branch-B commits validate against B's head (revision 0) — a skipped
    // identity is legal (parent must equal the head), and a parent taken
    // from branch A's future is rejected.
    const mirrorRev = store.db.prepare('SELECT current_revision AS r FROM committee_documents WHERE id=?').get(docId) as { r: number };
    expect(mirrorRev.r).toBe(0); // no revisions were committed in this scenario
    commitEffects(store, runId, 'speech.delivered', [], {
      documentRevisionCreates: [{
        id: `${docId}_r${String(1).padStart(8, '0')}`, documentId: docId, revision: 1, parentRevision: 0,
        content: { clauses: [{ text: 'B rev 1' }] }, contentHash: 'h1', settlementCycle: null,
      }],
    });
    // Identity may skip ahead of head+1; the parent is what encodes ancestry.
    commitEffects(store, runId, 'speech.delivered', [], {
      documentRevisionCreates: [{
        id: `${docId}_r${String(7).padStart(8, '0')}`, documentId: docId, revision: 7, parentRevision: 1,
        content: { clauses: [{ text: 'B rev 7' }] }, contentHash: 'h7', settlementCycle: null,
      }],
    });
    expect(() => commitEffects(store, runId, 'speech.delivered', [], {
      documentRevisionCreates: [{
        id: `${docId}_r${String(8).padStart(8, '0')}`, documentId: docId, revision: 8, parentRevision: 5,
        content: { clauses: [{ text: 'phantom parent' }] }, contentHash: 'h8', settlementCycle: null,
      }],
    })).toThrow(/parent 5/);
    expect(repo.activeDocumentHead(runId, docId)!.currentRevision).toBe(7);
    store.close();
  });

  it('v2 Task 4: live eligibility/caps/roles read the active branch, never the abandoned future', async () => {
    const { store, app, runId } = await setup('t4-read-authority');
    const delegates = store.delegates(runId);
    const delegateA = delegates[0]!;
    const repo = new SqliteDocumentRepository(store.db);

    // Docs exist at the checkpoint (inherited by rollback).
    const xId = `${runId}_doc_draft_000001`;
    createDoc(store, runId, xId, delegateA.id);
    createDoc(store, runId, `${runId}_doc_draft_000002`, delegateA.id);
    createDoc(store, runId, `${runId}_doc_draft_000003`, delegateA.id);
    speechStep(store, runId, delegateA.id, 'PRE', 2);

    let guard = 0;
    while ((store.db.prepare("SELECT COUNT(*) AS n FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation'").get(runId) as { n: number }).n === 0) {
      if (++guard > 40) throw new Error('Preparation checkpoint never appeared.');
      await app.advanceOneStep(runId);
    }
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string } | undefined;
    expect(checkpoint).toBeDefined();
    if (!checkpoint) return;

    // Branch A future: X approved + symbol assigned; two more active drafts.
    commitEffects(store, runId, 'speech.delivered', [], {
      documentStatusChanges: [{ documentId: xId, status: 'submitted', editMode: 'frozen' }],
    });
    commitEffects(store, runId, 'speech.delivered', [], {
      documentStatusChanges: [{ documentId: xId, status: 'approved', editMode: 'frozen', assignedSymbol: 'A-7' }],
    });
    createDoc(store, runId, `${runId}_doc_draft_000004`, delegateA.id);
    createDoc(store, runId, `${runId}_doc_draft_000005`, delegateA.id);
    const branchA = store.timelines.activeBranch(runId)!;

    // Rollback to C -> branch B.
    const current = app.getRun(runId);
    const scheduledInstance = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    app.rollbackJourney(runId, checkpoint.id, {
      expectedStepSeq: current.stepSeq,
      expectedPhase: current.phase,
      expectedActiveBranchId: branchA.id,
      expectedScheduledSessionInstanceId: scheduledInstance,
    });
    const branchB = store.timelines.activeBranch(runId)!;
    expect(branchB.id).not.toBe(branchA.id);
    speechStep(store, runId, delegateA.id, 'POST_B', 1);

    // §6.2: approved-eligibility comes from B heads — X is NOT approved on B.
    expect(repo.listApprovedDraftResolutionIds(runId)).toEqual([]);
    // §6.4: voting-slate eligibility resolves the B head.
    expect(store.timelines.documentEligibility(runId, xId)).toEqual({ status: 'draft', documentType: 'draft_resolution' });
    // §6.1: the live view carries B's head state — never A's symbol.
    const liveX = repo.get(runId, xId)!;
    expect(liveX.status).toBe('draft');
    expect(liveX.assignedSymbol).toBeNull();
    expect(liveX.approvedStepId).toBeNull();
    // §6.3: live roles = B roles (none yet on X); audit API still shows the
    // abandoned-future role set from the mirror.
    expect(repo.roleDelegateIds(runId, xId, 'sponsor')).toEqual([]);
    commitEffects(store, runId, 'speech.delivered', [], {
      documentRoleChanges: [{ action: 'add', documentId: xId, delegateId: delegateA.id, role: 'sponsor' }],
    });
    expect(repo.roleDelegateIds(runId, xId, 'sponsor')).toEqual([delegateA.id]);
    // §6.5: the active draft cap counts only ACTIVE-LINEAGE drafts with
    // non-terminal heads — the abandoned A drafts are invisible.
    const activeDrafts = repo.listVisible({ runId, viewerDelegateId: null, operator: true })
      .filter((item) => item.documentType === 'draft_resolution' && !['rejected', 'withdrawn', 'superseded'].includes(item.status))
      .map((item) => item.id);
    expect(activeDrafts).toContain(xId);
    expect(activeDrafts).not.toContain(`${runId}_doc_draft_000004`);
    expect(activeDrafts).not.toContain(`${runId}_doc_draft_000005`);
    // A's head state is preserved, not rewritten.
    const headA = store.db.prepare('SELECT status, assigned_symbol AS symbol FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?').get(runId, branchA.id, xId) as { status: string; symbol: string | null };
    expect(headA.status).toBe('approved');
    expect(headA.symbol).toBe('A-7');
    store.close();
  });
});
