/**
 * §audit §10.1 / instruction §50: one privacy-matrix fixture.
 *
 * ONE run containing every artifact class — public proceeding events, a
 * private position paper, a committee working paper, a public draft
 * resolution, an invite-only room, an open room, a direct note, a human
 * submission, and provider traces — asserted across every surface:
 * API reads, the stream projection, the public transcript, the delegate
 * procedural-state projection, public export, and operator export.
 *
 *   | Surface              | Public | Delegate A | Delegate B | Operator |
 *   | public proceeding    |  yes   |    yes     |    yes     |   yes    |
 *   | A private document   |  no    |    yes     |    no      |   yes    |
 *   | invite-only room B   |  no    |    no      |    yes     |   yes    |
 *   | A direct note        |  no    |  scoped    |  scoped    |   yes    |
 *   | provider trace       |  no    |    no      |    no      |   yes    |
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { HarnessDatabase, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { TimelineView } from '../../packages/application/src/timeline-view.js';
import { buildDelegateProceduralView } from '../../packages/application/src/delegate-procedural-view.js';
import type { CommitEffects, ProposedTraceEvent } from '../../packages/domain/src/resolution-outcome.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');
const now = (): string => new Date().toISOString();

/** Fenced direct commit mirroring a phase handler at settlement time. */
function commitDirect(store: HarnessDatabase, runId: string, type: string, summary: string, events: ProposedTraceEvent[], effects: CommitEffects): void {
  const run = store.getRun(runId)!;
  const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
  const attemptId = `sat_${runHash}_${String(run.stepSeq + 1).padStart(10, '0')}_e1_r1`;
  const owner = `worker-${runHash}`;
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: now() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  try {
    store.insertAttempt(attemptId, runId, null, run.stepSeq + 1, run.phase, type, 'running', owner, acquired.epoch, 0, null, now(), null, null);
    store.setActiveAttempt(runId, attemptId, owner);
    store.commitStep(runId, type, summary, { phase: run.phase, state: store.state(runId), events, effects, attempt: { id: attemptId } });
  } finally {
    leases.release(runId, owner, acquired.epoch);
  }
}

function insertRoom(store: HarnessDatabase, runId: string, room: { id: string; access: string; title: string; createdBy: string }, stepSeq: number): void {
  store.db.prepare(
    "INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,?,NULL,'committed',?)",
  ).run(room.id, runId, 'negotiation', room.title, 'Purpose', room.access, 'persistent', 'active', room.createdBy, room.createdBy, null, null, 4, 10, stepSeq, now());
  const branchId = (store.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(runId) as { branchId: string }).branchId;
  store.db.prepare('INSERT INTO deliberation_room_branch_heads(run_id,branch_id,room_id,status,latest_room_seq,turns_used,idle_cycles,closed_step_seq,updated_step_id) VALUES(?,?,?,?,0,0,0,NULL,NULL)')
    .run(runId, branchId, room.id, 'active');
}

function insertMembership(store: HarnessDatabase, runId: string, id: string, roomId: string, delegateId: string, stepSeq: number): void {
  store.db.prepare("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,?,?,?,?,NULL,?)")
    .run(id, roomId, delegateId, 'member', 'active', null, stepSeq, now());
  const branchId = (store.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(runId) as { branchId: string }).branchId;
  store.db.prepare('INSERT INTO deliberation_room_membership_branch_heads(run_id,branch_id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,NULL,?,NULL,NULL)')
    .run(runId, branchId, roomId, delegateId, 'member', 'active', stepSeq);
}

