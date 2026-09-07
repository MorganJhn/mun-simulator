// C2: the agent groupchat surface (§backroom convergence C2). TDD: RED
// first. Pins:
// 1. TRANSCRIPT: substream_room_turn prompts embed a watermarked chat-style
//    transcript (messages with room_seq >= the delegate's on-join watermark,
//    latest 10, {seq, sender, text} lines) — the groupchat view.
// 2. LOBBY: ROOM_CONTEXT discoverableRooms lists every active room the
//    delegate is NOT in — invite_only included but WITHOUT member lists —
//    so delegates know a private bloc exists and that it is private (MUN
//    information, user design point 6).
// 3. READ TOOL: read_room_messages {room_id, after_seq?, limit?} returns
//    messages with room_seq > after_seq AND >= the caller's watermark,
//    membership-gated; operator-audit parity is separate (C1 transport).
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteDocumentRepository } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { ActivityExecutor } from '../../packages/application/src/activity-executor.js';
import { RuntimeEventService } from '../../packages/application/src/runtime-event-service.js';
import { SqliteRuntimeDeliveryBroker } from '../../packages/application/src/runtime-delivery-broker.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DelegateToolExecutor } from '../../packages/application/src/tool-executor.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import { sha256Canonical } from '../../packages/domain/src/canonical-json.js';

const ROOT = resolve(process.cwd(), 'tests/fixtures/scenarios');

