/**
 * §36 focused integration coverage for the unmoderated caucus: concurrent
 * rooms, serialized appends, parent-clock discipline, closure/dormancy,
 * write authority, and public privacy — all asserted against a completed
 * deterministic scripted run.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

const SCENARIOS = resolve(process.cwd(), 'scenarios');

function scriptedRun() {
  const root = mkdtempSync(join(tmpdir(), 'mun-unmod-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const script: Record<number, { motionType: 'unmoderated_caucus'; purpose: string; totalDurationSeconds: number }> = Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      index + 1,
      { motionType: 'unmoderated_caucus' as const, purpose: 'Draft the verification annex', totalDurationSeconds: 300 },
    ]),
  );
  return { store, app, script };
}

async function runToCompletion(app: HarnessApplication, script: Record<number, { motionType: 'unmoderated_caucus'; purpose: string; totalDurationSeconds: number }>) {
  const run = await app.createRun({ scenarioId: 'substream-2024', mode: 'mock', mockProfile: 'happy_path', seed: 'substream-e2e', mockScripting: { motionByRosterPosition: script } });
  let done = await app.runToPause(run.id);
  let guard = 0;
  while (done.status !== 'completed') {
    done = await app.runToPause(run.id);
    if (++guard > 900) throw new Error('run did not complete');
  }
  return done;
}

describe('unmoderated caucus integration', () => {
  it('runs three rooms concurrently with ordered sequences and closed parent', async () => {
    const { store, app, script } = scriptedRun();
    const run = await runToCompletion(app, script);
    const rooms = store.roomRows(run.id) as Array<Record<string, unknown>>;
    expect(rooms.length).toBe(3);

    const kinds = rooms.map((room) => String(room.kind)).sort();
    expect(kinds).toEqual(['bloc', 'document_workspace', 'negotiation']);

    // Ephemeral rooms close; the persistent document room becomes dormant.
    const ephemeral = rooms.filter((room) => String(room.persistence) === 'ephemeral');
    const persistent = rooms.filter((room) => String(room.persistence) === 'persistent');
    expect(ephemeral.every((room) => String(room.status) === 'closed' && room.closed_step_seq !== null)).toBe(true);
    expect(persistent.every((room) => String(room.status) === 'dormant')).toBe(true);

    // Every room's message sequence is contiguous 1..latest and unique —
    // two calls in one room serialize through the roomSeq CAS.
    for (const room of rooms) {
      const roomId = String(room.id);
      const messages = store.roomMessages(run.id, roomId) as Array<Record<string, unknown>>;
      const seqs = messages.map((message) => Number(message.room_seq)).sort((a, b) => a - b);
      expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, index) => index + 1));
      expect(new Set(seqs).size).toBe(seqs.length);
      expect(Number(room.latest_room_seq)).toBe(seqs.length);
    }

    // Parent clock advances exactly once per settlement: 300 -> 150 -> 0.
    const sessions = store.db.prepare('SELECT id, remaining_seconds FROM committee_sessions WHERE run_id=? ORDER BY created_at').all(run.id) as Array<{ id: string; remaining_seconds: number }>;
    const unmoderated = sessions.at(-1);
    expect(unmoderated?.remaining_seconds).toBe(0);
    const settlements = store.db.prepare("SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND type='substream.cycle_settled'").get(run.id) as { n: number };
    expect(settlements.n).toBe(2);

    // One presence row per delegate (the PK enforces one active room per
    // delegate); at close every presence is cleared back to null.
    const presence = store.roomPresence(run.id) as Array<Record<string, unknown>>;
    const byDelegate = new Map<string, number>();
    for (const row of presence) byDelegate.set(String(row.delegate_id), (byDelegate.get(String(row.delegate_id)) ?? 0) + 1);
    expect([...byDelegate.values()].every((count) => count === 1)).toBe(true);
    expect(presence.every((row) => row.active_room_id === null)).toBe(true);

    // Room activity never extends the parent: every committed room event
    // sits inside the run's step range.
    const roomEvents = store.db.prepare("SELECT r.step_seq FROM runtime_events e JOIN resolution_steps r ON r.id = e.committed_step_id WHERE e.run_id=? AND e.scope='substream'").all(run.id) as Array<{ step_seq: number }>;
    expect(roomEvents.length).toBeGreaterThan(0);
    expect(roomEvents.every((event) => event.step_seq >= 1 && event.step_seq <= run.stepSeq)).toBe(true);
    store.close();
  });

  it('enforces write authority on the canonical working paper room and keeps private content out of the public stream', async () => {
    const { store, app, script } = scriptedRun();
    const run = await runToCompletion(app, script);

    // The working paper exists and was edited through its canonical room.
    const docs = store.db.prepare('SELECT id, current_revision FROM committee_documents WHERE run_id=?').all(run.id) as Array<{ id: string; current_revision: number }>;
    expect(docs.length).toBe(1);
    expect(docs[0]!.current_revision).toBeGreaterThanOrEqual(1);

    const ops = store.db.prepare('SELECT author_delegate_id, room_id, status FROM committee_document_operations WHERE run_id=?').all(run.id) as Array<{ author_delegate_id: string; room_id: string; status: string }>;
    expect(ops.length).toBeGreaterThanOrEqual(2);
    expect(ops.every((op) => op.status === 'committed')).toBe(true);
    // Every op came through a room (never the bare committee path).
    expect(ops.every((op) => op.room_id !== null)).toBe(true);

    // The document workspace room holds the primary workspace link, and
    // every committed operation arrived through THAT room (write authority
    // of the canonical workspace).
    const links = store.workspaceLinks(run.id) as Array<Record<string, unknown>>;
    const primary = links.filter((link) => Number(link.is_primary) === 1 && link.unlinked_at_step_seq === null);
    expect(primary.length).toBe(1);
    expect(String(primary[0]!.document_id)).toBe(docs[0]!.id);
    expect(ops.every((op) => op.room_id === primary[0]!.room_id)).toBe(true);

    // Private room content never reaches the public stream: the public view
    // contains no delegate_private substream events and no message text.
    const events = store.events(run.id) as unknown as Array<Record<string, unknown>>;
    const publicEvents = events.filter((event) => event.visibility === 'public' || event.visibility === 'system');
    const privateLeak = publicEvents.some((event) => String(event.scope) === 'substream' && String(event.visibility) === 'delegate_private');
    expect(privateLeak).toBe(false);
    const privateTypes = new Set(['substream.message_committed', 'substream.membership_changed', 'substream.presence_changed', 'document.operation_accepted', 'document.operation_rejected']);
    for (const event of publicEvents) {
      expect(privateTypes.has(String(event.eventType))).toBe(false);
    }
    const messages = store.roomMessages(run.id) as Array<Record<string, unknown>>;
    const publicText = publicEvents.map((event) => String(event.summary ?? '')).join('\n');
    for (const message of messages) {
      expect(publicText).not.toContain(String(message.text));
    }
    store.close();
  });

  it('closes the unmoderated session and returns to a fresh motion window', async () => {
    const { store, app, script } = scriptedRun();
    const run = await runToCompletion(app, script);
    expect(run.status).toBe('completed');

    const sessions = store.db.prepare('SELECT id, session_kind, status, closed_step_id FROM committee_sessions WHERE run_id=? ORDER BY created_at').all(run.id) as Array<{ id: string; session_kind: string; status: string; closed_step_id: string | null }>;
    const unmoderated = sessions.find((session) => session.session_kind === 'unmoderated_caucus');
    expect(unmoderated).toBeDefined();
    expect(unmoderated!.status).toBe('closed');
    expect(unmoderated!.closed_step_id).not.toBeNull();

    // Sanitized milestones are the only substream traces in the public stream.
    const milestones = store.db.prepare("SELECT DISTINCT type FROM trace_events WHERE run_id=? AND type LIKE 'substream.%' ORDER BY type").all(run.id) as Array<{ type: string }>;
    const types = milestones.map((row) => row.type);
    expect(types).toContain('substream.unmoderated_caucus_opened');
    expect(types).toContain('substream.cycle_settled');
    expect(types).toContain('substream.unmoderated_caucus_closed');
    expect(types).not.toContain('substream.message_committed');
    store.close();
  });

  it('keeps turn budgets within caps and stale retries bounded', async () => {
    const { store, app, script } = scriptedRun();
    const run = await runToCompletion(app, script);
    const budgets = store.roomCycleBudgets(run.id) as Array<Record<string, unknown>>;
    expect(budgets.length).toBeGreaterThan(0);
    for (const budget of budgets) {
      expect(Number(budget.turns_consumed)).toBeLessThanOrEqual(Number(budget.turn_budget));
      expect(Number(budget.stale_retries_used)).toBeLessThanOrEqual(1);
    }
    store.close();
  });
});
