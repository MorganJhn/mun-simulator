/**
 * §corrective S10 (SUB-01, §12.3/§12.8): substream message pagination —
 * ONE paged transport with three explicit modes:
 *
 *   - no args           → the LATEST tail (never the full thread);
 *   - before=<roomSeq>  → the preceding older page;
 *   - after=<roomSeq>   → only newer messages (live poll).
 *
 * The room detail never embeds the thread; every query is LIMIT-bounded and
 * the client never auto-chases history.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SubstreamService } from '../../packages/application/src/substream-service.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

interface Fixture {
  store: HarnessDatabase;
  service: SubstreamService;
  runId: string;
  roomId: string;
  host: { id: string };
}

async function boot(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'mun-sub01-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'sub01' });
  // A committed step exists so message rows satisfy the committed_step_id FK.
  await app.executeCommand(run.id, `sub01-${Date.now()}`, 'advance_one_step');
  const service = new SubstreamService(app.store);
  const delegates = store.delegates(run.id);
  const host = delegates[0]!;
  // Room + memberships + presence, exactly as a committed room effect writes them.
  store.db.prepare(
    "INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,?,NULL,'committed',?)",
  ).run('room_sub01', run.id, 'negotiation', 'Room', 'Purpose', 'open', 'persistent', 'active', host.id, host.id, null, null, 4, 10, 1, new Date().toISOString());
  const branchId = (store.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(run.id) as { branchId: string }).branchId;
  store.db.prepare('INSERT INTO deliberation_room_branch_heads(run_id,branch_id,room_id,status,latest_room_seq,turns_used,idle_cycles,closed_step_seq,updated_step_id) VALUES(?,?,?,?,0,0,0,NULL,NULL)')
    .run(run.id, branchId, 'room_sub01', 'active');
  for (const delegate of delegates) {
    store.db.prepare("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,?,?,?,?,NULL,?)")
      .run(`mem_${delegate.id}`, 'room_sub01', delegate.id, 'member', 'active', null, 1, new Date().toISOString());
    store.db.prepare('INSERT INTO deliberation_room_membership_branch_heads(run_id,branch_id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,updated_step_id) VALUES(?,?,?,?,?,?,NULL,1,NULL,NULL)')
      .run(run.id, branchId, 'room_sub01', delegate.id, 'member', 'active');
    store.db.prepare('INSERT INTO delegate_room_presence(run_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq) VALUES(?,?,?,0,?) ON CONFLICT(run_id,delegate_id) DO UPDATE SET active_room_id=excluded.active_room_id,entered_at_room_seq=excluded.entered_at_room_seq,updated_step_seq=excluded.updated_step_seq')
      .run(run.id, delegate.id, 'room_sub01', 1);
    store.db.prepare('INSERT INTO delegate_room_presence_branch_heads(run_id,branch_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq,updated_step_id) VALUES(?,?,?, ?,0,1,NULL)')
      .run(run.id, branchId, delegate.id, 'room_sub01');
  }
  return { store, service, runId: run.id, roomId: 'room_sub01', host };
}

/** Insert a message row (mimics the committed message effect). */
function insertMessages(store: HarnessDatabase, runId: string, roomId: string, senderId: string, startSeq: number, count: number): void {
  const committedStepId = store.latestCommittedStepId(runId) ?? `step_${startSeq}`;
  const insert = store.db.prepare(
    "INSERT INTO deliberation_room_messages(id,run_id,branch_id,room_id,room_seq,sender_delegate_id,text,text_hash,based_on_room_seq,reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,referenced_clause_ids_json,response_requested,controller_type,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,NULL,'[]','[]','[]',0,'agent',?,?)",
  );
  for (let index = 0; index < count; index += 1) {
    const seq = startSeq + index;
    const branchId = (store.db.prepare('SELECT branch_id AS branchId FROM resolution_steps WHERE id=?').get(committedStepId) as { branchId: string }).branchId;
    insert.run(`msg_${seq}`, runId, branchId, roomId, seq, senderId, `message ${seq}`, `hash-${seq}`, 0, committedStepId, new Date().toISOString());
  }
  store.db.prepare('UPDATE deliberation_room_branch_heads SET latest_room_seq=? WHERE run_id=? AND room_id=? AND branch_id=(SELECT active_branch_id FROM runs WHERE id=?)')
    .run(startSeq + count - 1, runId, roomId, runId);
}

