/**
 * §remediation: ONE command-replay decision for every application_commands
 * writer. Sites: the v2 control route, executeCommand (index), chair
 * commands, and the acceptControl acceptance itself. The decision is the
 * same everywhere — same key + same run/type/hash → replay or in-flight
 * no-op; a reused key with different content → idempotency_conflict.
 *
 * Replays stay at the call sites (each returns its own view shape); only
 * the conflict/replay decision is shared.
 */
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { ConflictError } from './errors.js';

export type CommandRecord = {
  runId: string;
  type: string;
  requestHash: string;
  status: 'accepted' | 'running' | 'completed' | 'failed';
  resultJson: string | null;
  failureJson: string | null;
};

/** Outcome of the shared decision for an existing record. */
export type CommandReplayDecision<T> =
  | { kind: 'replay'; result: T }
  | { kind: 'in_flight'; status: 'accepted' | 'running' }
  | { kind: 'failed'; failure: { message?: string; code?: string | null } }
  | { kind: 'proceed' };

/** The one decision. `hashOf` defaults to the canonical hash of `request`. */
export function decideCommandReplay<T>(
  recorded: CommandRecord,
  expected: { runId: string; type: string; request: unknown },
  replayOf: (record: CommandRecord) => T,
): CommandReplayDecision<T> {
  if (recorded.runId !== expected.runId || recorded.type !== expected.type || recorded.requestHash !== sha256Canonical(expected.request)) {
    throw new ConflictError('The command id was already used for a different request.', 'idempotency_conflict');
  }
  if (recorded.status === 'completed') return { kind: 'replay', result: replayOf(recorded) };
  if (recorded.status === 'failed') return { kind: 'failed', failure: JSON.parse(recorded.failureJson ?? '{}') as { message?: string; code?: string | null } };
  return { kind: 'in_flight', status: recorded.status };
}