function harness(): { store: HarnessDatabase; app: HarnessApplication; executor: ActivityExecutor } {
  const root = mkdtempSync(join(tmpdir(), 'mun-c2-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const provider = new DeterministicMockAdapter('happy_path');
  const app = new HarnessApplication(store, ROOT, join(root, 'exports'), undefined, {
    engineFactory: () => new SimulationEngine(store, provider),
  });
  const eventStore = (app as unknown as { spine: { store: unknown } }).spine.store;
  const broker = new SqliteRuntimeDeliveryBroker(eventStore as never);
  const executor = new ActivityExecutor(store, new RuntimeEventService(eventStore as never, broker), provider);
  return { store, app, executor };
}

function insertMessage(store: HarnessDatabase, runId: string, roomId: string, seq: number, senderId: string, text: string): void {
  const committedStepId = store.latestCommittedStepId(runId)!;
  store.db.prepare(
    "INSERT INTO deliberation_room_messages(id,run_id,room_id,room_seq,sender_delegate_id,text,text_hash,based_on_room_seq,reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,referenced_clause_ids_json,response_requested,controller_type,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,NULL,'[]','[]','[]',0,'agent',?,?)",
  ).run(`rmsg_${roomId}_${String(seq).padStart(10, '0')}`, runId, roomId, seq, senderId, text, sha256Canonical({ text }), 0, committedStepId, new Date().toISOString());
  store.db.prepare('UPDATE deliberation_rooms SET latest_room_seq=? WHERE id=?').run(seq, roomId);
}

describe('§C2 groupchat surface: transcript + lobby + read_room_messages', () => {
  it('TRANSCRIPT: the room-turn prompt embeds a watermarked chat transcript', async () => {
    const { store, app, executor } = harness();
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'c2-transcript' });
    for (let i = 0; i < 3; i += 1) await app.advanceOneStep(run.id);
    const delegates = store.delegates(run.id);
    const host = delegates[0]!;
    const late = delegates[1]!;
    store.db.prepare(
      "INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,?,NULL,'committed',?)",
    ).run('room_c2', run.id, 'bloc', 'Space security bloc', 'Coordinate the bloc position.', 'open', 'persistent', 'active', host.id, host.id, null, null, 4, 10, 1, new Date().toISOString());
    // Host present from seq 0; late joiner present from seq 3.
    for (const [delegate, joinSeq] of [[host, 0], [late, 3]] as const) {
      store.db.prepare("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,'member','active',NULL,?,NULL,?)")
        .run(`mem_${delegate.id}`, 'room_c2', delegate.id, 1, new Date().toISOString());
      store.db.prepare('INSERT INTO delegate_room_presence(run_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq) VALUES(?,?,?,?,?) ON CONFLICT(run_id,delegate_id) DO UPDATE SET active_room_id=excluded.active_room_id,entered_at_room_seq=excluded.entered_at_room_seq,updated_step_seq=excluded.updated_step_seq')
        .run(run.id, delegate.id, 'room_c2', joinSeq, 1);
    }
    for (const seq of [1, 2, 3, 4, 5]) insertMessage(store, run.id, 'room_c2', seq, host.id, `message ${seq}`);

    const runv = app.getRun(run.id);
    const prompts = (executor as unknown as { prompts: { buildPrompt(...args: unknown[]): Array<{ role: string; content: string }> } }).prompts;
    const inPrompt = prompts.buildPrompt(runv, host, 'substream_room_turn', `opp_room_${run.id}_step_0000000004_room_room_c2_${host.id}`, undefined, ['submit_room_turn']);
    const inUser = inPrompt.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    const ctxStart = inUser.indexOf('ROOM_CONTEXT ');
    expect(ctxStart).toBeGreaterThan(-1);
    const ctxEnd = inUser.indexOf('\n', ctxStart);
    const context = JSON.parse(inUser.slice(ctxStart + 'ROOM_CONTEXT '.length, ctxEnd)) as { transcript?: Array<{ seq: number; sender: string; text: string }> };
    // Host (watermark 0) sees the full recent transcript, chat-line shaped.
    expect(Array.isArray(context.transcript)).toBe(true);
    expect(context.transcript!.map((line) => line.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(context.transcript![0]).toMatchObject({ seq: 1, sender: host.id, text: 'message 1' });
    // Late joiner (watermark 3) sees only seq >= 3.
    const latePrompt = prompts.buildPrompt(runv, late, 'substream_room_turn', `opp_room_${run.id}_step_0000000004_room_room_c2_${late.id}`, undefined, ['submit_room_turn']);
    const lateUser = latePrompt.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    const lateStart = lateUser.indexOf('ROOM_CONTEXT ');
    const lateContext = JSON.parse(lateUser.slice(lateStart + 'ROOM_CONTEXT '.length, lateUser.indexOf('\n', lateStart))) as { transcript?: Array<{ seq: number }> };
    expect(lateContext.transcript!.map((line) => line.seq)).toEqual([3, 4, 5]);
    store.close();
  });

  it('LOBBY: invite_only rooms appear in discoverableRooms flagged private, without member lists', async () => {
    const { store, app, executor } = harness();
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'c2-lobby' });
    for (let i = 0; i < 3; i += 1) await app.advanceOneStep(run.id);
    const delegates = store.delegates(run.id);
    const host = delegates[0]!;
    const outsider = delegates[2]!;
    store.db.prepare(
      "INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,?,NULL,'committed',?)",
    ).run('room_open', run.id, 'negotiation', 'Open negotiation', 'Talk.', 'open', 'ephemeral', 'active', host.id, host.id, null, null, 4, 0, 1, new Date().toISOString());
    store.db.prepare(
      "INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,?,NULL,'committed',?)",
    ).run('room_bloc', run.id, 'bloc', 'Quiet bloc', 'Bloc coordination.', 'invite_only', 'ephemeral', 'active', host.id, host.id, null, null, 4, 0, 1, new Date().toISOString());
    // Host is a member of the bloc room only; outsider is in neither.
    store.db.prepare("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,'host','active',NULL,?,NULL,?)")
      .run(`mem_${host.id}`, 'room_bloc', host.id, 1, new Date().toISOString());
    // The outsider's prompt must discover BOTH rooms: the open one and the
    // private one (flagged, no member list).
    const runv = app.getRun(run.id);
    const prompts = (executor as unknown as { prompts: { buildPrompt(...args: unknown[]): Array<{ role: string; content: string }> } }).prompts;
    const prompt = prompts.buildPrompt(runv, outsider, 'substream_room_turn', `opp_room_${run.id}_step_0000000004_room_none_${outsider.id}`, undefined, ['submit_room_turn']);
    const user = prompt.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    const ctxStart = user.indexOf('ROOM_CONTEXT ');
    const context = JSON.parse(user.slice(ctxStart + 'ROOM_CONTEXT '.length, user.indexOf('\n', ctxStart))) as { discoverableRooms?: Array<{ id: string; access?: string; memberIds?: string[] }> };
    const ids = context.discoverableRooms!.map((room) => room.id);
    expect(ids).toContain('room_open');
    expect(ids).toContain('room_bloc');
    const bloc = context.discoverableRooms!.find((room) => room.id === 'room_bloc')!;
    expect(bloc.access).toBe('invite_only');
    expect(bloc).not.toHaveProperty('memberIds');
    store.close();
  });

  it('READ TOOL: read_room_messages returns membership-gated, watermarked pages', async () => {
    const { store, app } = harness();
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'c2-readtool' });
    await app.advanceOneStep(run.id);
    const delegates = store.delegates(run.id);
    const host = delegates[0]!;
    const member = delegates[1]!;
    const stranger = delegates[2]!;
    store.db.prepare(
      "INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,?,NULL,'committed',?)",
    ).run('room_c2', run.id, 'negotiation', 'Room', 'Purpose.', 'open', 'persistent', 'active', host.id, host.id, null, null, 4, 10, 1, new Date().toISOString());
    for (const [delegate, joinSeq] of [[host, 0], [member, 3]] as const) {
      store.db.prepare("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,'member','active',NULL,?,NULL,?)")
        .run(`mem_${delegate.id}`, 'room_c2', delegate.id, 1, new Date().toISOString());
      store.db.prepare('INSERT INTO delegate_room_presence(run_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq) VALUES(?,?,?,?,?) ON CONFLICT(run_id,delegate_id) DO UPDATE SET active_room_id=excluded.active_room_id,entered_at_room_seq=excluded.entered_at_room_seq,updated_step_seq=excluded.updated_step_seq')
        .run(run.id, delegate.id, 'room_c2', joinSeq, 1);
    }
    for (const seq of [1, 2, 3, 4, 5]) insertMessage(store, run.id, 'room_c2', seq, host.id, `message ${seq}`);
    const tools = new DelegateToolExecutor(store, run.id, member.id);
    // Member with watermark 3: after_seq 3 → seq >= 4.
    const after = tools.readRoomMessages({ roomId: 'room_c2', afterSeq: 3, limit: 20 });
    expect(after.ok).toBe(true);
    const afterData = after as { ok: true; data: { messages: Array<{ roomSeq: number }> } };
    expect(afterData.data.messages.map((m) => m.roomSeq)).toEqual([4, 5]);
    // No after_seq → the tail ABOVE the watermark (last 20 ≥ 3).
    const tail = tools.readRoomMessages({ roomId: 'room_c2', limit: 20 });
    const tailData = tail as { ok: true; data: { messages: Array<{ roomSeq: number }> } };
    expect(tailData.data.messages.map((m) => m.roomSeq)).toEqual([3, 4, 5]);
    // A non-member is refused.
    const strangerTools = new DelegateToolExecutor(store, run.id, stranger.id);
    const denied = strangerTools.readRoomMessages({ roomId: 'room_c2', limit: 20 });
    expect(denied.ok).toBe(false);
    store.close();
  });
});