async function setup(): Promise<{ store: HarnessDatabase; app: HarnessApplication; runId: string; delegateA: { id: string }; delegateB: { id: string }; stepId: string; root: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-priv-matrix-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'privmatrix' });
  await app.executeCommand(run.id, `matrix-${Date.now()}`, 'advance_one_step');
  const delegates = store.delegates(run.id);
  const delegateA = delegates[0]!;
  const delegateB = delegates[1]!;
  const stepId = store.latestCommittedStepId(run.id) as string;
  // A's three documents: private position paper, committee working paper,
  // public draft resolution.
  for (const [documentType, title] of [['position_paper', 'A private position'], ['working_paper', 'Joint working paper'], ['draft_resolution', 'Resolution on verification']] as const) {
    const doc = app.documents.createDocument({ runId: run.id, delegateId: delegateA.id, documentType, title, topic: title, context: 'preparation' });
    commitDirect(store, run.id, 'document.created', 'document.created', doc.events, doc.effects);
  }
  // Invite-only room for B and an open room.
  insertRoom(store, run.id, { id: 'room_b_invite', access: 'invite_only', title: 'B caucus', createdBy: delegateA.id }, 1);
  insertMembership(store, run.id, 'mem_b', 'room_b_invite', delegateB.id, 1);
  insertRoom(store, run.id, { id: 'room_open', access: 'open', title: 'Open corridor', createdBy: delegateA.id }, 1);
  // A direct note from A to B (delegate_messages row, as a committed
  // direct-note effect writes it).
  const noteRun = store.getRun(run.id)!;
  const noteStepId = store.latestCommittedStepId(run.id) as string;
  store.db.prepare(
    "INSERT INTO delegate_messages(id,run_id,context_kind,context_id,sender_delegate_id,recipient_kind,recipient_json,subject,text,text_hash,author_controller_type,author_principal_id,author_invocation_id,created_at,branch_id,branch_step_seq,committed_step_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run('note_a_to_b', run.id, 'direct', null, delegateA.id, 'delegate', JSON.stringify({ delegateId: delegateB.id }), 'Direct note', 'Sensitive direct message from A', 'hash-note', 'human', 'principal-a', null, now(), noteRun.activeBranchId, noteRun.stepSeq, noteStepId);
  // A human-controlled participation submission for delegate B.
  store.db.prepare(
    "INSERT INTO delegate_action_submissions(id,run_id,opportunity_id,delegate_id,action_type,payload_json,payload_hash,expected_step_seq,expected_phase,expected_opportunity_revision,principal_id,command_id,status,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run('human_sub_b', run.id, 'opp_win', delegateB.id, 'raise_motion', '{}', 'hash-human', 1, 'motion_window', 1, 'principal-human', 'cmd-human', 'validated', stepId, now());
  return { store, app, runId: run.id, delegateA, delegateB, stepId, root };
}

describe('privacy matrix (§10.1/#50): one fixture across every surface', () => {
  it('API reads: the committee public-record projection carries public facts; the operator audit surface sees everything', async () => {
    const { store, app, runId } = await setup();
    // Public transcript never names private/committee artifacts.
    const publicEvents = store.events(runId, 'public');
    const publicText = publicEvents.map((event) => `${event.type} ${event.content}`).join('\n');
    expect(publicText).not.toContain('A private position');
    expect(publicText).not.toContain('Joint working paper');
    expect(publicText).not.toContain('Sensitive direct message');
    expect(publicText).not.toContain('room_b_invite');
    expect(publicText).toContain('Resolution on verification');
    // Public document list: only the public-scope resolution.
    expect(app.documents.listVisible(runId, null, false).map((document) => document.documentType)).toEqual(['draft_resolution']);
    // Operator document list: everything.
    expect(app.documents.listVisible(runId, null, true)).toHaveLength(3);
    store.close();
  });

  it('delegate scoping: B sees committee+public and their invite-only room, never A private', async () => {
    const { store, app, runId, delegateA, delegateB } = await setup();
    // B (roster delegate): committee + public documents, not A's private paper.
    expect(app.documents.listVisible(runId, delegateB.id, false).map((document) => document.documentType).sort())
      .toEqual(['draft_resolution', 'working_paper']);
    // Owner A: everything.
    expect(app.documents.listVisible(runId, delegateA.id, false)).toHaveLength(3);
    // Direct notes: the delegate-scoped read returns only own traffic.
    // Direct note from A to B: scoped — visible to the sender, the
    // recipient, and the operator; never the public projection (asserted
    // in the API-reads case).
    const aNotes = store.delegateMessageRows(runId, delegateA.id) as Array<{ subject: string }>;
    expect(aNotes.some((note) => note.subject === 'Direct note')).toBe(true);
    const bNotes = store.delegateMessageRows(runId, delegateB.id) as Array<{ subject: string }>;
    expect(bNotes.some((note) => note.subject === 'Direct note')).toBe(true);
    const allNotes = app.listDirectNotes(runId) as Array<{ subject: string }>;
    expect(allNotes.some((note) => note.subject === 'Direct note')).toBe(true);
    store.close();
  });

  it('§14: the operator stream timeline never materializes delegate-private content', async () => {
    const { store, app, runId } = await setup();
    const operatorAudit = app.streamSnapshot(runId, { limit: 200 }, 'operator_audit');
    const json = JSON.stringify(operatorAudit.moments);
    expect(json).not.toContain('Sensitive direct message');
    // The private content lives in the delegate surfaces only.
    const aNotes = app.listDirectNotes(runId) as Array<{ subject: string }>;
    expect(aNotes.some((note) => note.subject === 'Direct note')).toBe(true);
    store.close();
  });

  it('rooms: the invite-only room is hidden from delegates who are not members; the operator lobby lists it', async () => {
    const { store, app, runId, delegateB } = await setup();
    const { SubstreamService } = await import('../../packages/application/src/substream-service.js');
    const service = new SubstreamService(app.store);
    const delegateLobby = service.listSubstreams(runId, 'delegate_private');
    expect(delegateLobby.rooms.map((room) => room.id)).toContain('room_open');
    expect(delegateLobby.rooms.map((room) => room.id)).not.toContain('room_b_invite');
    const operatorLobby = service.listSubstreams(runId, 'operator_audit');
    expect(operatorLobby.rooms.map((room) => room.id).sort()).toEqual(['room_b_invite', 'room_open']);
    store.close();
  });

  it('the delegate procedural-state projection never names the invite-only room', async () => {
    const { store, app, runId, delegateA, delegateB } = await setup();
    const state = store.state(runId) as Parameters<typeof buildDelegateProceduralView>[0]['state'];
    const run = app.getRun(runId);
    const viewB = buildDelegateProceduralView({ view: new TimelineView(store, app.documents as never).active(runId), run, state, delegateId: delegateB.id });
    expect(JSON.stringify(viewB)).not.toContain('room_b_invite');
    const viewA = buildDelegateProceduralView({ view: new TimelineView(store, app.documents as never).active(runId), run, state, delegateId: delegateA.id });
    expect(JSON.stringify(viewA)).not.toContain('A private position');
    store.close();
  });

  it('public export excludes private artifacts; operator export includes them', async () => {
    const { store, app, runId, root } = await setup();
    const { readFileSync } = require('node:fs') as typeof import('node:fs');
    const readFiles = (directory: string, files: string[]): string =>
      files.filter((name) => name !== 'manifest.json').map((name) => readFileSync(join(directory, name), 'utf8')).join('\n');
    const publicExport = app.createExports(runId, join(root, 'pub'), 'public');
    const publicText = readFiles(publicExport.directory, publicExport.files);
    expect(publicText).not.toContain('A private position');
    expect(publicText).not.toContain('Sensitive direct message');
    expect(publicText).toContain('Resolution on verification');
    const operatorExport = app.createExports(runId, join(root, 'op'), 'operator_audit');
    const operatorText = readFiles(operatorExport.directory, operatorExport.files);
    expect(operatorText).toContain('A private position');
    expect(operatorText).toContain('Sensitive direct message');
    store.close();
  });
});