describe('§corrective S10: substream message paging (SUB-01)', () => {
  it('room detail never embeds the thread; empty rooms return an empty tail', async () => {
    const { service, runId, roomId } = await boot();
    const detail = service.getSubstream(runId, roomId, 'operator_audit');
    expect((detail as { messages?: unknown }).messages).toBeUndefined();
    const tail = service.listMessagesPage(runId, roomId, 'operator_audit', undefined, { limit: 200 });
    expect(tail).toEqual({ messages: [], oldestRoomSeq: null, latestRoomSeq: 0, hasOlder: false, hasNewer: false, nextBefore: null, nextAfter: 0 });
  });

  it('the tail returns the LATEST messages, ascending, never the full history', async () => {
    const { store, service, runId, roomId, host } = await boot();
    insertMessages(store, runId, roomId, host.id, 1, 5);
    const tail = service.listMessagesPage(runId, roomId, 'operator_audit', undefined, { limit: 200 });
    expect(tail.messages.map((message) => message.roomSeq)).toEqual([1, 2, 3, 4, 5]);
    expect(tail.latestRoomSeq).toBe(5);
    expect(tail.hasOlder).toBe(false);
    expect(tail.nextBefore).toBeNull();
    expect(tail.hasNewer).toBe(false);
  });

  it('with more messages than the limit, the tail is the newest page and hasOlder is exact', async () => {
    const { store, service, runId, roomId, host } = await boot();
    insertMessages(store, runId, roomId, host.id, 1, 250);
    const tail = service.listMessagesPage(runId, roomId, 'operator_audit', undefined, { limit: 200 });
    expect(tail.messages.map((message) => message.roomSeq)).toEqual([51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 190, 191, 192, 193, 194, 195, 196, 197, 198, 199, 200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227, 228, 229, 230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250]);
    expect(tail.hasOlder).toBe(true);
    expect(tail.nextBefore).toBe(51);
    // A single before-page walks the ENTIRE older history in bounded pages.
    const older = service.listMessagesPage(runId, roomId, 'operator_audit', undefined, { before: 51, limit: 200 });
    expect(older.messages.map((message) => message.roomSeq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50]);
    expect(older.hasOlder).toBe(false);
    expect(older.nextBefore).toBeNull();
    expect(older.hasNewer).toBe(true); // the tail page sits above
  });

  it('the poll mode returns ONLY messages after the cursor and never refetches history', async () => {
    const { store, service, runId, roomId, host } = await boot();
    insertMessages(store, runId, roomId, host.id, 1, 100);
    const tail = service.listMessagesPage(runId, roomId, 'operator_audit', undefined, { limit: 200 });
    // Poll at the newest seen: nothing new.
    let poll = service.listMessagesPage(runId, roomId, 'operator_audit', undefined, { after: tail.latestRoomSeq, limit: 200 });
    expect(poll.messages).toHaveLength(0);
    expect(poll.hasNewer).toBe(false);
    // 60 messages arrive; the poll returns exactly those.
    insertMessages(store, runId, roomId, host.id, 101, 60);
    poll = service.listMessagesPage(runId, roomId, 'operator_audit', undefined, { after: 100, limit: 200 });
    expect(poll.messages.map((message) => message.roomSeq)).toEqual([101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 157, 158, 159, 160]);
    expect(poll.hasNewer).toBe(false);
    expect(poll.latestRoomSeq).toBe(160);
  });

  it('older pages are bounded (no full-thread materialization)', async () => {
    const { store, service, runId, roomId, host } = await boot();
    insertMessages(store, runId, roomId, host.id, 1, 10);
    insertMessages(store, runId, roomId, host.id, 11, 500);
    const tail = service.listMessagesPage(runId, roomId, 'operator_audit', undefined, { limit: 200 });
    expect(tail.messages).toHaveLength(200);
    expect(tail.hasOlder).toBe(true);
    // The page calls never materialize the full thread: the store's
    // bounded queries cap at limit+1 rows.
    expect(store.roomMessagesTail(runId, roomId, 201)).toHaveLength(201);
    expect(store.roomMessagesBefore(runId, roomId, tail.nextBefore!, 201)).toHaveLength(201);
  });
});
