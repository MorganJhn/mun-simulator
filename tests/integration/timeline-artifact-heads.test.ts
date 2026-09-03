/**
 * §timeline-064 corrective Task 1: rollback aggregate restoration.
 *
 * Scenario A — non-zero speaking-count fork:
 *   A speaks 3x, B speaks 1x → checkpoint C → A speaks 2x, B speaks 3x
 *   → rollback C → branch B. Branch B must report exactly A=3, B=1;
 *   branch A audit must still report A=5, B=4; a further speech from B on
 *   branch B must yield 2, never 5.
 *
 * sessionCount: branch B procedural state must equal the checkpoint's
 * sessionCount (authoritative), NOT the historical committee-session row
 * count across all branches. Abandoned rows stay for audit.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteDocumentRepository, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication, TimelineView } from '../../packages/application/src/index.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';

async function setup(seed: string) {
  const root = mkdtempSync(join(tmpdir(), 'mun-artifact-heads-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
    pollIntervalMs: 0,
    engineFactory: () => new SimulationEngine(store, new DeterministicMockAdapter('happy_path')),
  });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed });
  return { store, app, runId: run.id };
}

/** Fenced direct commit of effects on the CURRENT branch (mirrors the
 * phase-handler commit path). Returns the new step id. */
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

describe('§timeline-064 Task 1: rollback restores checkpoint aggregates exactly', () => {
  it('Scenario A: non-zero speaking counts are inherited exactly (A=3,B=1) and branch A audit keeps (A=5,B=4)', async () => {
    const { store, app, runId } = await setup('artifact-rollback-a');
    const delegateA = store.delegates(runId)[0]!;
    const delegateB = store.delegates(runId)[1]!;
    const branchA = store.timelines.activeBranch(runId)!;

    // 1. Before the checkpoint: A speaks 3x, B speaks 1x.
    speechStep(store, runId, delegateA.id, 'PRE_A_1', 3);
    speechStep(store, runId, delegateB.id, 'PRE_B_1', 1);

    // 2. Advance until a preparation checkpoint exists (checkpoint C).
    let guard = 0;
    while ((store.db.prepare("SELECT COUNT(*) AS n FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation'").get(runId) as { n: number }).n === 0) {
      await app.advanceOneStep(runId);
      if (++guard > 40) throw new Error('Preparation checkpoint never appeared.');
    }
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string };

    // 3. After the checkpoint: A speaks 2x more, B speaks 3x more.
    speechStep(store, runId, delegateA.id, 'POST_A_2', 2);
    speechStep(store, runId, delegateB.id, 'POST_B_3', 3);

    // 4. Rollback C → branch B (quiescent paused run required).
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    const current = app.getRun(runId);
    const scheduledInstance = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
    app.rollbackJourney(runId, checkpoint.id, {
      expectedStepSeq: current.stepSeq,
      expectedPhase: current.phase,
      expectedActiveBranchId: branchA.id,
      expectedScheduledSessionInstanceId: scheduledInstance,
    });
    const branchB = store.timelines.activeBranch(runId)!;
    expect(branchB.id).not.toBe(branchA.id);

    // 5. Branch B (active): exactly A=3, B=1.
    const view = new TimelineView(store, new SqliteDocumentRepository(store.db));
    const countsB = new Map(view.active(runId).delegateStats().map((d) => [d.id, d.speakingCount]));
    expect(countsB.get(delegateA.id) ?? 0).toBe(3);
    expect(countsB.get(delegateB.id) ?? 0).toBe(1);

    // 6. Branch A audit: A=5, B=4.
    const countsA = new Map(store.timelines.speakingStats(runId, branchA.id).map((s: { delegateId: string; speakingCount: number }) => [s.delegateId, s.speakingCount]));
    expect(countsA.get(delegateA.id) ?? 0).toBe(5);
    expect(countsA.get(delegateB.id) ?? 0).toBe(4);

    // 7. One more speech from B on branch B → 2, never 5.
    speechStep(store, runId, delegateB.id, 'B_POSTROLLBACK', 1);
    const countsB2 = new Map(view.active(runId).delegateStats().map((d) => [d.id, d.speakingCount]));
    expect(countsB2.get(delegateB.id) ?? 0).toBe(2);
    store.close();
  });

  it('sessionCount on branch B equals the checkpoint value, never the historical committee-session row count', async () => {
    const { store, app, runId } = await setup('artifact-rollback-sess');
    const delegateA = store.delegates(runId)[0]!;
    const branchA = store.timelines.activeBranch(runId)!;
    speechStep(store, runId, delegateA.id, 'PRE_SESS_1', 1);

    // Checkpoint C: snapshot its procedural sessionCount.
    let guard = 0;
    while ((store.db.prepare("SELECT COUNT(*) AS n FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation'").get(runId) as { n: number }).n === 0) {
      await app.advanceOneStep(runId);
      if (++guard > 40) throw new Error('Preparation checkpoint never appeared.');
    }
    const checkpoint = store.db.prepare("SELECT id,state_json FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string; state_json: string };
    const checkpointSessionCount = (JSON.parse(checkpoint.state_json) as { sessionCount: number }).sessionCount;

    // Branch A future: open two more committee sessions (rows exist on A).
    const sessions = store.db.prepare('SELECT COUNT(*) AS n FROM committee_sessions WHERE run_id=?').get(runId) as { n: number };
    store.db.prepare("INSERT INTO committee_sessions(id,run_id,branch_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,suspended_phase,return_phase,config_json,final_state_json,opened_step_id,closed_step_id,created_at,completed_at) VALUES(?,?,?,'committee','completed','completed','t',0,0,'scheduled','preparation','preparation','{}',NULL,NULL,NULL,?,?)")
      .run(`cs_future_1_${runId}`, runId, branchA.id, new Date().toISOString(), new Date().toISOString());
    store.db.prepare("INSERT INTO committee_sessions(id,run_id,branch_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,suspended_phase,return_phase,config_json,final_state_json,opened_step_id,closed_step_id,created_at,completed_at) VALUES(?,?,?,'committee','completed','completed','t',0,0,'scheduled','preparation','preparation','{}',NULL,NULL,NULL,?,?)")
      .run(`cs_future_2_${runId}`, runId, branchA.id, new Date().toISOString(), new Date().toISOString());

    // Rollback requires a quiescent paused run.
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    const current = app.getRun(runId);
    const scheduledInstance = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
    app.rollbackJourney(runId, checkpoint.id, {
      expectedStepSeq: current.stepSeq,
      expectedPhase: current.phase,
      expectedActiveBranchId: branchA.id,
      expectedScheduledSessionInstanceId: scheduledInstance,
    });
    const branchB = store.timelines.activeBranch(runId)!;
    expect(branchB.id).not.toBe(branchA.id);

    // Branch B procedural state carries the checkpoint's sessionCount —
    // NOT the row count (which would be checkpoint + 2 future sessions).
    const stateB = store.state(runId) as { sessionCount: number };
    expect(stateB.sessionCount).toBe(checkpointSessionCount);
    expect(stateB.sessionCount).toBeLessThan(checkpointSessionCount + 2);
    // Historical rows still exist for audit.
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM committee_sessions WHERE run_id=?').get(runId) as { n: number }).toMatchObject({ n: sessions.n + 2 });
    store.close();
  });

  it('legacy checkpoints (no delegateStats artifact) reconstruct counts from immutable step effects', async () => {
    const { store, app, runId } = await setup('artifact-rollback-legacy');
    const delegateA = store.delegates(runId)[0]!;
    const delegateB = store.delegates(runId)[1]!;
    const branchA = store.timelines.activeBranch(runId)!;
    speechStep(store, runId, delegateA.id, 'LEG_A', 3);
    speechStep(store, runId, delegateB.id, 'LEG_B', 1);
    let guard = 0;
    while ((store.db.prepare("SELECT COUNT(*) AS n FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation'").get(runId) as { n: number }).n === 0) {
      await app.advanceOneStep(runId);
      if (++guard > 40) throw new Error('Preparation checkpoint never appeared.');
    }
    const checkpoint = store.db.prepare("SELECT id,step_seq AS stepSeq,manifest_json FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string; stepSeq: number; manifest_json: string };
    // Simulate a legacy checkpoint: strip the delegateStats artifact.
    const manifest = JSON.parse(checkpoint.manifest_json) as { artifactHeads: Record<string, unknown> };
    delete manifest.artifactHeads.delegateStats;
    store.db.prepare('UPDATE run_phase_checkpoints SET manifest_json=? WHERE id=?').run(JSON.stringify(manifest), checkpoint.id);
    speechStep(store, runId, delegateA.id, 'LEG_POST_A', 2);
    speechStep(store, runId, delegateB.id, 'LEG_POST_B', 3);
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    const current = app.getRun(runId);
    const scheduledInstance = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
    app.rollbackJourney(runId, checkpoint.id, {
      expectedStepSeq: current.stepSeq,
      expectedPhase: current.phase,
      expectedActiveBranchId: branchA.id,
      expectedScheduledSessionInstanceId: scheduledInstance,
    });
    const branchB = store.timelines.activeBranch(runId)!;
    expect(branchB.id).not.toBe(branchA.id);
    const view = new TimelineView(store, new SqliteDocumentRepository(store.db));
    const countsB = new Map(view.active(runId).delegateStats().map((d) => [d.id, d.speakingCount]));
    expect(countsB.get(delegateA.id) ?? 0).toBe(3);
    expect(countsB.get(delegateB.id) ?? 0).toBe(1);
    // Abandoned-future speech stays off B; audit keeps both futures.
    const countsA = new Map(store.timelines.speakingStats(runId, branchA.id).map((s: { delegateId: string; speakingCount: number }) => [s.delegateId, s.speakingCount]));
    expect(countsA.get(delegateA.id) ?? 0).toBe(5);
    expect(countsA.get(delegateB.id) ?? 0).toBe(4);
    store.close();
  });

  it('Scenario B: memory heads are branch-owned pointers — rollback never synthesizes a revision, branch B edits to a fresh revision', async () => {
    const { store, app, runId } = await setup('artifact-memory-b');
    const delegateA = store.delegates(runId)[0]!;
    const branchA = store.timelines.activeBranch(runId)!;

    // Rev 0..2 before the checkpoint ("C" is rev 2) — each write committed
    // with a step row (real flow: tool-executor writes during the step).
    for (const [text, seq] of [['A', 1], ['B', 2], ['C', 3]] as const) {
      store.saveMemory('notebook', runId, delegateA.id, text, 1, seq);
      commitEffects(store, runId, 'memory.saved', [], {});
    }
    let guard = 0;
    while ((store.db.prepare("SELECT COUNT(*) AS n FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation'").get(runId) as { n: number }).n === 0) {
      await app.advanceOneStep(runId);
      if (++guard > 40) throw new Error('Preparation checkpoint never appeared.');
    }
    const checkpoint = store.db.prepare("SELECT id,step_seq AS stepSeq FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string; stepSeq: number };
    const checkpointStep = checkpoint.stepSeq;
    // The checkpoint's notebook head is the authoritative rollback target —
    // capture its revision and content (preparation itself may have written
    // notes, so the head is whatever committed state the checkpoint saved).
    const checkpointHead = store.readMemory('notebook', runId, delegateA.id);
    const checkpointRevision = checkpointHead.revision;
    const checkpointContent = checkpointHead.content;

    // Branch A future: two fresh revisions after the checkpoint head.
    store.saveMemory('notebook', runId, delegateA.id, 'D', 1, checkpointStep + 1);
    store.saveMemory('notebook', runId, delegateA.id, 'E', 1, checkpointStep + 2);
    const revisionRowsBefore = (store.db.prepare('SELECT COUNT(*) AS n FROM notebook_revisions WHERE run_id=?').get(runId) as { n: number }).n;
    expect(store.readMemory('notebook', runId, delegateA.id).content).toBe('E');

    // Rollback C -> branch B.
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    const current = app.getRun(runId);
    const scheduledInstance = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
    app.rollbackJourney(runId, checkpoint.id, {
      expectedStepSeq: current.stepSeq,
      expectedPhase: current.phase,
      expectedActiveBranchId: branchA.id,
      expectedScheduledSessionInstanceId: scheduledInstance,
    });
    const branchB = store.timelines.activeBranch(runId)!;
    expect(branchB.id).not.toBe(branchA.id);

    // Branch B points at the checkpoint head; branch A keeps its future
    // (checkpoint head + 2 fresh revisions).
    expect(store.readMemory('notebook', runId, delegateA.id).content).toBe(checkpointContent);
    expect(store.readMemory('notebook', runId, delegateA.id).revision).toBe(checkpointRevision);
    const headA = store.db.prepare('SELECT revision FROM memory_branch_heads WHERE run_id=? AND branch_id=? AND delegate_id=? AND kind=?').get(runId, branchA.id, delegateA.id, 'notebook') as { revision: number };
    expect(headA.revision).toBe(checkpointRevision + 2);
    // Rollback inserted NO revision rows.
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM notebook_revisions WHERE run_id=?').get(runId) as { n: number }).n).toBe(revisionRowsBefore);

    // Branch B's next edit allocates a fresh revision past the branch-A
    // head, and only B's head moves.
    const rev = store.saveMemory('notebook', runId, delegateA.id, 'F', 1, 0);
    expect(rev).toBeGreaterThan(headA.revision);
    expect(store.readMemory('notebook', runId, delegateA.id).content).toBe('F');
    const headB = store.db.prepare('SELECT revision FROM memory_branch_heads WHERE run_id=? AND branch_id=? AND delegate_id=? AND kind=?').get(runId, branchB.id, delegateA.id, 'notebook') as { revision: number };
    expect(headB.revision).toBe(rev);
    // Branch A remains at checkpoint + 2.
    const headA2 = store.db.prepare('SELECT revision FROM memory_branch_heads WHERE run_id=? AND branch_id=? AND delegate_id=? AND kind=?').get(runId, branchA.id, delegateA.id, 'notebook') as { revision: number };
    expect(headA2.revision).toBe(checkpointRevision + 2);
    store.close();
  });

  it('two-connection memory revision allocation never collides', async () => {
    const { store, app, runId } = await setup('artifact-memory-alloc');
    const delegateA = store.delegates(runId)[0]!;
    store.saveMemory('notebook', runId, delegateA.id, 'seed', 1, 1);
    const root = store.db.name;
    store.close();
    // Two separate connections to the SAME on-disk file.
    const storeA = new HarnessDatabase(root);
    const storeB = new HarnessDatabase(root);
    const seen = new Set<number>();
    let last = 0;
    for (let i = 0; i < 8; i += 1) {
      const r = i % 2 === 0 ? storeA.saveMemory('notebook', runId, delegateA.id, `N${i}`, 1, 0) : storeB.saveMemory('notebook', runId, delegateA.id, `N${i}`, 1, 0);
      expect(seen.has(r)).toBe(false);
      seen.add(r);
      expect(r).toBeGreaterThan(last);
      last = r;
    }
    // Close A, reopen C: the next allocation stays above all prior.
    storeA.close();
    const storeC = new HarnessDatabase(root);
    const next = storeC.saveMemory('notebook', runId, delegateA.id, 'LAST', 1, 0);
    expect(next).toBeGreaterThan(last);
    storeB.close();
    storeC.close();
  });

  it('Scenario C: document heads and roles are branch-owned — rollback seeds the new branch only', async () => {
    const { store, app, runId } = await setup('artifact-doc-heads');
    const delegateA = store.delegates(runId)[0]!;
    const delegateB = store.delegates(runId)[1]!;

    // Commit two speech steps first (proven scenario progression), then
    // advance until a preparation checkpoint exists (no docs yet).
    speechStep(store, runId, delegateA.id, 'PRE_A', 1);
    speechStep(store, runId, delegateB.id, 'PRE_B', 1);
    let guard = 0;
    while ((store.db.prepare("SELECT COUNT(*) AS n FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation'").get(runId) as { n: number }).n === 0) {
      if (++guard > 40) throw new Error('Preparation checkpoint never appeared.');
      await app.advanceOneStep(runId);
    }
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string } | undefined;
    expect(checkpoint).toBeDefined();
    if (!checkpoint) return;
    const checkpointBranch = store.db.prepare('SELECT branch_id AS branchId FROM run_phase_checkpoints WHERE id=?').get(checkpoint.id) as { branchId: string };

    // Branch A future: draft → submitted; roles change in the same step
    // (role checks run against the pre-transition draft state).
    const docId = `${runId}_doc_draft_000001`;
    commitEffects(store, runId, 'speech.delivered', [], {
      documentCreates: [{
        id: docId, runId, documentType: 'draft_resolution', status: 'draft', editMode: 'editable',
        title: 'Doc X', topic: 'T', ownerDelegateId: delegateA.id, primaryRoomId: null,
        createdByDelegateId: delegateA.id, visibilityScope: 'committee', workflowKind: 'standard',
        content: { clauses: [] },
      }],
      documentRoleChanges: [
        { action: 'add', documentId: docId, delegateId: delegateA.id, role: 'sponsor' },
        { action: 'add', documentId: docId, delegateId: delegateB.id, role: 'signatory' },
      ],
    });
    commitEffects(store, runId, 'speech.delivered', [], {
      documentStatusChanges: [{ documentId: docId, status: 'submitted', editMode: 'frozen' }],
      documentRoleChanges: [
        { action: 'remove', documentId: docId, delegateId: delegateA.id, role: 'sponsor' },
        { action: 'remove', documentId: docId, delegateId: delegateB.id, role: 'signatory' },
        { action: 'add', documentId: docId, delegateId: delegateB.id, role: 'sponsor' },
      ],
    });
    commitEffects(store, runId, 'speech.delivered', [], {
      documentStatusChanges: [{ documentId: docId, status: 'approved', editMode: 'frozen' }],
    });

    // Rollback to the preparation checkpoint -> branch B.
    const current = app.getRun(runId);
    const scheduledInstance = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    app.rollbackJourney(runId, checkpoint.id, {
      expectedStepSeq: current.stepSeq,
      expectedPhase: current.phase,
      expectedActiveBranchId: store.timelines.activeBranch(runId)!.id,
      expectedScheduledSessionInstanceId: scheduledInstance,
    });
    const branchB = store.timelines.activeBranch(runId)!;
    expect(branchB.id).not.toBe(checkpointBranch.branchId);

    // §5.4: a document created only after the checkpoint on branch A has NO
    // head row on branch B — rollback never fabricates branch B state.
    const headB = store.db.prepare('SELECT 1 FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?').get(runId, branchB.id, docId);
    expect(headB).toBeUndefined();

    // Branch A keeps its future head: approved + B sponsor. No rollback
    // DELETE/UPDATE touched it.
    const headA = store.db.prepare('SELECT status FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?').get(runId, checkpointBranch.branchId, docId) as { status: string } | undefined;
    expect(headA).toBeDefined();
    if (!headA) return;
    expect(headA.status).toBe('approved');
    const rolesA = store.db.prepare('SELECT delegate_id,role FROM committee_document_branch_roles WHERE run_id=? AND branch_id=? AND document_id=?').all(runId, checkpointBranch.branchId, docId) as Array<{ delegate_id: string; role: string }>;
    expect(rolesA.some((r) => r.delegate_id === delegateB.id && r.role === 'sponsor')).toBe(true);
    expect(rolesA.some((r) => r.delegate_id === delegateA.id && r.role === 'sponsor')).toBe(false);

    // Branch B creates its own document: only B's head row is written.
    const docB = `${runId}_doc_draft_000002`;
    commitEffects(store, runId, 'speech.delivered', [], {
      documentCreates: [{
        id: docB, runId, documentType: 'draft_resolution', status: 'draft', editMode: 'editable',
        title: 'Doc B', topic: 'T', ownerDelegateId: delegateB.id, primaryRoomId: null,
        createdByDelegateId: delegateB.id, visibilityScope: 'committee', workflowKind: 'standard',
        content: { clauses: [] },
      }],
    });
    const headB2 = store.db.prepare('SELECT 1 FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?').get(runId, branchB.id, docB);
    expect(headB2).toBeDefined();
    const headA2 = store.db.prepare('SELECT 1 FROM committee_document_branch_heads WHERE run_id=? AND branch_id=? AND document_id=?').get(runId, checkpointBranch.branchId, docB);
    expect(headA2).toBeUndefined();

    // Active read reports the branch head, not the mirror.
    const view = new SqliteDocumentRepository(store.db).get(runId, docB);
    expect(view?.status).toBe('draft');
    store.close();
  });
});
