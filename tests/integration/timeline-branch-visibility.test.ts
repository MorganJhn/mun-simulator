/**
 * §7.4 prompt regression: markers committed on an abandoned future branch
 * must never appear in the new branch's delegate prompt/context, while
 * audit queries for the inactive branch still find them.
 *
 * Unique markers are committed in five prompt-facing surfaces on branch A
 * AFTER the fork checkpoint: a speech (public event + speaking count), a
 * direct note, a conference notebook revision, a working paper, and an
 * invite-only room message. Rollback → fork (branch B). Assertions:
 *   - active projection (facade + raw repositories) excludes all five;
 *   - the BranchTimelineView + raw audit reads on branch A still find them.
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
  const root = mkdtempSync(join(tmpdir(), 'mun-slice2-regression-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
    pollIntervalMs: 0,
    engineFactory: () => new SimulationEngine(store, new DeterministicMockAdapter('happy_path')),
  });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed });
  return { store, app, runId: run.id };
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

describe('§timeline-062 §7.4: abandoned-future markers never reach the new branch prompt', () => {
  it('excludes speech, direct note, notebook, working paper, and room-message markers after rollback→fork; audit still finds them', async () => {
    const { store, app, runId } = await setup('slice2-regression');
    const delegateA = store.delegates(runId)[0]!;
    const delegateB = store.delegates(runId)[1]!;

    // 1. Advance branch A until a preparation checkpoint exists.
    const branchA = store.timelines.activeBranch(runId)!;
    let guard = 0;
    while (!store.db.prepare("SELECT COUNT(*) AS n FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation'").get(runId) || (store.db.prepare('SELECT COUNT(*) AS n FROM resolution_steps WHERE run_id=?').get(runId) as { n: number }).n < 3) {
      await app.advanceOneStep(runId);
      if (++guard > 40) throw new Error('Preparation checkpoints never appeared.');
    }
    store.db.prepare("UPDATE runs SET status='paused' WHERE id=?").run(runId);
    const checkpoint = store.db.prepare("SELECT id FROM run_phase_checkpoints WHERE run_id=? AND checkpoint_kind='preparation' ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string };
    const checkpointStepSeq = (store.db.prepare('SELECT step_seq AS stepSeq FROM run_phase_checkpoints WHERE id=?').get(checkpoint.id) as { stepSeq: number }).stepSeq;

    // 2. Commit markers on branch A AFTER the checkpoint.
    //    (a) speech: public event + speaking-count increment.
    const speechStepId = commitEffects(store, runId, 'speech.delivered',
      [{ visibility: 'public', type: 'speech.delivered', actorId: delegateA.id, content: 'SPEECH_MARKER_7F4', payload: {} }],
      { speakingCountIncrements: [delegateA.id] });
    const markerStepSeq = Number(speechStepId.slice(speechStepId.lastIndexOf('_') + 1));
    //    (b) conference notebook revision.
    store.saveMemory('notebook', runId, delegateA.id, 'NOTEBOOK_MARKER_7F4', 17, markerStepSeq);
    //    (c) direct note B → A.
    store.participation.insertDelegateMessage({
      id: 'msg_marker_7f4', runId, contextKind: 'direct', contextId: null, senderDelegateId: delegateB.id,
      recipientKind: 'delegate', recipientJson: JSON.stringify([delegateA.id]), subject: 'marker', text: 'NOTE_MARKER_7F4',
      textHash: 'hash', authorControllerType: 'agent', authorPrincipalId: null, authorInvocationId: null, authorCommandId: null,
      branchId: store.getRun(runId)!.activeBranchId!, branchStepSeq: store.getRun(runId)!.stepSeq,
      committedStepId: speechStepId,
    });
    //    (d) working paper (committee-visible so the prompt would show it).
    const docs = app.documents;
    const workingPaper = docs.createDocument({ runId, delegateId: delegateA.id, documentType: 'working_paper', title: 'WP_MARKER_7F4', topic: 'WP marker', context: 'conference' });
    const paperId = workingPaper.effects.documentCreates![0]!.id;
    const paperStepId = commitEffects(store, runId, 'document.created', workingPaper.events, workingPaper.effects);
    //    (e) invite-only room + one message (created after the checkpoint).
    store.db.prepare(
      "INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,?,NULL,'committed',?)",
    ).run('room_marker_7f4', runId, 'bloc', 'Room marker', 'marker', 'invite_only', 'persistent', 'active', delegateA.id, delegateA.id, null, null, 2, 10, markerStepSeq, new Date().toISOString());
    store.db.prepare(
      "INSERT INTO deliberation_room_messages(id,run_id,branch_id,room_id,room_seq,sender_delegate_id,based_on_room_seq,reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,referenced_clause_ids_json,response_requested,text,text_hash,controller_type,invocation_id,user_command_id,committed_step_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'committed',?)",
    ).run('msg_room_7f4', runId, branchA.id, 'room_marker_7f4', 1, delegateA.id, 0, null, JSON.stringify([delegateA.id]), '[]', '[]', 0, 'ROOM_MARKER_7F4', 'hash', 'agent', null, null, speechStepId, new Date().toISOString());
    void paperStepId;

    // Every marker landed on branch A (the only branch).
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM resolution_steps WHERE run_id=? AND branch_id=? AND step_seq>?').get(runId, branchA.id, checkpointStepSeq) as { n: number }).n).toBeGreaterThan(0);

    // 3. Rollback → fork branch B (branch A becomes the abandoned future).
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

    // A room that existed at checkpoint C is branch-owned mutable state.
    // Closing it on abandoned A must not close B's inherited room head.
    const inheritedRoomId = 'room_inherited_branch_state';
    store.db.prepare("INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,?,NULL,'committed',?)")
      .run(inheritedRoomId, runId, 'bloc', 'Inherited room', 'branch state', 'invite_only', 'persistent', 'closed', delegateA.id, delegateA.id, null, null, 2, 10, checkpointStepSeq, new Date().toISOString());
    store.db.prepare('INSERT INTO deliberation_room_branch_heads(run_id,branch_id,room_id,status,latest_room_seq,turns_used,idle_cycles,closed_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(runId, branchA.id, inheritedRoomId, 'closed', 0, 0, 0, checkpointStepSeq + 1, speechStepId);
    store.db.prepare('INSERT INTO deliberation_room_branch_heads(run_id,branch_id,room_id,status,latest_room_seq,turns_used,idle_cycles,closed_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(runId, branchB.id, inheritedRoomId, 'active', 0, 0, 0, null, null);
    expect(store.roomRows(runId).find((room) => room.id === inheritedRoomId)?.status).toBe('active');
    expect(store.countActiveRooms(runId, null)).toBeGreaterThan(0);
    store.db.prepare("INSERT INTO deliberation_room_messages(id,run_id,branch_id,room_id,room_seq,sender_delegate_id,based_on_room_seq,reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,referenced_clause_ids_json,response_requested,text,text_hash,controller_type,invocation_id,user_command_id,committed_step_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'committed',?)")
      .run('msg_inherited_a', runId, branchA.id, inheritedRoomId, 1, delegateA.id, 0, null, '[]', '[]', '[]', 0, 'ABANDONED_ROOM_MESSAGE', 'hash-a', 'agent', null, null, speechStepId, new Date().toISOString());
    commitEffects(store, runId, 'room.message', [], {
      roomMessages: [{
        id: 'msg_inherited_b', runId, roomId: inheritedRoomId, roomSeq: 1,
        senderDelegateId: delegateA.id, basedOnRoomSeq: 0, replyToMessageId: null,
        addressedDelegateIds: [], referencedDocumentIds: [], referencedClauseIds: [],
        responseRequested: false, text: 'BRANCH_B_ROOM_MESSAGE', textHash: 'hash-b',
        controllerType: 'agent', invocationId: null, userCommandId: null,
      }],
    });
    expect(store.roomMessages(runId, inheritedRoomId).map((message) => message.text)).toEqual(['BRANCH_B_ROOM_MESSAGE']);
    store.db.prepare("INSERT INTO committee_sessions(id,run_id,branch_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,suspended_phase,return_phase,config_json,created_at) VALUES('session_inherited',?,?,?,?,?,?,?,?,?,'none','none','{}',?)")
      .run(runId, branchA.id, 'unmoderated_caucus', 'closed', 'cycle_open', 'Abandoned session', 60, 60, 'motion', new Date().toISOString());
    store.db.prepare("UPDATE deliberation_rooms SET parent_session_id='session_inherited' WHERE id=?").run(inheritedRoomId);
    store.db.prepare("INSERT INTO room_scheduler_decisions(id,run_id,parent_session_id,cycle,step_seq,decision_ordinal,room_id,delegate_id,score,reason,wake_ref,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,'committed',?)")
      .run('scheduler_inherited_a', runId, 'session_inherited', 7, markerStepSeq, 1, inheritedRoomId, delegateA.id, 1, 'abandoned', null, new Date().toISOString());
    store.db.prepare("INSERT INTO room_wakes(id,run_id,room_id,delegate_id,cycle,wake_ordinal,reason,due_at,disposition,step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'committed',?)")
      .run('wake_inherited_a', runId, inheritedRoomId, delegateA.id, 7, 1, 'abandoned', new Date().toISOString(), 'scheduled', markerStepSeq, new Date().toISOString());
    const childScheduler = store.loadUnmoderatedCycleSnapshot(runId, 'session_inherited', 7);
    expect(childScheduler.schedulerDecisionCount).toBe(0);
    expect(childScheduler.wakes).toEqual([]);

    // 4. ACTIVE projection: none of the five markers may surface.
    const view = new TimelineView(store, new SqliteDocumentRepository(store.db));
    const active = view.active(runId);
    //    (a) speech events + speaking count.
    expect(active.publicEventsSince(0, 2000).map((event) => event.content).join(' ')).not.toContain('SPEECH_MARKER_7F4');
    expect(active.delegateStats().find((d) => d.id === delegateA.id)?.speakingCount ?? 0).toBe(0);
    //    (b) notebook head.
    expect(active.conferenceNotes(delegateA.id).content).not.toContain('NOTEBOOK_MARKER_7F4');
    //    (c) direct notes.
    expect(JSON.stringify(active.directNotes(delegateA.id))).not.toContain('NOTE_MARKER_7F4');
    //    (d) working paper (invisible on B; revision content carries the marker title).
    expect(active.document(paperId)).toBeUndefined();
    expect(JSON.stringify(active.documents(delegateA.id))).not.toContain('WP_MARKER_7F4');
    //    (e) invite-only room + its message.
    expect(JSON.stringify(active.rooms())).not.toContain('room_marker_7f4');
    expect(JSON.stringify(store.substream.roomMessages(runId))).not.toContain('ROOM_MARKER_7F4');

    // 5. AUDIT projection: branch A still carries every marker.
    const branchAudit = view.branch(runId, branchA.id);
    expect(branchAudit.publicEvents(2000).map((event) => event.content).join(' ')).toContain('SPEECH_MARKER_7F4');
    expect(branchAudit.delegateStats().find((s) => s.delegateId === delegateA.id)?.speakingCount ?? 0).toBeGreaterThan(0);
    expect(JSON.stringify(store.db.prepare('SELECT content FROM notebook_revisions WHERE run_id=?').all(runId))).toContain('NOTEBOOK_MARKER_7F4');
    expect(JSON.stringify(store.db.prepare('SELECT text FROM delegate_messages WHERE run_id=?').all(runId))).toContain('NOTE_MARKER_7F4');
    expect(JSON.stringify(store.db.prepare("SELECT title FROM committee_documents WHERE run_id=?").all(runId))).toContain('WP_MARKER_7F4');
    expect(JSON.stringify(store.db.prepare("SELECT text FROM deliberation_room_messages WHERE run_id=?").all(runId))).toContain('ROOM_MARKER_7F4');

    store.close();
  });
});
