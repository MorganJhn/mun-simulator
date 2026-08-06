/**
 * Step 4A §40 — projector + verifier integration.
 *
 * Runs the scripted substream-2024 scenario to completion, then:
 *  (a) replays every authoritative substream event through the
 *      SubstreamProjector and asserts message deltas arrive in roomSeq order
 *      per room and reconstruct the same per-room message count as the
 *      deliberation_room_messages table;
 *  (b) asserts verifySubstreams returns ok:true and reports all 17 §21
 *      invariants;
 *  (c) corrupts one stored message text and asserts the verifier flags that
 *      room (hash mismatch) and returns ok:false.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase, SqliteRuntimeEventStore } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SubstreamProjector } from '../../packages/application/src/substream-projector.js';
import { SUBSTREAM_INVARIANTS, verifySubstreams } from '../../packages/application/src/substream-verifier.js';

const SCENARIOS = resolve(process.cwd(), 'scenarios');

/** The scripted substream-2024 mock run recipe shared by the CLI and tests. */
function substreamScripting(): Record<number, { motionType: 'unmoderated_caucus'; purpose: string; totalDurationSeconds: number }> {
  return Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      index + 1,
      { motionType: 'unmoderated_caucus' as const, purpose: 'Draft the verification annex', totalDurationSeconds: 300 },
    ]),
  );
}

async function runToCompletion(): Promise<{ store: HarnessDatabase; runId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-substream-proj-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({
    scenarioId: 'substream-2024',
    mode: 'mock',
    mockProfile: 'happy_path',
    seed: 'substream-e2e',
    mockScripting: { motionByRosterPosition: substreamScripting() },
  });
  let done = await app.runToPause(run.id);
  let guard = 0;
  while (done.status !== 'completed') {
    done = await app.runToPause(run.id);
    if (++guard > 900) throw new Error('run did not complete');
  }
  return { store, runId: run.id };
}

/** The authoritative substream runtime events of a run, in stream_seq order. */
function substreamEvents(store: HarnessDatabase, runId: string) {
  const spine = new SqliteRuntimeEventStore(store.db);
  return spine
    .list(runId, 0, Number.MAX_SAFE_INTEGER)
    .filter((event) => event.scope === 'substream' && event.status === 'committed' && event.authority === 'authoritative');
}

describe('substream projection and verification (§19-§21, §40)', () => {
  it('(a) projects message deltas in roomSeq order and reconstructs the persisted message counts', async () => {
    const { store, runId } = await runToCompletion();
    const projector = new SubstreamProjector();
    const lastRoomSeq = new Map<string, number>();
    const projectedCounts = new Map<string, number>();
    for (const event of substreamEvents(store, runId)) {
      const delta = projector.apply(event);
      if (!delta.message) continue;
      const { roomId, roomSeq } = delta.message;
      // Deltas must arrive in roomSeq order per room (stream_seq order
      // replays the serialized append order).
      const previous = lastRoomSeq.get(roomId) ?? 0;
      expect(roomSeq).toBe(previous + 1);
      lastRoomSeq.set(roomId, roomSeq);
      projectedCounts.set(roomId, (projectedCounts.get(roomId) ?? 0) + 1);
    }
    // Reconstruct the same message count as the persisted message table.
    const storedCounts = new Map<string, number>();
    for (const row of store.roomMessages(runId) as Array<Record<string, unknown>>) {
      const roomId = String(row.room_id);
      storedCounts.set(roomId, (storedCounts.get(roomId) ?? 0) + 1);
    }
    expect(projectedCounts.size).toBe(storedCounts.size);
    for (const [roomId, count] of storedCounts) {
      expect(projectedCounts.get(roomId)).toBe(count);
    }
    expect(storedCounts.size).toBeGreaterThan(0);
    // The completed run's expected shape: 3 rooms, working paper doc, 2 cycles.
    expect(store.roomRows(runId).length).toBe(3);
  });

  it('(b) verifySubstreams returns ok:true on the completed run and reports all invariants', async () => {
    const { store, runId } = await runToCompletion();
    const result = verifySubstreams(store, runId);
    expect(result.ok).toBe(true);
    const names = result.invariantResults.map((item) => item.invariant);
    expect(names).toEqual(expect.arrayContaining([...SUBSTREAM_INVARIANTS]));
    expect(result.invariantResults.length).toBe(SUBSTREAM_INVARIANTS.length);
    expect(result.roomResults.length).toBe(3);
    for (const room of result.roomResults) {
      expect(room.ok).toBe(true);
      expect(room.mismatches).toEqual([]);
    }
  });

  it('(c) detects a corrupted message row and reports the room mismatch with ok:false', async () => {
    const { store, runId } = await runToCompletion();
    const messages = store.roomMessages(runId) as Array<Record<string, unknown>>;
    const target = messages[0];
    expect(target).toBeDefined();
    store.db.prepare('UPDATE deliberation_room_messages SET text=? WHERE id=?').run('Corrupted message text that cannot match the stored hash.', String(target!.id));
    const result = verifySubstreams(store, runId);
    expect(result.ok).toBe(false);
    const room = result.roomResults.find((item) => item.roomId === String(target!.room_id));
    expect(room).toBeDefined();
    expect(room!.ok).toBe(false);
    expect(room!.mismatches.some((mismatch) => mismatch.includes('text_hash') || mismatch.includes('hash'))).toBe(true);
  });
});
