/**
 * §13.1: the persistence kernel — better-sqlite3 connection, PRAGMA
 * configuration, and migration execution (including the version→file map
 * and the migration-021 motion backfill). HarnessDatabase delegates its
 * connection surface (`db`, `name`, `transaction`, `close`,
 * `schemaVersion`) here; the focused repositories receive the raw
 * `db` connection and never open their own.
 */
import Database from 'better-sqlite3';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonicalJson, sha256Canonical } from '../../domain/src/canonical-json.js';
import type { Sqlite } from './repositories.js';

const now = (): string => new Date().toISOString();
export { now };

/** One nesting level of transaction bookkeeping: the post-commit callbacks
 * registered while this transaction (or savepoint) was the active frame. */
type TransactionFrame = {
  afterCommit: Array<() => void>;
};

export class SqliteDatabaseKernel {
  readonly db: Sqlite;
  /** The connection's file path (better-sqlite3 `Database.name`). */
  readonly name: string;
  private transactionFrames: TransactionFrame[] = [];

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.name = this.db.name;
    this.db.pragma('journal_mode = WAL'); this.db.pragma('foreign_keys = ON'); this.db.pragma('synchronous = NORMAL'); this.db.pragma('busy_timeout = 5000');
    this.applyMigrations();
  }

  private readonly migrationFiles: Record<number, string> = {
    1: '001_initial.sql',
    2: '002_create_run_requests.sql',
    3: '003_add_message_payload.sql',
    4: '004_link_invocations_to_steps.sql',
    5: '005_add_runtime_stream.sql',
    6: '006_add_attempt_activity_links.sql',
    7: '007_add_run_control_and_worker_fencing.sql',
    8: '008_add_stream_projection.sql',
    9: '009_add_command_failure.sql',
    10: '010_add_boundary_execution_mode.sql',
    11: '011_drop_legacy_staged_flags.sql',
    12: '012_add_recovery_and_attempt_oc.sql',
    13: '013_attempt_identity_retry_ordinal.sql',
    14: '014_collision_safe_identities.sql',
    15: '015_activity_terminal_states.sql',
    16: '016_projection_generation.sql',
    17: '017_create_request_reservation.sql',
    18: '018_phase0_residual_integrity.sql',
    19: '019_export_audience.sql',
    20: '020_add_committee_sessions.sql',
    21: '021_add_generic_motions.sql',
    22: '022_add_committee_documents.sql',
    23: '023_repair_phase2_motion_backfill.sql',
    24: '024_add_runtime_event_scope.sql',
    25: '025_add_deliberation_rooms.sql',
    26: '026_add_draft_resolution_questions.sql',
    27: '027_add_chair_controls.sql',
    28: '028_participation_window_revision.sql',
    29: '029_delegate_suggestions.sql',
    30: '030_participation_window_responders.sql',
    31: '031_submission_opportunity_index.sql',
    32: '032_context_telemetry_count_method.sql',
    33: '033_create_run_reservation_fencing.sql',
    34: '034_participation_window_context.sql',
    35: '035_controller_effective_unique.sql',
    36: '036_blocking_query_indexes.sql',
    37: '037_planning_snapshot_indexes.sql',
    38: '038_control_assignment_created_at.sql',
    39: '039_submission_context_version.sql',
    40: '040_projection_effects_and_active_generation.sql',
    41: '041_generation_keyed_moments.sql',
    42: '042_submission_responder_index.sql',
    43: '043_runs_status_index.sql',
    44: '044_projection_rebuild_lease.sql',
    45: '045_conference_operations.sql',
    46: '046_repair_conference_operations_fks.sql',
    47: '047_add_document_templates.sql',
    48: '048_add_run_timelines.sql',
    49: '049_add_document_deadlines_and_substantive_votes.sql',
    50: '050_add_preparation_observatory.sql',
    51: '051_add_provider_credentials.sql',
    52: '052_add_web_search_credentials.sql',
    53: '053_add_settings_store.sql',
    54: '054_add_provider_incident_details.sql',
    55: '055_add_identity_sequences.sql',
    56: '056_add_agent_session_lineage.sql',
    57: '057_add_committee_session_lineage.sql',
    58: '058_add_delegate_execution_control.sql',
    59: '059_unify_settings_storage.sql',
    60: '060_add_session_history_repairs.sql',
   61: '061_timeline_snapshots_and_branch_heads.sql',
    62: '062_delegate_branch_stats.sql',
    63: '063_seed_identity_sequences.sql',
    64: '064_branch_owned_memory_heads.sql',
    65: '065_branch_owned_document_heads.sql',
    66: '066_active_lineage_stream_projection.sql',
    67: '067_document_revision_sequences.sql',
    68: '068_document_branch_head_backfill_repair.sql',
    69: '069_identity_namespace_completion.sql',
    70: '070_command_state_branch_identity.sql',
    71: '071_preparation_round_sequence.sql',
    72: '072_command_reservations.sql',
    73: '073_preparation_delegate_activity.sql',
    74: '074_preparation_unverified_round.sql',
    75: '075_increase_settings_store_length.sql',
    76: '076_roll_call.sql',
    77: '077_gsl.sql',
    78: '078_adaptive_hybrid_source_search.sql',
    79: '079_source_embedding_index_state.sql',
    80: '080_abandon_orphaned_scheduled_activities.sql',
    81: '081_unify_execution_control.sql',
    82: '082_attempt_discard_reason.sql',
  };

  private applyMigrations(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const version of Object.keys(this.migrationFiles).map(Number).sort((a, b) => a - b)) {
      const applied = this.db.prepare('SELECT 1 FROM schema_migrations WHERE version=?').get(version) as { 1: number } | undefined;
      if (!applied) {
        // The table-swap migrations (013/014/015/017) drop parent tables that
        // legacy child rows still reference (activities.step_attempt_id,
        // stream_moments.activity_id, ...). With FK enforcement ON the DROP's
        // implicit DELETE fails. The rebuilds copy ids 1:1, so enforcement is
        // suspended for the swap and every FK is re-verified afterwards.
        this.db.pragma('foreign_keys = OFF');
        try {
          this.db.transaction(() => {
            this.db.exec(readFileSync(new URL(`../../../migrations/${this.migrationFiles[version]}`, import.meta.url), 'utf8'));
            if (version === 21) this.backfillMotionsV2();
            this.db.prepare('INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(?, ?)').run(version, now());
          })();
        } finally {
          this.db.pragma('foreign_keys = ON');
        }
        const violations = this.db.pragma('foreign_key_check') as unknown[];
        if (violations.length > 0) {
          throw new Error(`Migration ${version} left dangling foreign keys: ${JSON.stringify(violations)}`);
        }
      }
    }
  }

  /** §Phase-2: legacy moderated rows → motions_v2 canonical payloads + hashes.
   * Runs inside the migration 021 transaction (fresh DBs have no rows). */
  private backfillMotionsV2(): void {
    // §remediation Part VI: each legacy row gets its OWN run's created_at —
    // never `rows[0].run_id`'s timestamp for every row.
    const rows = this.db.prepare(`
      SELECT motions.id, motions.run_id, motions.delegate_id, motions.topic,
             motions.total_seconds, motions.speaker_seconds, motions.valid,
             motions.ruling, motions.created_step_seq,
             runs.created_at AS run_created_at
      FROM motions
      JOIN runs ON runs.id = motions.run_id
      ORDER BY motions.run_id, motions.created_step_seq, motions.id
    `).all() as Array<{ id: string; run_id: string; delegate_id: string; topic: string; total_seconds: number; speaker_seconds: number; valid: number; ruling: string; created_step_seq: number; run_created_at: string }>;
    if (!rows.length) return;
    const insert = this.db.prepare('INSERT INTO motions_v2(id,run_id,step_attempt_id,activity_id,proposer_delegate_id,motion_type,payload_json,payload_hash,validity,ruling_code,ruling_summary,created_step_seq,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (const row of rows) {
      const payload = { motionType: 'moderated_caucus' as const, topic: row.topic, totalDurationSeconds: row.total_seconds, speakerTimeSeconds: row.speaker_seconds };
      insert.run(row.id, row.run_id, null, null, row.delegate_id, 'moderated_caucus', canonicalJson(payload), sha256Canonical(payload), row.valid ? 'valid' : 'invalid', row.valid ? null : 'procedure_invalid', row.ruling, row.created_step_seq, row.run_created_at ?? now());
    }
  }
  /** Run work atomically and publish deferred side effects only after the
   * outer SQLite transaction commits. Three clearly separated phases:
   *
   *   1. run the transaction body (better-sqlite3, nested = savepoints);
   *   2. SQLite COMMIT succeeds (outer) / savepoint releases (nested);
   *   3. publish post-commit effects.
   *
   * Errors in phase 3 NEVER imply phase 2 rolled back: a failing
   * post-commit callback is logged individually and every other callback
   * still runs; the committed result is returned. A rolled-back nested
   * transaction discards its callbacks; a successful nested transaction
   * merges them into the parent frame in registration order. */
  transaction<T>(work: () => T): T {
    const frame: TransactionFrame = { afterCommit: [] };
    this.transactionFrames.push(frame);
    let result: T;
    try {
      result = this.db.transaction(work)();
    } catch (error) {
      // The transaction (or savepoint) rolled back: discard this frame's
      // callbacks entirely — a rolled-back transaction never publishes.
      this.transactionFrames.pop();
      throw error;
    }
    this.transactionFrames.pop();
    if (this.transactionFrames.length === 0) {
      // Outer COMMIT succeeded. Publish AFTER bookkeeping is fully reset;
      // a failing callback must not corrupt the stack nor surface as a
      // transaction failure (best-effort publication plus durable catch-up).
      for (const callback of frame.afterCommit) {
        try {
          callback();
        } catch (error) {
          console.error('[sqlite-kernel] post-commit callback failed (the database commit itself succeeded):', error);
        }
      }
    } else {
      // Nested transaction committed its savepoint: merge its callbacks
      // into the parent frame, preserving registration order.
      this.transactionFrames[this.transactionFrames.length - 1]!.afterCommit.push(...frame.afterCommit);
    }
    return result;
  }

  /** Schedule an external side effect after the enclosing outer commit. */
  afterCommit(callback: () => void): void {
    if (this.transactionFrames.length === 0) callback();
    else this.transactionFrames[this.transactionFrames.length - 1]!.afterCommit.push(callback);
  }
  close(): void { this.db.close(); }

  /** Audit-export helpers (Phase 9/§26): whitelisted table dumps plus envelope queries. */
  schemaVersion(): number { return (this.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number }).version; }
}
