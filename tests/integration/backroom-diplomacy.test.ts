/**
 * §backroom-diplomacy (§C3 convergence): the diplomacy knob
 * (run.config.diplomacy) schedules real rounds ON DELIBERATION ROOMS —
 * substream is the backroom home. The old diplomatic_channels path is
 * retired. Pinned contract:
 *
 *  1. enabled knob → backroom_diplomacy opens after intervalTurns formal
 *     delegate turns; the round ensures ONE deterministic deliberation_room
 *     (kind bloc, invite_only) for the cursor group; memberships + presence
 *     land pre-loop (on-join watermark at the room's latest seq).
 *  2. A delegate's submit_room_turn message commits via
 *     CommitEffects.roomMessages: room_seq serialized, step FK, agent
 *     controller, invocation provenance.
 *  3. Rotation: round 2 opens the NEXT group's room; round 1's room stays
 *     readable and receives nothing further.
 *  4. Disabled knob → the phase never opens; no rooms, no channels.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import { sha256Canonical } from '../../packages/domain/src/canonical-json.js';

const ROOT = resolve(process.cwd(), 'tests/fixtures/scenarios');

function harness(): { store: HarnessDatabase; app: HarnessApplication } {
  const root = mkdtempSync(join(tmpdir(), 'mun-backroom-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const provider = new DeterministicMockAdapter('happy_path');
  const app = new HarnessApplication(store, ROOT, join(root, 'exports'), undefined, {
    engineFactory: () => new SimulationEngine(store, provider),
  });
  return { store, app };
}

type RunView = ReturnType<HarnessApplication['getRun']>;

async function advanceUntil(app: HarnessApplication, runId: string, target: string, cap = 400): Promise<RunView> {
  let runv = app.getRun(runId);
  let safety = 0;
  while (runv.phase !== target && runv.status !== 'completed' && runv.status !== 'failed' && safety < cap) {
    await app.advanceOneStep(runId);
    runv = app.getRun(runId);
    safety += 1;
  }
  return runv;
}

function backroomRooms(store: HarnessDatabase, runId: string): Array<{ id: string; status: string }> {
  return store.db.prepare("SELECT id,status FROM deliberation_rooms WHERE run_id=? AND kind='bloc' ORDER BY created_step_seq").all(runId) as Array<{ id: string; status: string }>;
}

function memberIds(store: HarnessDatabase, roomId: string): string[] {
  return (store.db.prepare("SELECT delegate_id FROM deliberation_room_memberships WHERE room_id=? AND status='active'").all(roomId) as Array<{ delegate_id: string }>).map((row) => row.delegate_id);
}

describe('§backroom-diplomacy: the diplomacy knob schedules real rounds (on rooms)', () => {
  it('opens after intervalTurns, creates the cursor-group room, commits room messages, and returns', async () => {
    const { store, app } = harness();
    // interval 2 (one formal turn between rounds); perRound 3 on the
    // 5-delegate paros roster → groups [3, 2]; cursor 0 schedules group 0.
    const run = await app.createRun({ scenarioId: 'paros-2024', mode: 'mock', mockProfile: 'happy_path', seed: 'backroom-pin', diplomacy: { enabled: true, intervalTurns: 2, delegatesPerRound: 3 } });
    const runv = await advanceUntil(app, run.id, 'backroom_diplomacy');
    expect(runv.status).not.toBe('failed');
    expect(runv.phase).toBe('backroom_diplomacy');

    // One more step runs the backroom round itself.
    await app.advanceOneStep(run.id);
    const after = app.getRun(run.id);
    expect(after.status).not.toBe('failed');
    expect(after.phase).not.toBe('backroom_diplomacy');

    // EXACTLY one backroom room exists, with exactly 3 active members.
    const rooms = backroomRooms(store, run.id);
    expect(rooms.length).toBe(1);
    const members = memberIds(store, rooms[0]!.id);
    expect(members.length).toBe(3);
    // A private backroom: invite_only, kind bloc.
    const roomRow = store.db.prepare('SELECT access,kind FROM deliberation_rooms WHERE id=?').get(rooms[0]!.id) as { access: string; kind: string };
    expect(roomRow.access).toBe('invite_only');
    expect(roomRow.kind).toBe('bloc');

    // A send lands with agent provenance + step FK, serialized room_seq.
    const messages = store.db.prepare('SELECT id,room_seq,sender_delegate_id,text,text_hash,committed_step_id,controller_type,invocation_id FROM deliberation_room_messages WHERE room_id=? ORDER BY room_seq').all(rooms[0]!.id) as Array<{ id: string; room_seq: number; sender_delegate_id: string; text: string; text_hash: string; committed_step_id: string; controller_type: string; invocation_id: string | null }>;
    expect(messages.length).toBeGreaterThan(0);
    const first = messages[0]!;
    expect(first.controller_type).toBe('agent');
    expect(first.invocation_id).not.toBeNull();
    expect(first.committed_step_id).not.toBeNull();
    expect(sha256Canonical(first.text)).toBe(first.text_hash);
    // Serialized: room_seq is 1-based dense in round 1.
    expect(messages.map((m) => m.room_seq)).toEqual(messages.map((_, i) => i + 1));

    // The run returned to a formal phase (captured at trigger time).
    expect(['motion_window', 'gsl', 'roll_call', 'session_execution']).toContain(after.phase);
    store.close();
  });

  it('rotates groups across rounds: the second round opens a new room and the first receives nothing further', async () => {
    const { store, app } = harness();
    // perRound 2 on 5 delegates → groups [2, 3] (1-member tail folds forward).
    const run = await app.createRun({ scenarioId: 'paros-2024', mode: 'mock', mockProfile: 'happy_path', seed: 'backroom-pin', diplomacy: { enabled: true, intervalTurns: 2, delegatesPerRound: 2 } });
    let runv = app.getRun(run.id);
    let safety = 0;
    while (backroomRooms(store, run.id).length < 2 && runv.status !== 'completed' && runv.status !== 'failed' && safety < 400) {
      await app.advanceOneStep(run.id);
      runv = app.getRun(run.id);
      safety += 1;
    }
    expect(runv.status).not.toBe('failed');
    const rooms = backroomRooms(store, run.id);
    expect(rooms.length).toBe(2);
    const m1 = memberIds(store, rooms[0]!.id);
    const m2 = memberIds(store, rooms[1]!.id);
    // Rotation: the two rounds scheduled DIFFERENT groups.
    expect(m1.some((id) => !m2.includes(id))).toBe(true);
    expect(m1.length).toBe(2);
    expect(m2.length).toBe(3);
    // Round 1's room received nothing after round 2 opened (its members
    // are not round-2 participants): its message senders ⊆ m1.
    const senders1 = (store.db.prepare('SELECT DISTINCT sender_delegate_id FROM deliberation_room_messages WHERE room_id=?').all(rooms[0]!.id) as Array<{ sender_delegate_id: string }>).map((r) => r.sender_delegate_id);
    for (const sender of senders1) expect(m1).toContain(sender);
    // No channel rows, ever.
    const channels = store.db.prepare('SELECT id FROM diplomatic_channels WHERE run_id=?').all(run.id);
    expect(channels.length).toBe(0);
    store.close();
  });

  it('disabled knob → the phase never opens', async () => {
    const { store, app } = harness();
    const run = await app.createRun({ scenarioId: 'paros-2024', mode: 'mock', mockProfile: 'happy_path', seed: 'backroom-pin', diplomacy: { enabled: false, intervalTurns: 1, delegatesPerRound: 3 } });
    // Bound: 20 formal steps — 20× the interval — the phase must never fire.
    let runv = app.getRun(run.id);
    for (let i = 0; i < 20 && runv.status !== 'completed' && runv.status !== 'failed'; i += 1) {
      await app.advanceOneStep(run.id);
      runv = app.getRun(run.id);
    }
    expect(runv.status).not.toBe('failed');
    expect(runv.phase).not.toBe('backroom_diplomacy');
    expect(backroomRooms(store, run.id).length).toBe(0);
    store.close();
  });
});
