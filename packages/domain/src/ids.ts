/**
 * Shared deterministic id helpers — one home for the run-hash / delegate /
 * step / note mints previously copy-pasted across application + persistence.
 */
import { createHash } from 'node:crypto';
import { sha256Canonical } from './canonical-json.js';

/** §6.1: 96-bit sha256 run marker; global keys never depend on an 8-char suffix. */
export function runHash(runId: string): string {
  return createHash('sha256').update(runId).digest('hex').slice(0, 24);
}

/** Deterministic delegate id: 1-based roster index. */
export function delegateId(runId: string, index1Based: number): string {
  return `del_${runHash(runId)}_${String(index1Based).padStart(4, '0')}`;
}

/** Committing-step id for a 1-based step seq. */
export function stepId(runId: string, stepSeq: number): string {
  return `${runId}_step_${String(stepSeq).padStart(6, '0')}`;
}

/** Stable note id from the note's identity material. */
export function noteId(input: unknown): string {
  return `note_${sha256Canonical(input).slice(0, 24)}`;
}

/** §backroom-diplomacy: deterministic per-group channel id — re-deriving the
 * same members yields the same id, so re-entry reuses the channel. */
export function channelId(input: unknown): string {
  return `dip_${sha256Canonical(input).slice(0, 24)}`;
}

/** §C3 backroom convergence: deterministic per-group ROOM id — same
 * contract as channelId but landing in deliberation_rooms. Re-deriving the
 * same members yields the same id, so re-entry reuses the room. */
export function backroomRoomId(input: unknown): string {
  return `room_brm_${sha256Canonical(input).slice(0, 24)}`;
}
