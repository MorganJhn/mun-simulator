/**
 * Room scheduler domain (Phase 4 — substreams).
 *
 * Pure, deterministic candidate ranking and wake arithmetic. The planner
 * runs `selectRoomTurns`; the reducer records the dispatch as scheduler
 * decisions + wakes inside the commit. Tie-breaks go through the persisted
 * deterministic draw (random_draws), never ad hoc ordering.
 */
import { deterministicPick } from './prng.js';
import { createHash } from 'node:crypto';

export type RoomWakeReason =
  | 'periodic_check'
  | 'directly_addressed'
  | 'mentioned'
  | 'invited'
  | 'join_request_received'
  | 'document_changed'
  | 'document_conflict'
  | 'new_room_message'
  | 'session_closing';

/** Durable participant runtime row (persisted per committed step). */
export interface RoomParticipantRuntime {
  roomId: string;
  delegateId: string;

  lastSeenRoomSeq: number;
  lastSpokeRoomSeq: number | null;

  nextEligibleAt: string | null;
  cooldownUntil: string | null;

  consecutiveTurns: number;
  turnsUsed: number;

  wakeReasons: RoomWakeReason[];

  status: 'idle' | 'queued' | 'thinking' | 'submitting' | 'waiting';
}

/** A candidate the scheduler may dispatch for a room turn this step. */
export interface RunnableRoomParticipant {
  roomId: string;
  delegateId: string;

  activePresence: boolean;
  hasUnseenRelevantEvents: boolean;

  directlyAddressed: boolean;
  responseRequested: boolean;
  assignedConflict: boolean;

  turnsSinceLastSpoke: number;
  consecutiveTurns: number;
  turnsUsed: number;
  turnLimit: number;

  /** Synthetic scheduler clock timestamp of the planning step. */
  nowMs: number;
  nextEligibleAtMs: number | null;
}

/** §Phase-4: scheduler scoring (spec §Room scheduler — Ranking). */
export function scoreRoomCandidate(
  candidate: RunnableRoomParticipant,
): number {
  if (!candidate.activePresence) {
    return Number.NEGATIVE_INFINITY;
  }

  if (!candidate.hasUnseenRelevantEvents) {
    return Number.NEGATIVE_INFINITY;
  }

  if (
    candidate.nextEligibleAtMs !== null &&
    candidate.nowMs < candidate.nextEligibleAtMs
  ) {
    return Number.NEGATIVE_INFINITY;
  }

  let score = 0;

  if (candidate.directlyAddressed) {
    score += 100;
  }

  if (candidate.responseRequested) {
    score += 80;
  }

  if (candidate.assignedConflict) {
    score += 70;
  }

  score += Math.min(
    candidate.turnsSinceLastSpoke,
    20,
  );

  score -=
    candidate.consecutiveTurns * 40;

  score -=
    candidate.turnsUsed /
      Math.max(1, candidate.turnLimit) *
      30;

  return score;
}

export interface RoomCandidateSelection {
  /** Candidates eligible to run, ordered by score (ties resolved by draw). */
  ordered: RunnableRoomParticipant[];
  /** Persisted draws for score ties (purpose-scoped per cycle). */
  draws: Array<{ purpose: string; candidates: string[]; seed: string; result: string }>;
}

/** Rank candidates by score; deterministic-draw ties. `runSeed`, `cycle`,
 * and `stepSeq` drive the draw purposes so replays are exact. */
