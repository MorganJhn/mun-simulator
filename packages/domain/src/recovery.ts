/**
 * Recovery decision model (remediation addendum §2).
 *
 * Recovery is a decision, not a blind clear: a live worker is rejected, a
 * dead worker's attempt is abandoned transactionally, and nothing is cleared
 * while a legitimate worker still holds the lease.
 */
export type RecoveryDecision =
  | { kind: 'no_recovery_needed'; reason: string }
  | {
      kind: 'recover_dead_worker';
      attemptId: string;
      owner: string;
      epoch: number;
      reason: 'lease_expired' | 'owner_mismatch' | 'missing_worker';
    }
  | {
      kind: 'reject_live_worker';
      attemptId: string;
      owner: string;
      epoch: number;
      leaseExpiresAt: string;
    };
