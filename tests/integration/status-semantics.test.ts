/**
 * §18: session and document status semantics.
 *
 * Rollback invalidates branch artifacts. The audit rule: a historical
 * branch artifact invalidated by rollback is NOT "normally completed" —
 * sessions are `abandoned` (never falsely `closed`, no fabricated
 * closing step), scheduled instances are `abandoned` (never `complete`),
 * documents are `withdrawn` (never `complete`/`deleted`). Every new
 * status must be accounted for in queries (timeline views), diagnostics,
 * exports, and tests — and the branch-scoped uniqueness index must not
 * need the lies: a fresh branch opens a new session while abandoned
 * history is preserved.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import type { CommitEffects, ProposedTraceEvent } from '../../packages/domain/src/resolution-outcome.js';

async function setup(seed: string): Promise<{ store: HarnessDatabase; app: HarnessApplication; runId: string; root: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-status-'));
  const store = new HarnessDatabase(join(root, 'run.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed });
  return { store, app, runId: run.id, root };
}

const now = (): string => new Date().toISOString();

/** Fenced direct commit — exactly what a phase handler does at settlement. */
function commitDirect(store: HarnessDatabase, runId: string, type: string, summary: string, events: ProposedTraceEvent[], effects: CommitEffects, expectedPhase?: string): { stepId: string; stepSeq: number } {
  const run = store.getRun(runId)!;
  const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
  const attemptId = `sat_${runHash}_${String(run.stepSeq + 1).padStart(10, '0')}_e1_r1`;
  const owner = `worker-${runHash}`;
  const leaseRepo = new SqliteWorkerLeaseRepository(store.db);
  const acquired = leaseRepo.acquire({ runId, owner, ttlMs: 30_000, now: now() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  try {
    store.insertAttempt(attemptId, runId, null, run.stepSeq + 1, expectedPhase ?? run.phase, type, 'running', owner, acquired.epoch, 0, null, now(), null, null);
    store.setActiveAttempt(runId, attemptId, owner);
    return store.commitStep(runId, type, summary, { phase: (expectedPhase ?? run.phase) as never, state: store.state(runId), events, effects, attempt: { id: attemptId } });
  } finally {
    leaseRepo.release(runId, owner, acquired.epoch);
  }
}

/** Drive steps until an open committee session exists. */
async function driveToOpenSession(app: HarnessApplication, runId: string): Promise<void> {
  let steps = 0;
  for (;;) {
    const open = (app as unknown as { store: HarnessDatabase }).store.db.prepare("SELECT COUNT(*) AS n FROM committee_sessions WHERE run_id=? AND status IN ('opening','active','closing')").get(runId) as { n: number };
    if (open.n > 0) return;
    if (steps++ > 120) throw new Error('Committee session never opened.');
    await app.advanceOneStep(runId);
  }
}

describe('§18 status semantics', () => {
  it('rollback marks invalidated artifacts truthfully (abandoned/withdrawn), never falsely closed/complete', async () => {
    const { store, app, runId } = await setup('status-a');
    const branchA = store.timelines.activeBranch(runId)!;

    // Conference opens; a working paper and a draft resolution exist
    // (created + committed mid-conference, outside the preparation
    // checkpoint's artifact heads).
    await driveToOpenSession(app, runId);
    const delegate = store.delegates(runId)[0]!.id;
    const working = app.documents.createDocument({ runId, delegateId: delegate, documentType: 'working_paper', title: 'WP status semantics', topic: 'rollback truthfulness', context: 'conference' });
    const draft = app.documents.createDocument({ runId, delegateId: delegate, documentType: 'draft_resolution', title: 'Draft status semantics', topic: 'rollback truthfulness', context: 'conference' });
    commitDirect(store, runId, 'document.operations', 'Create two conference documents', working.events, working.effects);
    commitDirect(store, runId, 'document.operations', 'Create draft resolution', draft.events, draft.effects);
    const createdDocs = store.db.prepare("SELECT COUNT(*) AS n FROM committee_documents WHERE run_id=? AND title IN ('WP status semantics','Draft status semantics') AND status IN ('draft','active')").get(runId) as { n: number };
    expect(createdDocs.n).toBe(2);

    // Rollback to the preparation checkpoint (quiescent, like a boundary
    // pause — the rollback guard requires it).
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string } | undefined;
    expect(checkpoint).toBeDefined();
    const before = app.getRun(runId);
    app.rollbackJourney(runId, checkpoint!.id, {
      expectedStepSeq: before.stepSeq,
      expectedPhase: before.phase,
      expectedActiveBranchId: before.activeBranchId ?? '',
      expectedScheduledSessionInstanceId: (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null,
    });

    // Sessions: abandoned — NOT closed, and no fabricated closing step.
    const sessions = store.db.prepare('SELECT status,closed_step_id,opened_step_id,branch_id FROM committee_sessions WHERE run_id=?').all(runId) as Array<{ status: string; closed_step_id: string | null; opened_step_id: string | null; branch_id: string }>;
    const abandoned = sessions.filter((row) => row.status === 'abandoned');
    expect(abandoned.length).toBeGreaterThan(0);
    expect(abandoned.every((row) => row.branch_id === branchA.id)).toBe(true);
    for (const row of abandoned) expect(row.closed_step_id).toBeNull();
    expect(sessions.filter((row) => row.status === 'closed')).toHaveLength(0);

    // Documents: withdrawn + frozen — preserved as history, not deleted,
    // not complete.
    const docs = store.db.prepare('SELECT status,edit_mode,title FROM committee_documents WHERE run_id=?').all(runId) as Array<{ status: string; edit_mode: string; title: string }>;
    const withdrawn = docs.filter((row) => row.title.startsWith('WP status') || row.title.startsWith('Draft status'));
    expect(withdrawn).toHaveLength(2);
    for (const row of withdrawn) expect(row.status).toBe('withdrawn');
    for (const row of withdrawn) expect(row.edit_mode).toBe('frozen');

    // The sessionCount statistic is repaired to the committed row count
    // (presentation stat only — ids never come from it, §9).
    const state = store.state(runId) as { sessionCount: number };
    const committedCount = (store.db.prepare('SELECT COUNT(*) AS n FROM committee_sessions WHERE run_id=?').get(runId) as { n: number }).n;
    expect(state.sessionCount).toBe(committedCount);

    // Queries: the run view is paused and consistent; the run has no
    // fabricated completion anywhere.
    expect(app.getRun(runId).status).toBe('paused');
    expect(app.getRun(runId).phase).toBe('session_hold');

    // Exports: generate without error and carry the truthful statuses.
    const exported = app.createExports(runId);
    expect(exported.directory).toBeTruthy();
    const summary = await import('node:fs/promises').then((fs) => fs.readFile(join(exported.directory, 'run-summary.md'), 'utf8'));
    expect(summary).toContain('- Status: paused');

    // Diagnostics: session traces survive (abandoned lineage still
    // inspectable — nothing deleted).
    expect(app.diagnostics.traces(runId).length).toBeGreaterThan(0);
    store.close();
  });

  it('a fresh branch opens a new session while abandoned history is preserved — no index lies needed', async () => {
    const { store, app, runId } = await setup('status-b');
    const branchA = store.timelines.activeBranch(runId)!;
    await driveToOpenSession(app, runId);
    const delegate = store.delegates(runId)[0]!.id;
    const paper = app.documents.createDocument({ runId, delegateId: delegate, documentType: 'working_paper', title: 'WP branch B', topic: 'fresh lineage', context: 'conference' });
    commitDirect(store, runId, 'document.operations', 'Create working paper', paper.events, paper.effects);

    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string } | undefined;
    const before = app.getRun(runId);
    app.rollbackJourney(runId, checkpoint!.id, {
      expectedStepSeq: before.stepSeq,
      expectedPhase: before.phase,
      expectedActiveBranchId: before.activeBranchId ?? '',
      expectedScheduledSessionInstanceId: (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null,
    });
    const branchB = store.timelines.activeBranch(runId)!;
    expect(branchB.id).not.toBe(branchA.id);

    // Re-enter the conference on branch B: a NEW open session appears
    // while branch A's abandoned session row stays put (the partial
    // one-open index is branch-scoped — it never needed the lie).
    let steps = 0;
    let openedOnB = 0;
    for (;;) {
      const rows = store.db.prepare("SELECT status,branch_id FROM committee_sessions WHERE run_id=? AND status IN ('opening','active','closing')").all(runId) as Array<{ status: string; branch_id: string }>;
      openedOnB = rows.filter((row) => row.branch_id === branchB.id).length;
      if (openedOnB > 0) break;
      if (steps++ > 160) throw new Error('Branch B never opened a session.');
      await app.advanceOneStep(runId);
    }
    expect(openedOnB).toBeGreaterThan(0);
    const abandonedA = store.db.prepare("SELECT COUNT(*) AS n FROM committee_sessions WHERE run_id=? AND branch_id=? AND status='abandoned'").get(runId, branchA.id) as { n: number };
    expect(abandonedA.n).toBeGreaterThan(0);
    const openB = store.db.prepare("SELECT COUNT(*) AS n FROM committee_sessions WHERE run_id=? AND branch_id=? AND status IN ('opening','active','closing')").get(runId, branchB.id) as { n: number };
    expect(openB.n).toBe(1);
    store.close();
  });
});
