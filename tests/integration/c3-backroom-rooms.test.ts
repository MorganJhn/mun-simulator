// C3: the backroom round runs ON deliberation rooms (substream = backroom
// home; §backroom convergence C3). TDD: RED first. Pins:
// 1. The round ensures ONE deterministic deliberation_room per cursor group
//    (kind bloc, access invite_only — a private backroom). Re-entry reuses
//    it (no duplicates).
// 2. Participants get memberships + presence at the round's latest seq
//    (on-join watermark: they cannot read history from before they joined).
// 3. A participant's submit_room_turn message commits via
//    CommitEffects.roomMessages (room_seq serialized, step FK) — the
//    diplomatic_channels path is gone from the round.
// 4. Cursor rotation + return phase still work.
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import { sha256Canonical } from '../../packages/domain/src/canonical-json.js';
import { backroomGroups } from '../../packages/application/src/resolution-planner.js';

const ROOT = resolve(process.cwd(), 'tests/fixtures/scenarios');

function harness(): { store: HarnessDatabase; app: HarnessApplication } {
  const root = mkdtempSync(join(tmpdir(), 'mun-c3-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const provider = new DeterministicMockAdapter('happy_path');
  const app = new HarnessApplication(store, ROOT, join(root, 'exports'), undefined, {
    engineFactory: () => new SimulationEngine(store, provider),
  });
  return { store, app };
}

async function advanceUntil(app: HarnessApplication, runId: string, target: string, cap = 400): Promise<void> {
  for (let i = 0; i < cap; i += 1) {
    const runv = app.getRun(runId);
    if (runv.phase === target || runv.status === 'completed' || runv.status === 'failed') return;
    await app.advanceOneStep(runId);
  }
}

describe('§C3: backroom rounds live on deliberation rooms', () => {
  it('the round creates the group room with memberships+presence and commits room messages', async () => {
    const { store, app } = harness();
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'c3-pin', diplomacy: { enabled: true, intervalTurns: 2, delegatesPerRound: 2 } });
    await advanceUntil(app, run.id, 'backroom_diplomacy');
    await app.advanceOneStep(run.id); // run the round itself
    const after = app.getRun(run.id);
    expect(after.status).not.toBe('failed');

    // Room rows: exactly one backroom room (kind bloc, invite_only).
    const rooms = store.db.prepare("SELECT * FROM deliberation_rooms WHERE run_id=? AND kind='bloc'").all(run.id) as Array<Record<string, unknown>>;
    expect(rooms.length).toBe(1);
    const room = rooms[0]!;
    expect(String(room.access)).toBe('invite_only');

    // The cursor group are active members with presence.
    const delegates = store.delegates(run.id);
    const groups = backroomGroups('c3-pin', delegates, 2);
    const expected = groups[0]!.map((d) => d.id).sort();
    const members = (store.db.prepare("SELECT delegate_id FROM deliberation_room_memberships WHERE room_id=? AND status='active'").all(String(room.id)) as Array<{ delegate_id: string }>).map((r) => r.delegate_id).sort();
    expect(members).toEqual(expected);
    const presences = store.db.prepare("SELECT delegate_id, entered_at_room_seq FROM delegate_room_presence WHERE run_id=? AND active_room_id=?").all(run.id, String(room.id)) as Array<{ delegate_id: string; entered_at_room_seq: number }>;
    expect(presences.map((p) => p.delegate_id).sort()).toEqual(expected);
    for (const presence of presences) expect(Number(presence.entered_at_room_seq)).toBeGreaterThanOrEqual(0);

    // Watermark: the deterministic mock posts via submit_room_turn; messages
    // must exist in deliberation_room_messages for the room.
    const messages = store.db.prepare('SELECT room_seq, sender_delegate_id, text, text_hash, committed_step_id FROM deliberation_room_messages WHERE room_id=? ORDER BY room_seq').all(String(room.id)) as Array<{ room_seq: number; sender_delegate_id: string; text: string; text_hash: string; committed_step_id: string }>;
    expect(messages.length).toBeGreaterThan(0);
    for (const message of messages) {
      expect(sha256Canonical(message.text)).toBe(message.text_hash);
      expect(message.committed_step_id).not.toBeNull();
    }

    // The diplomatic_channels path is retired from the round.
    const channels = store.db.prepare("SELECT id FROM diplomatic_channels WHERE run_id=?").all(run.id) as unknown[];
    expect(channels.length).toBe(0);
    store.close();
  });

  it('rotation: round 2 opens the next group\'s room; no channel rows ever appear', async () => {
    const { store, app } = harness();
    // paros-2024 has a 5-delegate roster: perRound 2 → groups [2, 3] — two
    // rounds schedule two different groups.
    const run = await app.createRun({ scenarioId: 'paros-2024', mode: 'mock', mockProfile: 'happy_path', seed: 'c3-rot', diplomacy: { enabled: true, intervalTurns: 2, delegatesPerRound: 2 } });
    for (let i = 0; i < 400; i += 1) {
      await app.advanceOneStep(run.id);
      const rooms = store.db.prepare("SELECT COUNT(*) n FROM deliberation_rooms WHERE run_id=? AND kind='bloc'").get(run.id) as { n: number };
      if (rooms.n >= 2) break;
      const status = app.getRun(run.id).status;
      if (status === 'completed' || status === 'failed') break;
    }
    const rooms = store.db.prepare("SELECT id FROM deliberation_rooms WHERE run_id=? AND kind='bloc' ORDER BY created_step_seq").all(run.id) as Array<{ id: string }>;
    expect(rooms.length).toBeGreaterThanOrEqual(2);
    const members1 = (store.db.prepare("SELECT delegate_id FROM deliberation_room_memberships WHERE room_id=? AND status='active'").all(rooms[0]!.id) as Array<{ delegate_id: string }>).map((r) => r.delegate_id).sort();
    const members2 = (store.db.prepare("SELECT delegate_id FROM deliberation_room_memberships WHERE room_id=? AND status='active'").all(rooms[1]!.id) as Array<{ delegate_id: string }>).map((r) => r.delegate_id).sort();
    expect(members1.some((id) => !members2.includes(id))).toBe(true);
    const channels = store.db.prepare("SELECT id FROM diplomatic_channels WHERE run_id=?").all(run.id) as unknown[];
    expect(channels.length).toBe(0);
    store.close();
  });
});
