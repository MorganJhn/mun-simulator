/**
 * §10: branch-scoped agent session lineage.
 *
 * Rollback must PRESERVE old-branch conversation history (agent_sessions,
 * provider_messages, context_telemetry) instead of deleting it — lineage is
 * expressed by branch_id + branch-scoped uniqueness, and session selection
 * (activeSessionInfo) is active-branch aware.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

async function setup(seed: string): Promise<{ store: HarnessDatabase; app: HarnessApplication; runId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-lineage-'));
  const store = new HarnessDatabase(join(root, 'run.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed });
  return { store, app, runId: run.id };
}

function branchSessions(store: HarnessDatabase, runId: string, branchId: string): Array<{ id: string; delegate_id: string; phase: string; generation: number; status: string }> {
  return store.db.prepare('SELECT id,delegate_id,phase,generation,status FROM agent_sessions WHERE run_id=? AND branch_id=? ORDER BY id').all(runId, branchId) as Array<{ id: string; delegate_id: string; phase: string; generation: number; status: string }>;
}

describe('§10 agent session lineage', () => {
  it('preserves branch A conversations across rollback and opens branch B lineage without collisions', async () => {
    const { store, app, runId } = await setup('lineage-a');

    // 1. Conference on branch A: run through preparation; the automation
    // resolves the review gate and the reset proceeds — conference agent
    // sessions open on the root branch.
    const branchA = store.timelines.activeBranch(runId)!;
    let openSteps = 0;
    while (!(store.db.prepare("SELECT COUNT(*) AS n FROM agent_sessions WHERE run_id=? AND phase='conference'").get(runId) as { n: number }).n) {
      await app.advanceOneStep(runId);
      if (++openSteps > 40) throw new Error('Conference sessions never opened.');
    }
    // Drive conference activity on branch A until tool messages are
    // committed and a committee session is OPEN (mid-session) — then pause
    // the run like a boundary pause so the rollback has genuinely open
    // artifacts to abandon (an automation session_hold pause has nothing
    // open — the session closed by procedure).
    let steps = 0;
    for (;;) {
      const committed = (store.db.prepare("SELECT COUNT(*) AS n FROM provider_messages pm JOIN agent_sessions s ON s.id=pm.session_id WHERE s.run_id=? AND s.phase='conference' AND pm.record_state='committed'").get(runId) as { n: number }).n;
      const openSession = (store.db.prepare("SELECT COUNT(*) AS n FROM committee_sessions WHERE run_id=? AND status IN ('opening','active','closing')").get(runId) as { n: number }).n;
      if (committed > 0 && openSession > 0) break;
      if (steps++ > 80) throw new Error('Conference messages never committed on branch A.');
      await app.advanceOneStep(runId);
    }
    // Boundary pause: quiescent but mid-session.
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);

    const sessionsA = branchSessions(store, runId, branchA.id);
    expect(sessionsA.length).toBeGreaterThan(0);
    const conferenceIdsA = sessionsA.filter((s) => s.phase === 'conference').map((s) => s.id);
    expect(conferenceIdsA.length).toBeGreaterThan(0);
    // ids embed the branch lineage
    for (const id of conferenceIdsA) expect(id).toContain(branchA.id);

    // provider messages exist for branch A sessions (committed tool calls)
    const messagesBefore = (store.db.prepare(`SELECT COUNT(*) AS n FROM provider_messages WHERE session_id IN (${conferenceIdsA.map(() => '?').join(',')}) AND record_state='committed'`).get(...conferenceIdsA) as { n: number }).n;
    expect(messagesBefore).toBeGreaterThan(0);

    // 2. Rollback to the preparation checkpoint — the run is paused.
    const current = app.getRun(runId);
    expect(current.status).toBe('paused');
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string } | undefined;
    expect(checkpoint).toBeDefined();
    const scheduledInstance = (store.state(runId) as { scheduledSession?: { instanceId: string | null } | null }).scheduledSession?.instanceId ?? null;
    app.rollbackJourney(runId, checkpoint!.id, {
      expectedStepSeq: current.stepSeq,
      expectedPhase: current.phase,
      expectedActiveBranchId: branchA.id,
      expectedScheduledSessionInstanceId: scheduledInstance,
    });
    const branchB = store.timelines.activeBranch(runId)!;
    expect(branchB.id).not.toBe(branchA.id);

    // 3–5. Branch A sessions + provider messages + telemetry all preserved.
    const preserved = branchSessions(store, runId, branchA.id);
    expect(preserved.map((s) => s.id).sort()).toEqual(sessionsA.map((s) => s.id).sort());
    // conference lineage on the old branch is marked archived (history),
    // never deleted and never falsely 'complete'
    for (const session of preserved.filter((s) => s.phase === 'conference')) expect(session.status).toBe('archived');
    const messagesAfter = (store.db.prepare(`SELECT COUNT(*) AS n FROM provider_messages WHERE session_id IN (${conferenceIdsA.map(() => '?').join(',')})`).get(...conferenceIdsA) as { n: number }).n;
    expect(messagesAfter).toBe(messagesBefore);

    // §11: abandoned-branch committee artifacts are marked ABANDONED, never
    // rewritten as normally closed/completed. The open committee session
    // (branch A lineage) and its scheduled instance lose no history and
    // carry no fabricated closing step.
    const committeeRows = store.db.prepare('SELECT status,closed_step_id,opened_step_id FROM committee_sessions WHERE run_id=?').all(runId) as Array<{ status: string; closed_step_id: string | null; opened_step_id: string | null }>;
    const abandonedCommittee = committeeRows.filter((row) => row.status === 'abandoned');
    expect(abandonedCommittee.length).toBeGreaterThan(0);
    for (const row of abandonedCommittee) expect(row.closed_step_id).toBeNull();
    const falselyClosed = committeeRows.filter((row) => row.status === 'closed' && row.closed_step_id === null && row.opened_step_id !== null);
    expect(falselyClosed).toHaveLength(0);
    const scheduledRows = store.db.prepare('SELECT status FROM run_scheduled_session_instances WHERE run_id=?').all(runId) as Array<{ status: string }>;
    const abandonedScheduled = scheduledRows.filter((row) => row.status === 'abandoned');
    expect(abandonedScheduled.length).toBeGreaterThan(0);
    expect(scheduledRows.some((row) => row.status === 'abandoned')).toBe(true);
    expect(scheduledRows.every((row) => ['open', 'complete', 'abandoned'].includes(row.status))).toBe(true);

    // 6. Branch B re-runs the conference — fresh sessions, generation 1
    // reused WITHOUT a unique collision.
    await app.advanceOneStep(runId);
    const sessionsB = branchSessions(store, runId, branchB.id).filter((s) => s.phase === 'conference');
    expect(sessionsB.length).toBe(sessionsA.filter((s) => s.phase === 'conference').length);
    const branchBIds = new Set(sessionsB.map((s) => s.id));
    expect(branchBIds.size).toBe(sessionsB.length);
    for (const id of branchBIds) expect(id).toContain(branchB.id);

    // 7. Active prompt materialization uses ONLY branch B lineage.
    for (const delegate of store.delegates(runId)) {
      const active = store.activeSessionInfo(runId, delegate.id, 'conference');
      if (!active) continue;
      expect(branchBIds.has(active.id)).toBe(true);
    }

    // 8. Diagnostics can still retrieve branch A history (conference lineage).
    const history = (store.db.prepare("SELECT COUNT(*) AS n FROM provider_messages pm JOIN agent_sessions s ON s.id=pm.session_id WHERE s.run_id=? AND s.branch_id=? AND s.phase='conference'").get(runId, branchA.id) as { n: number }).n;
    expect(history).toBe(messagesAfter);

    // 9. No unique constraint collision: both branches hold generation-1 rows.
    const rows = store.db.prepare("SELECT run_id,branch_id,delegate_id,phase,generation FROM agent_sessions WHERE run_id=? AND phase='conference'").all(runId) as Array<{ run_id: string; branch_id: string; delegate_id: string; phase: string; generation: number }>;
    const keyed = rows.map((r) => `${r.run_id}|${r.branch_id}|${r.delegate_id}|${r.phase}|${r.generation}`);
    expect(new Set(keyed).size).toBe(keyed.length);
    store.close();
  });
});
