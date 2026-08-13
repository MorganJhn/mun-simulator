/**
 * PRIV-02: delegates receive one authoritative, scoped projection of
 * procedural state (§8 of the audit remediation).
 *
 * The engine state carries identifiers that must never reach a delegate:
 * invite-only deliberation rooms the delegate cannot discover, other
 * delegates' private documents, committee documents the visibility policy
 * withholds. This suite proves the projection and the two delegate-facing
 * surfaces (the "Procedure snapshot" prompt block via the recording
 * provider, and the inspect_current_state tool) never name them.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { HarnessDatabase, SqliteDocumentRepository, SqliteWorkerLeaseRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { TimelineView } from '../../packages/application/src/timeline-view.js';
import { DelegateToolExecutor } from '../../packages/application/src/tool-executor.js';
import { buildDelegateProceduralView } from '../../packages/application/src/delegate-procedural-view.js';
import type { ProceduralState } from '../../packages/application/src/step-committer.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult, type TokenCountMethod } from '../../packages/providers/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

/** Fenced direct commit of a document proposal, mirroring a phase handler
 * at settlement time (creates a real attempt + worker lease). */
function commitDocument(store: HarnessDatabase, runId: string, events: unknown[], effects: unknown): void {
  const run = store.getRun(runId)!;
  const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
  const attemptId = `sat_${runHash}_${String(run.stepSeq + 1).padStart(10, '0')}_e1_r1`;
  const owner = `worker-${runHash}`;
  const leases = new SqliteWorkerLeaseRepository(store.db);
  const acquired = leases.acquire({ runId, owner, ttlMs: 30_000, now: new Date().toISOString() });
  if (!acquired.ok) throw new Error('Test lease unavailable');
  try {
    store.insertAttempt(attemptId, runId, null, run.stepSeq + 1, run.phase, 'document.created', 'running', owner, acquired.epoch, 0, null, new Date().toISOString(), null, null);
    store.setActiveAttempt(runId, attemptId, owner);
    store.commitStep(runId, 'document.created', 'document.created', { phase: run.phase, state: store.state(runId), events: events as never[], effects: effects as never, attempt: { id: attemptId } });
  } finally {
    leases.release(runId, owner, acquired.epoch);
  }
}

/** Insert a deliberation room exactly as a committed room-creation effect
 * would (schema-identical column set; record_state 'committed'). */
function insertRoom(store: HarnessDatabase, runId: string, room: { id: string; kind: string; title: string; purpose: string; access: string; status: string; createdBy: string; host: string | null; maxMembers: number; totalTurnLimit: number; stepSeq: number }): void {
  store.db.prepare(
    "INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,?,NULL,'committed',?)",
  ).run(room.id, runId, room.kind, room.title, room.purpose, room.access, 'persistent', room.status, room.createdBy, room.host, null, null, room.maxMembers, room.totalTurnLimit, room.stepSeq, new Date().toISOString());
  const branchId = (store.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(runId) as { branchId: string }).branchId;
  store.db.prepare('INSERT INTO deliberation_room_branch_heads(run_id,branch_id,room_id,status,latest_room_seq,turns_used,idle_cycles,closed_step_seq,updated_step_id) VALUES(?,?,?,?,0,0,0,NULL,NULL)')
    .run(runId, branchId, room.id, room.status);
}

function insertMembership(store: HarnessDatabase, runId: string, id: string, roomId: string, delegateId: string, stepSeq: number): void {
  store.db.prepare("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,?,?,?,?,NULL,?)")
    .run(id, roomId, delegateId, 'member', 'active', null, stepSeq, new Date().toISOString());
  const branchId = (store.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(runId) as { branchId: string }).branchId;
  store.db.prepare('INSERT INTO deliberation_room_membership_branch_heads(run_id,branch_id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,NULL,?,NULL,NULL)')
    .run(runId, branchId, roomId, delegateId, 'member', 'active', stepSeq);
}


