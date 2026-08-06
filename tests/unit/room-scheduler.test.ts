import { describe, expect, it } from 'vitest';
import {
  BASE_WAKE_DELAY_MS,
  deterministicJitter,
  nextWakeAt,
  rankRoomCandidates,
  schedulerClockMs,
  scoreRoomCandidate,
  selectRoomTurns,
} from '../../packages/domain/src/room-scheduler.js';
import type { RunnableRoomParticipant } from '../../packages/domain/src/room-scheduler.js';

const participant = (overrides: Partial<RunnableRoomParticipant>): RunnableRoomParticipant => ({
  roomId: 'room_1',
  delegateId: 'del_1',
  activePresence: true,
  hasUnseenRelevantEvents: true,
  nextEligibleAtMs: null,
  directlyAddressed: false,
  responseRequested: false,
  assignedConflict: false,
  turnsSinceLastSpoke: 1,
  consecutiveTurns: 0,
  turnsUsed: 0,
  turnLimit: 6,
  nowMs: 0,
  ...overrides,
});

describe('scheduler scoring', () => {
  it('excludes candidates without an active presence', () => {
    expect(scoreRoomCandidate(participant({ activePresence: false }))).toBe(Number.NEGATIVE_INFINITY);
  });

  it('excludes candidates with no unseen events', () => {
    expect(scoreRoomCandidate(participant({ hasUnseenRelevantEvents: false }))).toBe(Number.NEGATIVE_INFINITY);
  });

  it('excludes candidates in cooldown', () => {
    expect(scoreRoomCandidate(participant({ nextEligibleAtMs: 10, nowMs: 5 }))).toBe(Number.NEGATIVE_INFINITY);
    expect(scoreRoomCandidate(participant({ nextEligibleAtMs: 10, nowMs: 10 }))).not.toBe(Number.NEGATIVE_INFINITY);
  });

  it('weights direct address, response request, and conflict', () => {
    const base = scoreRoomCandidate(participant({ turnsSinceLastSpoke: 1 }));
    expect(scoreRoomCandidate(participant({ turnsSinceLastSpoke: 1, directlyAddressed: true }))).toBe(base + 100);
    expect(scoreRoomCandidate(participant({ turnsSinceLastSpoke: 1, responseRequested: true }))).toBe(base + 80);
    expect(scoreRoomCandidate(participant({ turnsSinceLastSpoke: 1, assignedConflict: true }))).toBe(base + 70);
  });

  it('caps turns-since-last-spoke at 20 and penalizes consecutive turns and usage', () => {
    expect(scoreRoomCandidate(participant({ turnsSinceLastSpoke: 999 }))).toBe(scoreRoomCandidate(participant({ turnsSinceLastSpoke: 20 })));
    expect(scoreRoomCandidate(participant({ consecutiveTurns: 1 }))).toBe(scoreRoomCandidate(participant({})) - 40);
    expect(scoreRoomCandidate(participant({ turnsUsed: 3, turnLimit: 6 }))).toBe(scoreRoomCandidate(participant({})) - 15);
  });
});

describe('tie-break draws', () => {
  const candidates = ['del_1', 'del_2', 'del_3'].map((delegateId, index) => participant({ delegateId, roomId: `room_${index + 1}` }));

  it('is deterministic for the same seed, cycle, and step', () => {
    const first = rankRoomCandidates(candidates, { runSeed: 'seed-a', cycle: 1, stepSeq: 10 });
    const second = rankRoomCandidates(candidates, { runSeed: 'seed-a', cycle: 1, stepSeq: 10 });
    expect(first.ordered.map((c) => c.delegateId)).toEqual(second.ordered.map((c) => c.delegateId));
    expect(first.draws).toEqual(second.draws);
  });

  it('records persisted draws for score ties', () => {
    const result = rankRoomCandidates(candidates, { runSeed: 'seed-a', cycle: 1, stepSeq: 10 });
    expect(result.draws.length).toBeGreaterThan(0);
    for (const draw of result.draws) {
      expect(draw.purpose).toMatch(/^room_turn_tie_break_c000001_p\d+$/);
      expect(draw.candidates).toContain(draw.result);
      expect(draw.seed).toBeTruthy();
    }
  });

  it('orders a unique top score without a draw', () => {
    const result = rankRoomCandidates(
      [participant({ delegateId: 'high', directlyAddressed: true }), participant({ delegateId: 'low' })],
      { runSeed: 'seed-a', cycle: 1, stepSeq: 10 },
    );
    expect(result.ordered.map((c) => c.delegateId)).toEqual(['high', 'low']);
  });
});

describe('turn selection', () => {
  const candidate = (roomId: string, delegateId: string) => participant({ roomId, delegateId });

  it('respects the global concurrency cap', () => {
    const ranked = [candidate('r1', 'a'), candidate('r2', 'b'), candidate('r3', 'c')];
    expect(selectRoomTurns(ranked, { maxConcurrentCalls: 2, maxPerRoom: 2 })).toHaveLength(2);
  });

  it('respects the per-room cap', () => {
    const ranked = [candidate('r1', 'a'), candidate('r1', 'b'), candidate('r1', 'c'), candidate('r2', 'd')];
    const selected = selectRoomTurns(ranked, { maxConcurrentCalls: 4, maxPerRoom: 2 });
    expect(selected.map((s) => s.delegateId)).toEqual(['a', 'b', 'd']);
  });
});

describe('deterministic wake arithmetic', () => {
  it('jitter is stable and bounded', () => {
    const first = deterministicJitter('seed-a', 'r1:del_1:0');
    const second = deterministicJitter('seed-a', 'r1:del_1:0');
    expect(first).toBe(second);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(3000);
    expect(deterministicJitter('seed-a', 'r1:del_1:1')).not.toBe(first);
  });

  it('next wake time = now + base delay + bounded jitter', () => {
    const input = { nowMs: 1000, reason: 'new_room_message' as const, runSeed: 'seed-a', roomId: 'r1', delegateId: 'del_1', wakeOrdinal: 3 };
    const wake = nextWakeAt(input);
    const base = BASE_WAKE_DELAY_MS.new_room_message;
    expect(wake).toBeGreaterThanOrEqual(1000 + base);
    expect(wake).toBeLessThan(1000 + base + 3000);
    expect(nextWakeAt(input)).toBe(wake);
  });
});

describe('scheduler clock', () => {
  it('derives committed time only: creation time plus one fixed interval per step', () => {
    const run = { createdAt: '2026-01-01T00:00:00.000Z', stepSeq: 5 };
    const expected = Date.parse(run.createdAt) + 5 * 2000;
    expect(schedulerClockMs(run)).toBe(expected);
    expect(schedulerClockMs({ createdAt: run.createdAt, stepSeq: 6 })).toBe(expected + 2000);
  });
});
