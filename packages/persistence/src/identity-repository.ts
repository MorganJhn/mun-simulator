/**
 * §9: durable run-scoped identity allocation. Reservation is a single atomic
 * UPDATE inside the caller's transaction — collision-free, retry-safe
 * (a retried step reserves again; gaps are harmless, ids never collide),
 * rollback-safe (the sequence never rewinds), branch-safe (run-scoped), and
 * independent of entity counts and mutable procedural state.
 */
import type { Database } from 'better-sqlite3';

export const IDENTITY_NAMESPACES = ['committee_document', 'committee_session'] as const;
export type IdentityNamespace = (typeof IDENTITY_NAMESPACES)[number];

export class IdentityRepository {
  constructor(private readonly db: Database) {}

  /** Seed the sequence rows for a freshly created run (inside the run
   * creation transaction). */
  bootstrap(runId: string): void {
    const insert = this.db.prepare('INSERT OR IGNORE INTO run_identity_sequences(run_id,namespace,next_ordinal) VALUES(?,?,1)');
    for (const namespace of IDENTITY_NAMESPACES) insert.run(runId, namespace);
  }

  /** Reserve the next ordinal for the namespace — atomic and idempotent
   * per (run, namespace). */
  reserve(runId: string, namespace: IdentityNamespace): number {
    this.db.prepare('INSERT OR IGNORE INTO run_identity_sequences(run_id,namespace,next_ordinal) VALUES(?,?,1)').run(runId, namespace);
    this.db.prepare('UPDATE run_identity_sequences SET next_ordinal = next_ordinal + 1 WHERE run_id=? AND namespace=?').run(runId, namespace);
    const row = this.db.prepare('SELECT next_ordinal AS nextOrdinal FROM run_identity_sequences WHERE run_id=? AND namespace=?').get(runId, namespace) as { nextOrdinal: number } | undefined;
    if (!row) throw new Error('Identity sequence unavailable.');
    return row.nextOrdinal - 1;
  }

  /** Current next ordinal (diagnostics/tests). */
  peek(runId: string, namespace: IdentityNamespace): number {
    const row = this.db.prepare('SELECT next_ordinal AS nextOrdinal FROM run_identity_sequences WHERE run_id=? AND namespace=?').get(runId, namespace) as { nextOrdinal: number } | undefined;
    return row?.nextOrdinal ?? 1;
  }
}