/** Pass-through adapter that records every user message per delegate. */
class RecordingProvider implements ProviderAdapter {
  readonly id = 'recording';
  readonly captured: Array<{ delegateId: string; content: string }> = [];
  constructor(private readonly inner: ProviderAdapter) {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    for (const message of input.messages ?? []) if (message.role === 'user') this.captured.push({ delegateId: input.delegateId, content: message.content });
    return this.inner.complete(input);
  }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return this.inner.countTokens(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

async function boot(seed: string) {
  const root = mkdtempSync(join(tmpdir(), 'mun-priv02-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed });
  return { store, app, run, root };
}

function unmoderatedState(roomIds: string[], workingPaperIds: string[]): ProceduralState {
  return {
    prepared: [],
    preparationContinuations: {},
    preparationFinalizations: {},
    preparationSourceReads: {},
    motionIds: ['m_1'],
    orderedMotionIds: ['m_1'],
    motionCursor: 0,
    selectedMotionId: 'm_1',
    sessionCount: 1,
    activeSession: {
      id: 'sess_unmod_1',
      kind: 'unmoderated_caucus',
      stage: 'rooms_active',
      status: 'active',
      topic: 'Draft the annex',
      totalSeconds: 300,
      remainingSeconds: 240,
      origin: { type: 'passed_motion', motionId: 'm_1' },
      suspendedPhase: 'motion_window',
      returnPhase: 'motion_window',
      openedStepSeq: 10,
      purpose: 'Draft the annex',
      cycle: 1,
      maxCycles: 3,
      secondsPerCycle: 60,
      activeRoomIds: roomIds,
      dormantRoomIds: [],
      workingPaperIds,
      finalCycle: false,
      dispatchedTurnsThisCycle: 0,
      messagesThisCycle: 0,
      roomlessTurnsUsedThisCycle: 0,
    },
  };
}

describe('PRIV-02: buildDelegateProceduralView scopes rooms and documents per delegate', () => {
  it('drops invite-only room ids the delegate cannot discover and other delegates\' private documents', async () => {
    const { store, app, run } = await boot('priv02-projection');
    const delegates = store.delegates(run.id);
    const a = delegates[0]!;
    const b = delegates[1]!;
    // Rooms: open (A member), invite_only (A NOT a member).
    insertRoom(store, run.id, { id: 'room_open_1', kind: 'negotiation', title: 'Open room', purpose: 'Open', access: 'open', status: 'active', createdBy: a.id, host: a.id, maxMembers: 4, totalTurnLimit: 10, stepSeq: 1 });
    insertRoom(store, run.id, { id: 'room_bloc_1', kind: 'bloc', title: 'Bloc room', purpose: 'Bloc', access: 'invite_only', status: 'active', createdBy: b.id, host: b.id, maxMembers: 2, totalTurnLimit: 10, stepSeq: 1 });
    insertMembership(store, run.id, 'mem_open_a', 'room_open_1', a.id, 1);
    insertMembership(store, run.id, 'mem_bloc_b', 'room_bloc_1', b.id, 1);

    // Documents: private (owned by B), committee working paper, public resolution.
    const docs = app.documents;
    const privateDoc = docs.createDocument({ runId: run.id, delegateId: b.id, documentType: 'position_paper', title: 'B private', topic: 'B private', context: 'preparation' });
    commitDocument(store, run.id, privateDoc.events, privateDoc.effects);
    const committeeDoc = docs.createDocument({ runId: run.id, delegateId: a.id, documentType: 'working_paper', title: 'Joint paper', topic: 'Joint', context: 'preparation' });
    commitDocument(store, run.id, committeeDoc.events, committeeDoc.effects);
    const publicDoc = docs.createDocument({ runId: run.id, delegateId: a.id, documentType: 'draft_resolution', title: 'Resolution', topic: 'Resolution', context: 'preparation' });
    commitDocument(store, run.id, publicDoc.events, publicDoc.effects);
    const privateId = privateDoc.effects.documentCreates![0]!.id;
    const committeeId = committeeDoc.effects.documentCreates![0]!.id;
    const publicId = publicDoc.effects.documentCreates![0]!.id;

    const state = unmoderatedState(['room_open_1', 'room_bloc_1'], [privateId, committeeId, publicId]);
    const projected = buildDelegateProceduralView({ view: new TimelineView(store, new SqliteDocumentRepository(store.db)).active(run.id), run, state, delegateId: a.id });

    expect(projected.activeSession?.kind).toBe('unmoderated_caucus');
    const session = projected.activeSession as Extract<ProceduralState['activeSession'], { kind: 'unmoderated_caucus' }>;
    // A keeps the open room, loses the bloc room.
    expect(session.activeRoomIds).toEqual(['room_open_1']);
    expect(JSON.stringify(projected)).not.toContain('room_bloc_1');
    // A keeps committee + public documents, loses B's private paper.
    expect(session.workingPaperIds.sort()).toEqual([committeeId, publicId].sort());
    expect(JSON.stringify(projected)).not.toContain(privateId);
    // Public procedural facts survive.
    expect(session.topic).toBe('Draft the annex');
    expect(session.cycle).toBe(1);
    store.close();
  });

  it('keeps everything for a member of the invite-only room', async () => {
    const { store, app, run } = await boot('priv02-member');
    // Commit one real step so created_step_seq/joined_step_seq resolve onto
    // the active branch's lineage (rooms are only visible when their owning
    // step is committed — §timeline-062).
    await app.advanceOneStep(run.id);
    const delegates = store.delegates(run.id);
    const b = delegates[1]!;
    insertRoom(store, run.id, { id: 'room_bloc_1', kind: 'bloc', title: 'Bloc room', purpose: 'Bloc', access: 'invite_only', status: 'active', createdBy: b.id, host: b.id, maxMembers: 2, totalTurnLimit: 10, stepSeq: 1 });
    insertMembership(store, run.id, 'mem_bloc_b', 'room_bloc_1', b.id, 1);
    const projected = buildDelegateProceduralView({ view: new TimelineView(store, new SqliteDocumentRepository(store.db)).active(run.id), run, state: unmoderatedState(['room_bloc_1'], []), delegateId: b.id });
    expect((projected.activeSession as Extract<ProceduralState['activeSession'], { kind: 'unmoderated_caucus' }>).activeRoomIds).toEqual(['room_bloc_1']);
    store.close();
  });
});

describe('PRIV-02: inspect_current_state returns the projected view', () => {
  it('never names undiscoverable rooms or private documents in the tool result', async () => {
    const { store, app, run } = await boot('priv02-inspect');
    const delegates = store.delegates(run.id);
    const a = delegates[0]!;
    const b = delegates[1]!;
    insertRoom(store, run.id, { id: 'room_bloc_1', kind: 'bloc', title: 'Bloc room', purpose: 'Bloc', access: 'invite_only', status: 'active', createdBy: b.id, host: b.id, maxMembers: 2, totalTurnLimit: 10, stepSeq: 1 });
    insertMembership(store, run.id, 'mem_bloc_b', 'room_bloc_1', b.id, 1);
    const privateDoc = app.documents.createDocument({ runId: run.id, delegateId: b.id, documentType: 'position_paper', title: 'B private', topic: 'B private', context: 'preparation' });
    const privateId = privateDoc.effects.documentCreates![0]!.id;

    // Craft the engine state exactly as the unmoderated-caucus reducer leaves it.
    const state = unmoderatedState(['room_bloc_1'], [privateId]);
    store.db.prepare('UPDATE runs SET state_json=? WHERE id=?').run(JSON.stringify(state), run.id);

    const tool = new DelegateToolExecutor(store, run.id, a.id);
    const result = tool.inspectCurrentState();
    expect(result.ok).toBe(true);
    const json = JSON.stringify(result.ok ? result.data : null);
    expect(json).not.toContain('room_bloc_1');
    expect(json).not.toContain(privateId);
    expect(json).toContain('Draft the annex');
    store.close();
  });
});

describe('PRIV-02: delegate prompts never carry hidden identifiers (end-to-end)', () => {
  it('full substream run: no captured prompt names the invite-only bloc room for non-members', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-priv02-e2e-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const { SimulationEngine } = await import('../../packages/application/src/simulation-engine.js');
    // The factory must mirror engineFor: the mock adapter receives the
    // run's mockScripting so the scripted unmoderated motions actually fire.
    let recording: RecordingProvider | undefined;
    let appRef: HarnessApplication | undefined;
    const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'), undefined, {
      engineFactory: (config) => {
        recording ??= new RecordingProvider(new DeterministicMockAdapter(config.mockProfile, config.mockScripting ?? {}));
        return new SimulationEngine(store, recording, appRef!.spine);
      },
    });
    appRef = app;
    const scripting = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [index + 1, { motionType: 'unmoderated_caucus' as const, purpose: 'Draft the verification annex', totalDurationSeconds: 300 }]),
    );
    const run = await app.createRun({ scenarioId: 'substream-2024', mode: 'mock', mockProfile: 'happy_path', seed: 'dbg-rooms', mockScripting: { motionByRosterPosition: scripting } });
    let done = await app.runToPause(run.id);
    let guard = 0;
    while (done.status !== 'completed') {
      done = await app.runToPause(run.id);
      if (++guard > 900) throw new Error('run did not complete');
    }

    // The invite-only bloc room and its members.
    const bloc = store.db.prepare("SELECT id FROM deliberation_rooms WHERE run_id=? AND access='invite_only'").get(run.id) as { id: string } | undefined;
    expect(bloc).toBeDefined();
    const members = new Set(
      (store.db.prepare('SELECT delegate_id FROM deliberation_room_memberships WHERE room_id=?').all(bloc!.id) as Array<{ delegate_id: string }>).map((row) => row.delegate_id),
    );
    const nonMembers = store.delegates(run.id).filter((delegate) => !members.has(delegate.id));
    expect(nonMembers.length).toBeGreaterThan(0);

    const blocId = bloc!.id;
    const prompts = recording!.captured;
    expect(prompts.length).toBeGreaterThan(0);
    // A member's own room context legitimately names their room; a
    // non-member's prompts must never contain the invite-only bloc id.
    const nonMemberPrompts = prompts.filter((entry) => nonMembers.some((delegate) => delegate.id === entry.delegateId));
    expect(nonMemberPrompts.length).toBeGreaterThan(0);
    for (const entry of nonMemberPrompts) expect(entry.content).not.toContain(blocId);
    // Sanity: the bloc room id exists in the world (members see it).
    const memberPrompts = prompts.filter((entry) => members.has(entry.delegateId));
    expect(memberPrompts.some((entry) => entry.content.includes(blocId))).toBe(true);
    store.close();
  });
});