export function rankRoomCandidates(
  candidates: RunnableRoomParticipant[],
  input: { runSeed: string; cycle: number; stepSeq: number },
): RoomCandidateSelection {
  const scored = candidates.map((candidate) => ({ candidate, score: scoreRoomCandidate(candidate) }));
  const eligible = scored.filter((entry) => Number.isFinite(entry.score));
  eligible.sort((a, b) => b.score - a.score);
  const ordered: RunnableRoomParticipant[] = [];
  const draws: RoomCandidateSelection['draws'] = [];
  let index = 0;
  while (index < eligible.length) {
    const head = eligible[index]!;
    const group = [head];
    while (index + 1 < eligible.length && eligible[index + 1]!.score === head.score) {
      group.push(eligible[index + 1]!);
      index += 1;
    }
    index += 1;
    if (group.length === 1) {
      ordered.push(group[0]!.candidate);
      continue;
    }
    // Score tie: persisted deterministic draw over the shrinking eligible
    // set, mirroring motion ordering (§remediation Part V).
    const remaining = group.map((entry) => entry.candidate.delegateId);
    let pickOrdinal = 0;
    while (remaining.length > 1) {
      pickOrdinal += 1;
      const purpose = `room_turn_tie_break_c${String(input.cycle).padStart(6, '0')}_p${String(pickOrdinal).padStart(6, '0')}`;
      const pick = deterministicPick(input.runSeed, purpose, input.stepSeq, remaining);
      draws.push({ purpose, candidates: [...remaining], seed: pick.seed, result: pick.result });
      const winner = group.find((entry) => entry.candidate.delegateId === pick.result)!;
      ordered.push(winner.candidate);
      remaining.splice(remaining.indexOf(pick.result), 1);
    }
    const last = group.find((entry) => entry.candidate.delegateId === remaining[0])!;
    ordered.push(last.candidate);
  }
  return { ordered, draws };
}

/** Per-room dispatch cap plus the global concurrency cap (spec §Dispatch). */
export function selectRoomTurns(
  ranked: RoomCandidateSelection['ordered'],
  input: {
    maxConcurrentCalls: number;
    maxPerRoom: number;
  },
): RunnableRoomParticipant[] {
  const perRoom = new Map<string, number>();
  const selected: RunnableRoomParticipant[] = [];
  for (const candidate of ranked) {
    if (selected.length >= input.maxConcurrentCalls) break;
    const roomCount = perRoom.get(candidate.roomId) ?? 0;
    if (roomCount >= input.maxPerRoom) continue;
    perRoom.set(candidate.roomId, roomCount + 1);
    selected.push(candidate);
  }
  return selected;
}

// ---------------------------------------------------------------------------
// Deterministic wake arithmetic
// ---------------------------------------------------------------------------

export const BASE_WAKE_DELAY_MS: Record<RoomWakeReason, number> = {
  periodic_check: 1500,
  directly_addressed: 0,
  mentioned: 400,
  invited: 0,
  join_request_received: 0,
  document_changed: 600,
  document_conflict: 0,
  new_room_message: 500,
  session_closing: 0,
};

/** Deterministic jitter in [0, maxJitterMs) from (runSeed, salt) — the same
 * (seed, room, delegate, wakeOrdinal) always yields the same jitter. */
export function deterministicJitter(
  runSeed: string,
  salt: string,
  maxJitterMs = 3000,
): number {
  const digest = createHash('sha256').update(`${runSeed}:${salt}`).digest();
  const value = digest.readUInt32BE(0);
  return value % maxJitterMs;
}

/** §Phase-4: next wake time = nowMs + baseDelay(reason) + deterministic
 * jitter. Wall-clock pacing never changes simulated session time. */
export function nextWakeAt(
  input: {
    nowMs: number;
    reason: RoomWakeReason;
    runSeed: string;
    roomId: string;
    delegateId: string;
    wakeOrdinal: number;
  },
): number {
  const baseMs = BASE_WAKE_DELAY_MS[input.reason];

  const jitterMs = deterministicJitter(
    input.runSeed,
    [
      input.roomId,
      input.delegateId,
      String(input.wakeOrdinal),
    ].join(':'),
    3000,
  );

  return input.nowMs + baseMs + jitterMs;
}

/** Deterministic scheduler clock: derived from COMMITTED state only
 * (run creation time + one fixed interval per committed step), so planning
 * is a pure function of the run and replay is exact. Wall time never enters
 * the committed room state. */
export const SCHEDULER_STEP_MS = 2000;

export function schedulerClockMs(
  run: { createdAt: string; stepSeq: number },
): number {
  return Date.parse(run.createdAt) + run.stepSeq * SCHEDULER_STEP_MS;
}
