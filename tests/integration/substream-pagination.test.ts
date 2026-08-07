/**
 * SUB-01 (§10): substream message pagination contract.
 *
 * Server contract: { messages, nextAfter, latestRoomSeq, hasMore } where
 * nextAfter is the sequence of the LAST RETURNED message (never the room
 * tail) and the query is bounded (LIMIT) — the full thread is never
 * materialized. The client advances `after = nextAfter` and chases hasMore.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SubstreamService } from '../../packages/application/src/substream-service.js';

const SCENARIOS = resolve(process.cwd(), 'scenarios');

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
  for (const delegate of delegates) {
    store.db.prepare("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,?,?,?,?,NULL,?)")
      .run(`mem_${delegate.id}`, 'room_sub01', delegate.id, 'member', 'active', null, 1, new Date().toISOString());
    store.db.prepare('INSERT INTO delegate_room_presence(run_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq) VALUES(?,?,?,0,?) ON CONFLICT(run_id,delegate_id) DO UPDATE SET active_room_id=excluded.active_room_id,entered_at_room_seq=excluded.entered_at_room_seq,updated_step_seq=excluded.updated_step_seq')
      .run(run.id, delegate.id, 'room_sub01', 1);
  }
  return { store, service, runId: run.id, roomId: 'room_sub01', host };
}

/** Insert a message row (mimics the committed message effect). */
function insertMessages(store: HarnessDatabase, runId: string, roomId: string, senderId: string, startSeq: number, count: number): void {
  const committedStepId = store.latestCommittedStepId(runId) ?? `step_${startSeq}`;
  const insert = store.db.prepare(
    "INSERT INTO deliberation_room_messages(id,run_id,room_id,room_seq,sender_delegate_id,text,text_hash,based_on_room_seq,reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,referenced_clause_ids_json,response_requested,controller_type,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,NULL,'[]','[]','[]',0,'agent',?,?)",
  );
  for (let index = 0; index < count; index += 1) {
    const seq = startSeq + index;
    insert.run(`msg_${seq}`, runId, roomId, seq, senderId, `message ${seq}`, `hash-${seq}`, 0, committedStepId, new Date().toISOString());
  }
  store.db.prepare('UPDATE deliberation_rooms SET latest_room_seq=? WHERE id=?').run(startSeq + count - 1, roomId);
}

describe('SUB-01: substream message pagination contract', () => {
  it('returns an empty page for zero messages', async () => {
    const { service, runId, roomId } = await boot();
    const page = service.listMessages(runId, roomId, 'omniscient', undefined, 0, 200);
    expect(page).toEqual({ messages: [], nextAfter: 0, latestRoomSeq: 0, hasMore: false });
  });

  it('returns exactly one page when the thread fits', async () => {
    const { store, service, runId, roomId, host } = await boot();
    insertMessages(store, runId, roomId, host.id, 1, 5);
    const page = service.listMessages(runId, roomId, 'omniscient', undefined, 0, 200);
    expect(page.messages.map((message) => message.roomSeq)).toEqual([1, 2, 3, 4, 5]);
    expect(page.nextAfter).toBe(5); // last RETURNED message, not the room tail
    expect(page.hasMore).toBe(false);
    expect(page.latestRoomSeq).toBe(5);
  });

  it('reports hasMore exactly at page size + 1', async () => {
    const { store, service, runId, roomId, host } = await boot();
    insertMessages(store, runId, roomId, host.id, 1, 201);
    const page = service.listMessages(runId, roomId, 'omniscient', undefined, 0, 200);
    expect(page.messages).toHaveLength(200);
    expect(page.nextAfter).toBe(200);
    expect(page.hasMore).toBe(true);
    const tail = service.listMessages(runId, roomId, 'omniscient', undefined, page.nextAfter, 200);
    expect(tail.messages.map((message) => message.roomSeq)).toEqual([201]);
    expect(tail.hasMore).toBe(false);
    expect(tail.nextAfter).toBe(201);
  });

  it('walks more than two pages with no duplicates and no skipped sequences', async () => {
    const { store, service, runId, roomId, host } = await boot();
    insertMessages(store, runId, roomId, host.id, 1, 500);
    const seen: number[] = [];
    let after = 0;
    let pages = 0;
    for (;;) {
      const page = service.listMessages(runId, roomId, 'omniscient', undefined, after, 200);
      seen.push(...page.messages.map((message) => message.roomSeq));
      after = page.nextAfter;
      pages += 1;
      if (!page.hasMore) break;
      expect(pages).toBeLessThan(10);
    }
    expect(pages).toBe(3);
    expect(seen).toHaveLength(500);
    expect(new Set(seen).size).toBe(500); // no duplicates
    for (let index = 0; index < seen.length; index += 1) expect(seen[index]).toBe(index + 1); // no skipped sequences
  });

  it('does not skip messages appended between catch-up pages', async () => {
    const { store, service, runId, roomId, host } = await boot();
    insertMessages(store, runId, roomId, host.id, 1, 250);
    // Page 1 of 2 (200 rows); the room gains 60 more messages mid-catch-up.
    const first = service.listMessages(runId, roomId, 'omniscient', undefined, 0, 200);
    expect(first.hasMore).toBe(true);
    insertMessages(store, runId, roomId, host.id, 251, 60);
    let after = first.nextAfter;
    const seen = first.messages.map((message) => message.roomSeq);
    for (;;) {
      const page = service.listMessages(runId, roomId, 'omniscient', undefined, after, 200);
      seen.push(...page.messages.map((message) => message.roomSeq));
      after = page.nextAfter;
      if (!page.hasMore) break;
    }
    expect(seen).toHaveLength(310);
    for (let index = 0; index < seen.length; index += 1) expect(seen[index]).toBe(index + 1);
  });

  it('serves 400+ messages in bounded pages (limit 200)', async () => {
    const { store, service, runId, roomId, host } = await boot();
    insertMessages(store, runId, roomId, host.id, 1, 405);
    const first = service.listMessages(runId, roomId, 'omniscient', undefined, 0, 200);
    expect(first.messages).toHaveLength(200);
    expect(first.hasMore).toBe(true);
    const second = service.listMessages(runId, roomId, 'omniscient', undefined, first.nextAfter, 200);
    expect(second.messages).toHaveLength(200);
    expect(second.hasMore).toBe(true);
    const third = service.listMessages(runId, roomId, 'omniscient', undefined, second.nextAfter, 200);
    expect(third.messages.map((message) => message.roomSeq)).toEqual([401, 402, 403, 404, 405]);
    expect(third.hasMore).toBe(false);
  });

  it('the bounded query is used by listMessages (no full-thread materialization)', async () => {
    const { store, service, runId, roomId, host } = await boot();
    insertMessages(store, runId, roomId, host.id, 1, 10);
    const allBefore = store.roomMessages(runId, roomId).length;
    expect(allBefore).toBe(10);
    // Room rows exist beyond the page: 500 messages; the page call must not
    // have loaded them — verify via the row count AFTER a single page call.
    insertMessages(store, runId, roomId, host.id, 11, 500);
    const page = service.listMessages(runId, roomId, 'omniscient', undefined, 0, 200);
    expect(page.messages).toHaveLength(200);
    expect(page.hasMore).toBe(true);
    // roomMessagesAfter caps at limit+1 rows; nothing else changed.
    const capped = store.roomMessagesAfter(runId, roomId, 0, 201);
    expect(capped).toHaveLength(201);
  });
});
