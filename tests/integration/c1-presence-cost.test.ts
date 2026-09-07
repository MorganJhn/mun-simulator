// C1: presence-gated public feed + on-join message watermark (§backroom
// convergence C1). TDD: RED first — both tests fail on the pre-C1 code.
// WATERMARK pins: the delegate-facing message transport never returns
// messages committed before the caller joined (room_seq >= entered_at_room_seq).
// FEED GATE pins: a delegate whose presence is inside a room gets no
// main-room public-feed tail in the assembled prompt ("New public events"
// is None. for in-room delegates); a delegate on the floor still sees it.
// Fixture pattern follows substream-pagination.test.ts: a real run + a
// committed room, then message rows inserted as the commit path writes them.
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
import { SubstreamService } from '../../packages/application/src/substream-service.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import { sha256Canonical } from '../../packages/domain/src/canonical-json.js';

const ROOT = resolve(process.cwd(), 'tests/fixtures/scenarios');

function harness(): { store: HarnessDatabase; app: HarnessApplication; executor: ActivityExecutor } {
  const root = mkdtempSync(join(tmpdir(), 'mun-c1-'));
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

/** Insert a message row exactly as the committed room-message effect does. */
function insertMessage(store: HarnessDatabase, runId: string, roomId: string, seq: number, senderId: string, text: string): void {
  const committedStepId = store.latestCommittedStepId(runId)!;
  store.db.prepare(
    "INSERT INTO deliberation_room_messages(id,run_id,room_id,room_seq,sender_delegate_id,text,text_hash,based_on_room_seq,reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,referenced_clause_ids_json,response_requested,controller_type,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,NULL,'[]','[]','[]',0,'agent',?,?)",
  ).run(`rmsg_${roomId}_${String(seq).padStart(10, '0')}`, runId, roomId, seq, senderId, text, sha256Canonical({ text }), 0, committedStepId, new Date().toISOString());
  store.db.prepare('UPDATE deliberation_rooms SET latest_room_seq=? WHERE id=?').run(seq, roomId);
}

function insertRoom(store: HarnessDatabase, runId: string, hostId: string): void {
  store.db.prepare(
    "INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,?,NULL,'committed',?)",
  ).run('room_c1', runId, 'negotiation', 'Room', 'Purpose', 'open', 'persistent', 'active', hostId, hostId, null, null, 4, 10, 1, new Date().toISOString());
}

describe('§C1 presence-cost: on-join watermark + presence-gated public feed', () => {
  it('WATERMARK: the delegate message transport hides messages committed before the caller joined', async () => {
    const { store, app } = harness();
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'c1-watermark' });
    await app.advanceOneStep(run.id); // a committed step exists for FKs
    const service = new SubstreamService(store);
    const delegates = store.delegates(run.id);
    const host = delegates[0]!;
    const late = delegates[1]!;
    insertRoom(store, run.id, host.id);
    // Host joins at seq 0 (was there from the start); late joiner joins at seq 3.
    for (const [delegate, joinSeq] of [[host, 0], [late, 3]] as const) {
      store.db.prepare("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,'member','active',NULL,?,NULL,?)")
        .run(`mem_${delegate.id}`, 'room_c1', delegate.id, 1, new Date().toISOString());
      store.db.prepare('INSERT INTO delegate_room_presence(run_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq) VALUES(?,?,?,?,?) ON CONFLICT(run_id,delegate_id) DO UPDATE SET active_room_id=excluded.active_room_id,entered_at_room_seq=excluded.entered_at_room_seq,updated_step_seq=excluded.updated_step_seq')
        .run(run.id, delegate.id, 'room_c1', joinSeq, 1);
    }
    for (const seq of [1, 2, 3, 4, 5]) insertMessage(store, run.id, 'room_c1', seq, host.id, `message ${seq}`);

    // Host reads the full thread (entered at seq 0).
    const hostPage = service.listMessagesPage(run.id, 'room_c1', 'delegate_private', host.id, { limit: 100 });
    expect(hostPage.messages.map((m) => m.roomSeq)).toEqual([1, 2, 3, 4, 5]);
    // Late joiner (entered at seq 3) sees only seq >= 3; no pager into pre-join history.
    const latePage = service.listMessagesPage(run.id, 'room_c1', 'delegate_private', late.id, { limit: 100 });
    expect(latePage.messages.map((m) => m.roomSeq)).toEqual([3, 4, 5]);
    expect(latePage.hasOlder).toBe(false);
    // Operator audit reads the full thread.
    const audit = service.listMessagesPage(run.id, 'room_c1', 'operator_audit', undefined, { limit: 200 });
    expect(audit.messages.map((m) => m.roomSeq)).toEqual([1, 2, 3, 4, 5]);
    store.close();
  });

  it('FEED GATE: a delegate inside a room gets an empty public-feed tail in the room-turn prompt', async () => {
    const { store, app, executor } = harness();
    // Intervals off: this test seeds its own room presence — engine backroom
    // rounds would race the drive and put the control delegate in a room.
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'c1-feedgate', diplomacy: { enabled: false, intervalTurns: 8, delegatesPerRound: 2 }, messaging: { enabled: false, mode: 'round_robin', intervalTurns: 8 } });
    // Drive until public events exist (they start ~step 9 on this fixture).
    for (let i = 0; i < 30; i += 1) {
      await app.advanceOneStep(run.id);
      const n = store.db.prepare("SELECT COUNT(*) n FROM trace_events WHERE run_id=? AND visibility='public'").get(run.id) as { n: number };
      if (n.n > 0) break;
    }
    const delegates = store.delegates(run.id);
    const host = delegates[0]!;
    insertRoom(store, run.id, host.id);
    store.db.prepare("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,'host','active',NULL,?,NULL,?)")
      .run(`mem_${host.id}`, 'room_c1', host.id, 1, new Date().toISOString());
    store.db.prepare('INSERT INTO delegate_room_presence(run_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq) VALUES(?,?,?,?,?) ON CONFLICT(run_id,delegate_id) DO UPDATE SET active_room_id=excluded.active_room_id,entered_at_room_seq=excluded.entered_at_room_seq,updated_step_seq=excluded.updated_step_seq')
      .run(run.id, host.id, 'room_c1', 0, 1);
    const runv = app.getRun(run.id);
    const outside = delegates.find((d) => d.id !== host.id)!;
    // In-room delegate's room-turn prompt: public feed must be empty.
    // (prompts is private; the test reaches it through the executor seam.)
    const prompts = (executor as unknown as { prompts: { buildPrompt(...args: unknown[]): Array<{ role: string; content: string }> } }).prompts;
    const inPrompt = prompts.buildPrompt(runv, host, 'substream_room_turn', `opp_room_${run.id}_step_0000000002_room_room_c1_${host.id}`, undefined, ['submit_room_turn']);
    const inUser = inPrompt.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    const inMarker = inUser.indexOf('New public events:');
    expect(inMarker).toBeGreaterThan(-1);
    expect(inUser.slice(inMarker, inMarker + 24)).toMatch(/New public events:\s*None\./);
    // Floor delegate's motion prompt: public feed must still carry events.
    const outPrompt = prompts.buildPrompt(runv, outside, 'motion_intent', `opp_motion_probe_${outside.id}`, undefined, ['raise_motion', 'end_turn']);
    const outUser = outPrompt.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    const outMarker = outUser.indexOf('New public events:');
    expect(outMarker).toBeGreaterThan(-1);
    expect(outUser.slice(outMarker, outMarker + 24)).not.toMatch(/New public events:\s*None\./);
    store.close();
  });
});
