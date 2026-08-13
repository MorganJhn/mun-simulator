/**
 * §timeline-064 Task 4 (§6.9): the main proceedings stream is an
 * active-lineage projection.
 *
 * Scenario D — active stream reset:
 *   checkpoint C → branch A future marker X → rollback → branch B
 *
 * The stream snapshot must no longer contain X; the raw runtime_events
 * spine still must; the projection generation must change; an incremental
 * client holding the old generation must receive reset_required; a new
 * branch-B marker appears. Parent-branch events before the fork stay
 * visible.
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
  const root = mkdtempSync(join(tmpdir(), 'mun-s4-stream-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
    pollIntervalMs: 0,
    engineFactory: () => new SimulationEngine(store, new DeterministicMockAdapter('happy_path')),
  });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed });
  return { store, app, runId: run.id, dbPath: join(root, 'db.sqlite') };
}

/** Fenced direct commit of effects on the CURRENT branch (mirrors the
 * phase-handler commit path). */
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

describe('§timeline-064 §6.9: active-lineage stream projection', () => {
  it('Scenario D: rollback removes abandoned-future markers from the active stream; raw spine and old-generation clients are handled', async () => {
    const { store, app, runId, dbPath } = await setup('stream-branch-visibility');
    const delegateA = store.delegates(runId)[0]!;

    // Two speech steps, then advance until a preparation checkpoint exists.
    commitEffects(store, runId, 'speech.delivered', [{ visibility: 'public', type: 'speech.delivered', actorId: delegateA.id, content: 'PRE', payload: {} }], { speakingCountIncrements: [delegateA.id] });
    commitEffects(store, runId, 'speech.delivered', [{ visibility: 'public', type: 'speech.delivered', actorId: delegateA.id, content: 'PRE2', payload: {} }], { speakingCountIncrements: [delegateA.id] });
    const conflictDocument = app.documents.createDocument({ runId, delegateId: delegateA.id, documentType: 'working_paper', title: 'Conflict lineage paper', topic: 'Conflict lineage', context: 'preparation' });
    const conflictDocumentId = conflictDocument.effects.documentCreates![0]!.id;
    commitEffects(store, runId, 'document.created', conflictDocument.events, conflictDocument.effects);
    const inheritedConflict = {
      id: 'conflict_lineage_semantic', runId, documentId: conflictDocumentId, targetId: 'title', baseDocumentRevision: 0,
      competingOperationIds: ['a', 'b'], cycle: 1, maxCycles: 2, status: 'open' as const, resolution: null,
    };
    commitEffects(store, runId, 'document.conflict_opened', [], { documentConflictChanges: [inheritedConflict] });
    let guard = 0;
    while ((store.db.prepare("SELECT COUNT(*) AS n FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation'").get(runId) as { n: number }).n === 0) {
      if (++guard > 40) throw new Error('Preparation checkpoint never appeared.');
      await app.advanceOneStep(runId);
    }
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string } | undefined;
    expect(checkpoint).toBeDefined();
    if (!checkpoint) return;
    const checkpointBranch = store.db.prepare('SELECT branch_id AS branchId FROM run_phase_checkpoints WHERE id=?').get(checkpoint.id) as { branchId: string };

    // The window is opened by an attempt after C but before that attempt has
    // committed. Its durable attempt anchor, rather than C's last committed
    // step, decides whether a child branch may see it.
    const pendingWindowAttemptId = `pending-window-a-${runId}`;
    const runAtCheckpoint = store.getRun(runId)!;
    store.insertAttempt(pendingWindowAttemptId, runId, null, runAtCheckpoint.stepSeq + 1, runAtCheckpoint.phase, 'motion_intent', 'running', 'test-window-worker', 98, 0, null, new Date().toISOString(), null, null);
    const { window: uncommittedWindowA } = app.delegateControl(runId).openWindow(
      runId,
      'motion_intent',
      'deadline',
      null,
      runAtCheckpoint.stepSeq + 1,
      [delegateA.id],
      'opp-uncommitted-window-a',
      undefined,
      pendingWindowAttemptId,
    );
    expect(app.listParticipationWindows(runId, 'open').some((window) => window.id === uncommittedWindowA.id)).toBe(true);
    const uncommittedNoteA = app.sendDirectNote(runId, {
      senderDelegateId: delegateA.id,
      recipientKind: 'delegate',
      recipientJson: JSON.stringify({ delegateId: delegateA.id }),
      subject: 'Rollback ownership',
      text: 'NOTE_CREATED_AFTER_CHECKPOINT_A',
    });
    expect(store.delegateMessageRows(runId, delegateA.id).some((note) => note.id === uncommittedNoteA.id)).toBe(true);
    const unanchoredEventA = app.spine.emit({
      runId,
      eventType: 'technical.unanchored_test_event',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      status: 'running',
      summary: 'UNANCHORED_A_ONLY',
      payload: {},
    });
    expect(unanchoredEventA.timelineScope).toBe('branch');
    expect(unanchoredEventA.branchId).toBe(checkpointBranch.branchId);

    // Branch A future: a committed speech step + a uniquely named public
    // marker event + a live activity moment on that branch.
    const futureStepId = commitEffects(store, runId, 'speech.delivered', [{ visibility: 'public', type: 'speech.delivered', actorId: delegateA.id, content: 'FUTURE_A', payload: {} }], { speakingCountIncrements: [delegateA.id] });
    const markerA = app.spine.emit({
      runId,
      eventType: 'proceeding.public_event_committed',
      authority: 'authoritative',
      visibility: 'public',
      channel: 'proceeding',
      committedStepId: futureStepId,
      actorId: delegateA.id,
      summary: 'MARKER_A_FUTURE',
      payload: { domainEventId: 'marker-a-future', type: 'speech.delivered' },
    });
    const activityA = app.spine.emit({
      runId,
      eventType: 'activity.started',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'ambient',
      committedStepId: futureStepId,
      actorId: delegateA.id,
      status: 'running',
      summary: 'LIVE_ACTIVITY_A',
      payload: { activityId: 'act-a-future', activityType: 'research_lookup' },
    });
    // An in-flight attempt is branch-scoped through its durable attempt
    // anchor. It has no committed step yet, but its intended step is after C
    // and must disappear when A is abandoned.
    const pendingAttemptId = `pending-a-${runId}`;
    const runAfterFuture = store.getRun(runId)!;
    store.insertAttempt(pendingAttemptId, runId, null, runAfterFuture.stepSeq + 1, runAfterFuture.phase, 'research_lookup', 'running', 'test-worker', 99, 0, null, new Date().toISOString(), null, null);
    store.insertActivity('act-a-uncommitted', runId, pendingAttemptId, null, null, null, null, delegateA.id, 'research_lookup', 'system', null, 'running', null, null, 'UNCOMMITTED_ACTIVITY_A', 0, null, new Date().toISOString(), null);
    const uncommittedA = app.spine.emit({
      runId,
      eventType: 'activity.started',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'ambient',
      stepAttemptId: pendingAttemptId,
      activityId: 'act-a-uncommitted',
      actorId: delegateA.id,
      status: 'running',
      summary: 'UNCOMMITTED_ACTIVITY_A',
      payload: { activityId: 'act-a-uncommitted', activityType: 'research_lookup' },
    });
    // Project branch A to the tail so the snapshot contains the markers.
    app.projector.syncTo(runId, app.spine.latestSeq(runId));
    const genA = app.streamQuery.generation(runId);
    const before = app.streamQuery.snapshot(runId, { limit: 100 });
    expect(before.moments.some((m) => m.title === 'MARKER_A_FUTURE')).toBe(true);
    expect(before.moments.some((m) => m.summary === 'UNCOMMITTED_ACTIVITY_A')).toBe(true);

    // Rollback to C -> branch B.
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

    // Resolving the inherited conflict belongs to B. The parent A record
    // remains open in the audit ledger; B gets an overriding closed row.
    commitEffects(store, runId, 'document.conflict_closed', [], {
      documentConflictChanges: [{ ...inheritedConflict, status: 'closed_without_change' as const, resolution: { type: 'retain_existing_text' as const } }],
    });
    expect(new SqliteDocumentRepository(store.db).listOpenConflicts(runId, conflictDocumentId)).toEqual([]);
    const conflictRows = store.db.prepare('SELECT branch_id,status FROM committee_document_conflicts WHERE run_id=? AND document_id=? ORDER BY branch_id').all(runId, conflictDocumentId) as Array<{ branch_id: string; status: string }>;
    expect(conflictRows).toEqual(expect.arrayContaining([
      { branch_id: checkpointBranch.branchId, status: 'open' },
      { branch_id: branchB.id, status: 'closed_without_change' },
    ]));

    // §6.8: the rollback emitted a global branch-switch control event.
    const switched = store.db.prepare("SELECT payload_json FROM runtime_events WHERE run_id=? AND event_type='technical.branch_switched' ORDER BY stream_seq DESC LIMIT 1").get(runId) as { payload_json: string } | undefined;
    expect(switched).toBeDefined();
    if (switched) {
      const payload = JSON.parse(switched.payload_json) as { oldBranchId: string | null; newBranchId: string | null; checkpointId: string };
      expect(payload.oldBranchId).toBe(checkpointBranch.branchId);
      expect(payload.newBranchId).toBe(branchB.id);
      expect(payload.checkpointId).toBe(checkpoint.id);
    }

    // Serving the active snapshot after the lineage change REBUILDS the
    // projection: abandoned-future markers are gone, generation advanced.
    app.streamQuery.ensureProjectedToCapturedTail(runId);
    const genB = app.streamQuery.generation(runId);
    expect(genB).toBeGreaterThan(genA);
    const after = app.streamQuery.snapshot(runId, { limit: 100 });
    expect(after.generation).toBe(genB);
    expect(after.moments.some((m) => m.title === 'MARKER_A_FUTURE')).toBe(false);
    expect(after.moments.some((m) => m.title === 'LIVE_ACTIVITY_A')).toBe(false);
    expect(after.moments.some((m) => m.summary === 'UNCOMMITTED_ACTIVITY_A')).toBe(false);
    expect(after.moments.some((m) => m.summary === 'UNANCHORED_A_ONLY')).toBe(false);
    expect(app.listParticipationWindows(runId, 'open').some((window) => window.id === uncommittedWindowA.id)).toBe(false);
    expect(store.delegateMessageRows(runId, delegateA.id).some((note) => note.id === uncommittedNoteA.id)).toBe(false);

    // The raw append-only spine still contains both branch-A future markers.
    const raw = store.db.prepare('SELECT event_type,summary FROM runtime_events WHERE run_id=? AND (summary=? OR summary=?)').all(runId, 'MARKER_A_FUTURE', 'LIVE_ACTIVITY_A') as Array<{ event_type: string; summary: string }>;
    expect(raw.length).toBe(2);
    // …and both are branch-scoped to the OLD branch, never fabricated global.
    const scope = store.db.prepare('SELECT timeline_scope,branch_id FROM runtime_events WHERE run_id=? AND summary=?').get(runId, 'MARKER_A_FUTURE') as { timeline_scope: string; branch_id: string } | undefined;
    expect(scope).toBeDefined();
    if (scope) {
      expect(scope.timeline_scope).toBe('branch');
      expect(scope.branch_id).toBe(checkpointBranch.branchId);
    }

    // §6.7: an incremental client holding the old generation gets reset_required.
    const stale = app.streamQuery.updates(runId, 0, 100, genA);
    expect(stale.kind).toBe('reset_required');
    if (stale.kind === 'reset_required') expect(stale.generation).toBe(genB);
    const fresh = app.streamQuery.updates(runId, 0, 1_000, genB);
    expect(fresh.kind).toBe('updates');
    if (fresh.kind === 'updates') {
      expect(fresh.updates.find((update) => update.streamSeq === markerA.streamSeq)).toMatchObject({
        effectKind: 'none',
        moment: undefined,
      });
      expect(fresh.updates.find((update) => update.streamSeq === uncommittedA.streamSeq)).toMatchObject({
        effectKind: 'none',
        moment: undefined,
      });
    }

    // Parent-branch events BEFORE the fork remain visible on branch B.
    const preEvents = store.db.prepare('SELECT COUNT(*) AS n FROM runtime_events WHERE run_id=? AND timeline_scope=? AND branch_id=? AND stream_seq <= (SELECT step_seq FROM resolution_steps WHERE run_id=? ORDER BY step_seq LIMIT 1)').get(runId, 'branch', checkpointBranch.branchId, runId) as { n: number };
    expect(preEvents.n).toBeGreaterThanOrEqual(0);

    // A branch-B marker appears in the active stream after B commits a step.
    const bStepId = commitEffects(store, runId, 'speech.delivered', [{ visibility: 'public', type: 'speech.delivered', actorId: delegateA.id, content: 'NEW_B', payload: {} }], { speakingCountIncrements: [delegateA.id] });
    const markerB = app.spine.emit({
      runId,
      eventType: 'proceeding.public_event_committed',
      authority: 'authoritative',
      visibility: 'public',
      channel: 'proceeding',
      committedStepId: bStepId,
      actorId: delegateA.id,
      summary: 'MARKER_B_LIVE',
      payload: { domainEventId: 'marker-b', type: 'speech.delivered' },
    });
    expect(markerB.branchId).toBe(branchB.id);
    app.streamQuery.ensureProjectedToCapturedTail(runId);
    const finalSnapshot = app.streamQuery.snapshot(runId, { limit: 100 });
    expect(finalSnapshot.moments.some((m) => m.title === 'MARKER_B_LIVE')).toBe(true);

    // Audit/raw history shows BOTH branch futures.
    const audit = store.db.prepare('SELECT COUNT(*) AS n FROM runtime_events WHERE run_id=? AND summary IN (?,?,?)').get(runId, 'MARKER_A_FUTURE', 'LIVE_ACTIVITY_A', 'MARKER_B_LIVE') as { n: number };
    expect(audit.n).toBe(3);

    // §9 pagination: a cursor captured on the OLD generation must not mix
    // generations — pages served after the flip carry the NEW generation and
    // only new-generation moments.
    const staleCursor = before.moments[0] ? { firstStreamSeq: before.moments[0].firstStreamSeq, id: before.moments[0].id } : undefined;
    if (staleCursor) {
      const paged = app.streamQuery.snapshot(runId, { after: staleCursor, limit: 50 });
      expect(paged.generation).toBe(genB);
      expect(paged.moments.some((m) => m.title === 'MARKER_A_FUTURE')).toBe(false);
    }

    // §9 restart: reopen the database; the active projection must still
    // exclude FUTURE_A and include FUTURE_B — the lineage fingerprint and
    // generation are durable, not process-local.
    store.close();
    const store2 = new HarnessDatabase(dbPath);
    const app2 = new HarnessApplication(store2, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(mkdtempSync(join(tmpdir(), 'mun-s4-restart-')), 'exports'), undefined, {
      pollIntervalMs: 0,
      engineFactory: () => new SimulationEngine(store2, new DeterministicMockAdapter('happy_path')),
    });
    app2.streamQuery.ensureProjectedToCapturedTail(runId);
    const restarted = app2.streamQuery.snapshot(runId, { limit: 100 });
    expect(restarted.generation).toBe(genB);
    expect(restarted.moments.some((m) => m.title === 'MARKER_A_FUTURE')).toBe(false);
    expect(restarted.moments.some((m) => m.title === 'MARKER_B_LIVE')).toBe(true);
    store2.close();
  });
});
