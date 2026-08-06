/**
 * Recovery decision model (remediation addendum §2).
 *
 * Recovery is a decision, not a blind clear: a live worker is rejected, a
 * dead worker's attempt is abandoned transactionally, and nothing is cleared
 * while a legitimate worker still holds the lease.
 */
export type RecoveryDecision =
  | { kind: 'reject_live_worker'; owner: string; epoch: number; leaseExpiresAt: string }
  | { kind: 'abandon_running_attempt'; attemptId: string; reason: 'lease_expired' | 'owner_mismatch' | 'epoch_mismatch' | 'missing_worker' }
  | { kind: 'clear_stale_control'; activeAttemptId: string | null; reason: 'attempt_missing' | 'attempt_terminal' | 'dead_worker_without_attempt' }
  | { kind: 'pause_only' };
