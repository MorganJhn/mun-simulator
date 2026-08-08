import Database, { type Statement } from 'better-sqlite3';
/** Shared trace-event row mapper (PERF-01): one JSON parse per row, used by
 * every event accessor so the specialized queries stay consistent. */
function traceEventFromRow(r: Record<string, unknown>): TraceEvent {
  return { id: r.id as string, stepId: r.step_id as string, eventSeq: r.event_seq as number, publicSeq: r.public_seq as number | null, visibility: r.visibility as Visibility, type: r.type as string, actorId: r.actor_id as string | null, content: r.content as string, payload: JSON.parse(r.payload_json as string) as Record<string, unknown>, createdAt: r.created_at as string };
}

import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { DelegateView, MotionView, ProceduralPhase, RunConfig, RunStatus, RunView, TraceEvent, Visibility } from '../../contracts/src/index.js';
import { canTransitionStatus, type CommitteeDocumentStatus } from '../../domain/src/documents.js';
import type { Scenario } from '../../scenario/src/index.js';
import type { CommitEffects } from '../../domain/src/resolution-outcome.js';
import type { NewRuntimeEvent } from '../../domain/src/runtime-event.js';
import { canonicalJson, sha256Canonical } from '../../domain/src/canonical-json.js';
import { Xoshiro128StarStar } from '../../domain/src/prng.js';
import { SqliteRuntimeEventStore } from './repositories.js';

export type Sqlite = InstanceType<typeof Database>;
export type { CommitEffects } from '../../domain/src/resolution-outcome.js';
const now = (): string => new Date().toISOString();

/**
 * §Step 4A: persistence-owned export descriptor registry.
 *
 * Every exported collection is described here — table name, record type,
 * TOTAL order, and run-scoping strategy — so callers never pass ad hoc SQL
 * identifiers into `tableRows`. A descriptor's `orderBy` is valid only when
 * it ends in a unique id column or the complete declared composite
 * primary/unique key (validated against migrations 001-025).
 *
 * Scoping: `direct_run_id` filters the table's own run_id column;
 * `parent_join` scopes child rows that lack run_id through an owning parent
 * table (deliberation_room_memberships joins deliberation_rooms;
 * committee_document_* child tables join committee_documents). The export
 * never retrieves child rows solely because their ids are known.
 *
 * Authoritativeness (Step 4A §14): rows carrying `record_state` are
 * authoritative iff record_state = 'committed'. Room lifecycle tables
 * without a record_state column are written ONLY inside a committed step
 * transaction (migration 025), so their exported rows are always
 * authoritative.
 */
export type ExportTableKey = keyof typeof EXPORT_TABLES;
/** §corrective S14: the document child keys whose public export plan is a
 * parent EXISTS — the only keys `publicOnly` iteration may filter. */
export const DOCUMENT_CHILD_TABLE_KEYS = new Set<ExportTableKey>([
  'committeeDocumentRevisions',
  'committeeDocumentOperations',
  'committeeDocumentComments',
  'committeeDocumentRoles',
  'committeeDocumentLocks',
  'committeeDocumentConflicts',
  'documentWorkspaceLinks',
]);
/** §corrective F0: a fenced create-run reservation lease. `holderToken` is
 * random per acquisition; `generation` increases on every takeover. All
 * ownership mutations are CAS updates keyed on (holder_token, generation). */
export interface CreateReservationLease {
  commandId: string;
  requestHash: string;
  holderToken: string;
  generation: number;
  leaseExpiresAt: string;
}
/** Durable create-run reservation row (the idempotency source of truth). */
export interface CreateRequestRecord {
  requestHash: string;
  status: 'reserved' | 'completed' | 'failed';
  result: unknown | null;
  failure: unknown | null;
  leaseExpiresAt: string | null;
  holderToken: string | null;
  generation: number;
}
export interface ExportTableDescriptor {
  table: string;
  recordType: string;
  orderBy: readonly string[];
  scope:
    | { type: 'direct_run_id'; runIdColumn: string }
    | { type: 'parent_join'; parentTable: string; parentAlias: string; childAlias: string; joinSql: string; parentRunIdColumn: string };
  /** §corrective S14: computed authoritative flag via a fixed registry-owned
   * join — the export never materializes attempt/activity maps. */
  authoritativeJoin?: string;
  authoritativeExpression?: string;
  /** §9.3: extra row predicate (direct-scope tables only) — e.g. exports of
   * stream_moments must never leak a superseded projection generation. */
  whereSql?: string;
}
export const EXPORT_TABLES = {
  resolutionSteps: { table: 'resolution_steps', recordType: 'step', orderBy: ['step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  traceEvents: { table: 'trace_events', recordType: 'event', orderBy: ['event_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  proceduralSnapshots: { table: 'procedural_snapshots', recordType: 'state_snapshot', orderBy: ['step_seq'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  sessions: { table: 'agent_sessions', recordType: 'session', orderBy: ['generation', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  motions: { table: 'motions', recordType: 'motion', orderBy: ['created_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  committeeSessions: { table: 'committee_sessions', recordType: 'committee_session', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  motionsV2: { table: 'motions_v2', recordType: 'motion_v2', orderBy: ['created_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  committeeDocuments: { table: 'committee_documents', recordType: 'committee_document', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  committeeDocumentRevisions: { table: 'committee_document_revisions', recordType: 'committee_document_revision', orderBy: ['revision', 'id'], scope: { type: 'parent_join', parentTable: 'committee_documents', parentAlias: 'document', childAlias: 'child', joinSql: 'document.id = child.document_id', parentRunIdColumn: 'run_id' } },
  committeeDocumentOperations: { table: 'committee_document_operations', recordType: 'committee_document_operation', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  committeeDocumentConflicts: { table: 'committee_document_conflicts', recordType: 'committee_document_conflict', orderBy: ['id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  committeeDocumentLocks: { table: 'committee_document_locks', recordType: 'committee_document_lock', orderBy: ['locked_at_step_seq', 'id'], scope: { type: 'parent_join', parentTable: 'committee_documents', parentAlias: 'document', childAlias: 'child', joinSql: 'document.id = child.document_id', parentRunIdColumn: 'run_id' } },
  committeeDocumentRoles: { table: 'committee_document_roles', recordType: 'committee_document_role', orderBy: ['created_at', 'document_id', 'delegate_id', 'role'], scope: { type: 'parent_join', parentTable: 'committee_documents', parentAlias: 'document', childAlias: 'child', joinSql: 'document.id = child.document_id', parentRunIdColumn: 'run_id' } },
  committeeDocumentComments: { table: 'committee_document_comments', recordType: 'committee_document_comment', orderBy: ['created_at', 'id'], scope: { type: 'parent_join', parentTable: 'committee_documents', parentAlias: 'document', childAlias: 'child', joinSql: 'document.id = child.document_id', parentRunIdColumn: 'run_id' } },
  invocations: { table: 'invocations', recordType: 'invocation', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  providerMessages: { table: 'provider_messages', recordType: 'provider_message', orderBy: ['message_order', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  contextTelemetry: { table: 'context_telemetry', recordType: 'context_telemetry', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  toolCalls: { table: 'tool_calls', recordType: 'tool_call', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  researchRevisions: { table: 'research_revisions', recordType: 'research_revision', orderBy: ['revision', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  notebookRevisions: { table: 'notebook_revisions', recordType: 'notebook_revision', orderBy: ['revision', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  sourceAccesses: { table: 'source_accesses', recordType: 'source_access', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  ballots: { table: 'ballots', recordType: 'ballot', orderBy: ['created_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  randomDraws: { table: 'random_draws', recordType: 'random_draw', orderBy: ['step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  stepAttempts: { table: 'step_attempts', recordType: 'step_attempt', orderBy: ['intended_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  // §corrective S14 (§16.3): activity authoritativeness is a computed
  // iterator field — the export never materializes attempt/activity maps.
  activities: { table: 'activities', recordType: 'activity', orderBy: ['started_stream_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' }, authoritativeJoin: 'LEFT JOIN step_attempts att ON att.id = activities.step_attempt_id', authoritativeExpression: "CASE WHEN att.status = 'committed' THEN 1 ELSE 0 END" },
  activityTraceNodes: { table: 'activity_trace_nodes', recordType: 'activity_trace_node', orderBy: ['ordinal', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' }, authoritativeJoin: 'LEFT JOIN activities act ON act.id = activity_trace_nodes.activity_id LEFT JOIN step_attempts att ON att.id = act.step_attempt_id', authoritativeExpression: "CASE WHEN att.status = 'committed' THEN 1 ELSE 0 END" },
  runtimeEvents: { table: 'runtime_events', recordType: 'runtime_event', orderBy: ['stream_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  streamMoments: { table: 'stream_moments', recordType: 'stream_moment', orderBy: ['last_stream_seq', 'id', 'projection_generation'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' }, whereSql: "stream_moments.projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)" },
  runControl: { table: 'run_control', recordType: 'run_control', orderBy: ['run_id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  // §Step 4A §9-§11: Phase-4 deliberation-room tables. Orders follow the
  // recommended total orders, verified against the migration 025 PKs.
  deliberationRooms: { table: 'deliberation_rooms', recordType: 'deliberation_room', orderBy: ['created_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  deliberationRoomMemberships: { table: 'deliberation_room_memberships', recordType: 'deliberation_room_membership', orderBy: ['room_id', 'delegate_id', 'joined_step_seq', 'id'], scope: { type: 'parent_join', parentTable: 'deliberation_rooms', parentAlias: 'room', childAlias: 'child', joinSql: 'room.id = child.room_id', parentRunIdColumn: 'run_id' } },
  delegateRoomPresence: { table: 'delegate_room_presence', recordType: 'delegate_room_presence', orderBy: ['delegate_id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  deliberationRoomMessages: { table: 'deliberation_room_messages', recordType: 'deliberation_room_message', orderBy: ['room_id', 'room_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  deliberationRoomCycleBudgets: { table: 'deliberation_room_cycle_budgets', recordType: 'deliberation_room_cycle_budget', orderBy: ['room_id', 'cycle', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  roomParticipantRuntime: { table: 'room_participant_runtime', recordType: 'room_participant_runtime', orderBy: ['room_id', 'delegate_id', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  roomSchedulerDecisions: { table: 'room_scheduler_decisions', recordType: 'room_scheduler_decision', orderBy: ['parent_session_id', 'cycle', 'decision_ordinal', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  roomWakes: { table: 'room_wakes', recordType: 'room_wake', orderBy: ['room_id', 'cycle', 'wake_ordinal', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  documentWorkspaceLinks: { table: 'document_workspace_links', recordType: 'document_workspace_link', orderBy: ['document_id', 'linked_at_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  delegateActionOpportunities: { table: 'delegate_action_opportunities', recordType: 'delegate_action_opportunity', orderBy: ['window_id', 'delegate_id', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  // §Phase-7: Chair controls + controller-neutral delegate tables.
  draftResolutionQuestions: { table: 'draft_resolution_questions', recordType: 'draft_resolution_question', orderBy: ['session_id', 'created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  chairCommands: { table: 'chair_commands', recordType: 'chair_command', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  participationWindows: { table: 'participation_windows', recordType: 'participation_window', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  delegateActionSubmissions: { table: 'delegate_action_submissions', recordType: 'delegate_action_submission', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  delegateSuggestions: { table: 'delegate_suggestions', recordType: 'delegate_suggestion', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  delegateControlAssignments: { table: 'delegate_control_assignments', recordType: 'delegate_control_assignment', orderBy: ['active_from_step_seq', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  delegateMessages: { table: 'delegate_messages', recordType: 'delegate_message', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
  delegateMessageDeliveries: { table: 'delegate_message_deliveries', recordType: 'delegate_message_delivery', orderBy: ['created_at', 'id'], scope: { type: 'direct_run_id', runIdColumn: 'run_id' } },
} as const satisfies Record<string, ExportTableDescriptor>;

export function migrate(path: string): HarnessDatabase { return new HarnessDatabase(path); }
function rowToMotionView(row: Record<string, unknown>): MotionView {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    proposerDelegateId: String(row.proposer_delegate_id),
    motionType: String(row.motion_type) as MotionView['motionType'],
    payload: JSON.parse(String(row.payload_json)) as MotionView['payload'],
    payloadHash: String(row.payload_hash),
    validity: String(row.validity) as MotionView['validity'],
    rulingCode: row.ruling_code === null ? null : String(row.ruling_code),
    rulingSummary: row.ruling_summary === null ? null : String(row.ruling_summary),
    createdStepSeq: Number(row.created_step_seq),
    createdAt: String(row.created_at),
  };
}
function operationTargetColumn(operation: { type: string; clauseId?: string; subclauseId?: string }): string | null {
  if (operation.type === 'set_title' || operation.type === 'set_topic') return operation.type === 'set_title' ? 'title' : 'topic';
  if (operation.type === 'comment') return null;
  return operation.clauseId ?? operation.subclauseId ?? null;
}
function expectedTargetRevisionColumn(operation: { type: string; expectedClauseRevision?: number; expectedSubclauseRevision?: number }): number | null {
  return operation.expectedClauseRevision ?? operation.expectedSubclauseRevision ?? null;
}
export class HarnessDatabase {
  readonly db: Sqlite;
  /** §audit PERF-07: prepared-statement cache — the commit-step effect
   * writers never re-parse SQL per commit (the same statements dominate
   * every advance). */
  private readonly stmtCache = new Map<string, Statement>();
  private stmt(sql: string): Statement {
    let statement = this.stmtCache.get(sql);
    if (!statement) { statement = this.db.prepare(sql); this.stmtCache.set(sql, statement); }
    return statement;
  }
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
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
  close(): void { this.db.close(); }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }
  /** §15.1: the ENTIRE run bootstrap commits in ONE transaction — scenario
   * snapshot, run row, stream sequence, control row, delegates + research
   * revision zero, scenario source documents + chunks + FTS rows,
   * preparation sessions, the initial procedural snapshot (step 0), and —
   * when `commandId` is given — the create-run idempotency record. No run
   * record is visible before this transaction commits.
   */
  createRun(input: { id: string; snapshotId: string; scenario: Scenario; mode: 'mock' | 'provider'; seed: string; config: RunConfig; countries: string[]; state: unknown; commandId?: string; lease?: CreateReservationLease }): RunView {
    const timestamp = now();
    return this.transaction(() => {
      const hash = sha256Canonical(input.scenario);
      this.db.prepare('INSERT INTO scenario_snapshots VALUES (?, ?, ?, ?, ?)').run(input.snapshotId, input.config.scenarioId, JSON.stringify(input.scenario), hash, timestamp);
      this.db.prepare('INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, NULL)').run(input.id, input.snapshotId, input.mode, input.seed, 'paused', 'preparation', JSON.stringify(input.config), JSON.stringify(input.state), timestamp, timestamp);
      this.db.prepare('INSERT OR IGNORE INTO run_stream_sequences(run_id,next_stream_seq) VALUES(?,0)').run(input.id);
      this.db.prepare('INSERT OR IGNORE INTO run_control(run_id,desired_state,execution_mode,remaining_step_budget,pause_after_step,stop_requested,control_revision,worker_owner,worker_epoch,lease_expires_at,heartbeat_at,active_attempt_id,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(input.id, 'paused', 'manual', null, 0, 0, 0, null, 0, null, null, null, timestamp);
      const addDelegate = this.db.prepare('INSERT INTO run_delegates VALUES (?, ?, ?, ?, 0)');
      const addMemory = this.db.prepare('INSERT INTO research_revisions(run_id,delegate_id,revision,content,code_points,hash,parent_revision,committed_step_seq) VALUES(?,?,?,?,?,?,NULL,NULL)');
      for (const [index, country] of input.countries.entries()) { const runHash = createHash('sha256').update(input.id).digest('hex').slice(0, 24); const id = `del_${runHash}_${String(index + 1).padStart(4, '0')}`; addDelegate.run(id, input.id, country, index + 1); addMemory.run(input.id, id, 0, '', 0, createHash('sha256').update('').digest('hex')); }
      // Scenario source documents, chunks, and FTS rows (§15.1).
      const sourceInsert = this.db.prepare('INSERT OR IGNORE INTO source_documents(id,scenario_snapshot_id,title,text,hash) VALUES(?,?,?,?,?)');
      const chunkInsert = this.db.prepare('INSERT OR IGNORE INTO source_chunks(id,source_document_id,chunk_index,text,start_offset,end_offset) VALUES(?,?,?,?,?,?)');
      const fts = this.db.prepare('INSERT INTO source_chunks_fts(chunk_id,text) VALUES(?,?)');
      for (const source of input.scenario.sources) {
        sourceInsert.run(`src_${input.snapshotId}_${source.id}`, input.snapshotId, source.title, source.text, source.hash);
        let offset = 0;
        for (const chunk of source.chunks) {
          const id = `chunk_${input.snapshotId}_${source.id}_${chunk.index}`;
          chunkInsert.run(id, `src_${input.snapshotId}_${source.id}`, chunk.index, chunk.text, offset, offset + chunk.text.length);
          fts.run(id, chunk.text);
          offset += chunk.text.length;
        }
      }
      // Preparation sessions (§15.1).
      for (const delegate of this.delegates(input.id)) this.addSession(input.id, delegate.id, 'preparation', 1);
      // Initial procedural snapshot at step 0 (§15.1).
      this.db.prepare('INSERT INTO procedural_snapshots VALUES(?,?,?,?,?)').run(input.id, 0, JSON.stringify(input.state), sha256Canonical(input.state), timestamp);
      const run = this.getRun(input.id)!;
      // §14.5/§15.1: the idempotency record completes in the SAME
      // transaction. §corrective F0: the completion is a CAS on the
      // holder's (token, generation) — a fenced holder must not commit a
      // second run, so a lost CAS aborts the whole create transaction.
      if (input.lease !== undefined) {
        if (!this.completeCreateRequest(input.lease, run)) {
          throw Object.assign(new Error('The create reservation was taken over while bootstrapping.'), { code: 'create_reservation_fenced' });
        }
      } else if (input.commandId !== undefined) {
        this.saveCreateRequest(input.commandId, '', run);
      }
      return run;
    });
  }
  getRun(id: string): RunView | undefined { const r = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as Record<string, unknown> | undefined; if (!r) return undefined; return { id: r.id as string, status: r.status as RunStatus, phase: r.phase as ProceduralPhase, stepSeq: r.step_seq as number, seed: r.seed as string, mode: r.mode as 'mock' | 'provider', config: JSON.parse(r.config_json as string) as RunConfig, createdAt: r.created_at as string, updatedAt: r.updated_at as string }; }
  listRuns(): RunView[] { return (this.db.prepare('SELECT id FROM runs ORDER BY created_at DESC').all() as { id: string }[]).map(({ id }) => this.getRun(id)!); }
  state(runId: string): Record<string, unknown> { const row = this.db.prepare('SELECT state_json FROM runs WHERE id=?').get(runId) as { state_json: string } | undefined; if (!row) throw new Error('Run not found'); return JSON.parse(row.state_json) as Record<string, unknown>; }
  scenario(runId:string):Scenario { const row=this.db.prepare('SELECT scenario_snapshots.content_json FROM runs JOIN scenario_snapshots ON scenario_snapshots.id=runs.scenario_snapshot_id WHERE runs.id=?').get(runId) as {content_json:string}|undefined;if(!row)throw new Error('Run scenario not found');return JSON.parse(row.content_json) as Scenario; }
  delegates(runId: string): DelegateView[] { return (this.db.prepare('SELECT id,country,roster_position,speaking_count FROM run_delegates WHERE run_id=? ORDER BY roster_position').all(runId) as Record<string, unknown>[]).map((row) => ({ id: row.id as string, country: row.country as string, rosterPosition: row.roster_position as number, speakingCount: row.speaking_count as number })); }
  preflightCommit(runId: string, attemptId: string, expectedPhase: string, expectedStepSeq: number, expectedStateBeforeHash: string): void {
    this.transaction(() => {
      const run = this.getRun(runId);
      const attempt = this.db.prepare('SELECT status,intended_step_seq,phase_before,state_before_hash,worker_owner,worker_epoch FROM step_attempts WHERE id=? AND run_id=?').get(attemptId, runId) as { status: string; intended_step_seq: number; phase_before: string; state_before_hash: string | null; worker_owner: string; worker_epoch: number } | undefined;
      if (!run || !attempt || attempt.status !== 'running') throw Object.assign(new Error('Commit fencing gate rejected the attempt.'), { code: 'worker_fenced' });
      if (attempt.intended_step_seq !== expectedStepSeq || attempt.phase_before !== expectedPhase) throw Object.assign(new Error('Commit fencing gate rejected stale step or phase.'), { code: 'stale_execution' });
      if (!attempt.state_before_hash || attempt.state_before_hash !== expectedStateBeforeHash) throw Object.assign(new Error('Commit fencing gate rejected stale state.'), { code: 'stale_attempt_state' });
      const control = this.db.prepare('SELECT worker_owner,worker_epoch,lease_expires_at,active_attempt_id FROM run_control WHERE run_id=?').get(runId) as { worker_owner: string | null; worker_epoch: number; lease_expires_at: string | null; active_attempt_id: string | null } | undefined;
      if (!control || control.active_attempt_id !== attemptId || control.worker_owner !== attempt.worker_owner || control.worker_epoch !== attempt.worker_epoch || !control.lease_expires_at || control.lease_expires_at <= now()) throw Object.assign(new Error('Commit fencing gate rejected worker ownership.'), { code: 'worker_fenced' });
      const openActivities = this.db.prepare("SELECT COUNT(*) AS n FROM activities WHERE step_attempt_id=? AND status IN ('scheduled','running','waiting')").get(attemptId) as { n: number };
      if (openActivities.n > 0) throw Object.assign(new Error('Commit fencing gate found open activities.'), { code: 'stale_execution' });
      const openTrace = this.db.prepare("SELECT COUNT(*) AS n FROM activity_trace_nodes WHERE activity_id IN (SELECT id FROM activities WHERE step_attempt_id=?) AND status NOT IN ('completed','failed','cancelled','abandoned')").get(attemptId) as { n: number };
      if (openTrace.n > 0) throw Object.assign(new Error('Commit fencing gate found open trace nodes.'), { code: 'stale_execution' });
    });
  }

  commitStep(runId: string, type: string, summary: string, next: { status?: RunStatus; phase: ProceduralPhase; state: unknown; events: Array<Omit<TraceEvent, 'id' | 'stepId' | 'eventSeq' | 'publicSeq' | 'createdAt'>>; effects?: CommitEffects; attempt?: { id: string } }): { stepId: string; stepSeq: number } {
    return this.transaction(() => { const run = this.getRun(runId); if (!run) throw new Error('Run not found'); const stepSeq = run.stepSeq + 1; const stepId = `${runId}_step_${String(stepSeq).padStart(6, '0')}`; const timestamp = now(); const effects=next.effects??{}; const roomRuntimeInputs: NewRuntimeEvent[] = []; this.stmt('INSERT INTO resolution_steps(id,run_id,step_seq,type,status,summary,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?)').run(stepId,runId,stepSeq,type,'committed',summary,timestamp,timestamp); let eventSeq = (this.stmt('SELECT COALESCE(MAX(event_seq),0) n FROM trace_events WHERE run_id=?').get(runId) as {n:number}).n; let publicSeq = (this.stmt('SELECT COALESCE(MAX(public_seq),0) n FROM trace_events WHERE run_id=?').get(runId) as {n:number}).n; const insert = this.stmt('INSERT INTO trace_events VALUES(?,?,?,?,?,?,?,?,?,?,?)'); for (const event of next.events) { eventSeq += 1; const publicValue = event.visibility === 'public' ? ++publicSeq : null; insert.run(`${runId}_evt_${String(eventSeq).padStart(6,'0')}`,runId,stepId,eventSeq,publicValue,event.visibility,event.type,event.actorId,event.content,JSON.stringify(event.payload),timestamp); }
      this.writeDelegateSessionEffects(effects, runId, stepId, stepSeq);
      if(effects.motions?.length)this.insertMany(runId,stepSeq,effects.motions);
      this.writeBallotAndDrawEffects(effects, runId, stepId, stepSeq, timestamp);
      this.writeCommitteeSessionEffects(effects, runId, stepId, timestamp);
      this.writeChairCommandResults(effects, stepId, timestamp);
      this.writeParticipationSettlements(effects, stepId, timestamp);
      this.writeDocumentEffects(effects, runId, stepId, timestamp, roomRuntimeInputs);

      // §Phase-4: deliberation-room effects — shared with the human action
      // path (applyRoomEffects); every CAS guard lives in commitRoomEffects.
      this.commitRoomEffects(runId, stepId, effects, roomRuntimeInputs, timestamp);
      // §6.3: every committed step has one owning attempt; session-history
      // folding is strictly attempt-scoped — never swept by run alone.
      if (!next.attempt) throw new Error('A committed step requires its owning step attempt.');
      const attemptRow=this.stmt('SELECT resolution_type,worker_epoch,intended_step_seq,phase_before,worker_owner,status,state_before_hash FROM step_attempts WHERE id=?').get(next.attempt.id) as {resolution_type:string;worker_epoch:number;intended_step_seq:number;phase_before:string;worker_owner:string;status:string;state_before_hash:string|null}|undefined;
      if (!attemptRow) throw new Error(`Step attempt ${next.attempt.id} does not exist.`);
      // §4.2: only a running attempt may commit.
      if (attemptRow.status !== 'running') {
        throw Object.assign(new Error(`Step attempt ${next.attempt.id} is ${attemptRow.status}; only a running attempt may commit.`), { code: 'worker_fenced' });
      }
      // §4.4: the attempt must target exactly the next step from the phase it planned against.
      if (attemptRow.intended_step_seq !== run.stepSeq + 1) {
        throw Object.assign(new Error(`Step attempt ${next.attempt.id} targets step ${attemptRow.intended_step_seq} but the run is at step ${run.stepSeq}.`), { code: 'stale_execution' });
      }
      if (attemptRow.phase_before !== run.phase) {
        throw Object.assign(new Error(`Step attempt ${next.attempt.id} planned for phase ${attemptRow.phase_before} but the run is in ${run.phase}.`), { code: 'stale_execution' });
      }
      const control = this.stmt('SELECT worker_owner,worker_epoch,lease_expires_at,active_attempt_id FROM run_control WHERE run_id=?').get(runId) as { worker_owner: string | null; worker_epoch: number; lease_expires_at: string | null; active_attempt_id: string | null } | undefined;
      if (!control || control.worker_owner !== attemptRow.worker_owner || control.worker_epoch !== attemptRow.worker_epoch) throw Object.assign(new Error(`Fencing: worker ${attemptRow.worker_owner} epoch ${attemptRow.worker_epoch} no longer holds the lease for run ${runId}.`), { code: 'worker_fenced' });
      if (control.lease_expires_at === null || control.lease_expires_at <= timestamp) throw Object.assign(new Error(`Fencing: the worker lease for run ${runId} expired before commit.`), { code: 'worker_fenced' });
      if (control.active_attempt_id !== next.attempt.id) throw Object.assign(new Error(`Fencing: run ${runId} active attempt is ${control.active_attempt_id ?? 'none'}, not ${next.attempt.id}.`), { code: 'worker_fenced' });
      // §7.1: a committed attempt contains no scheduled/running/waiting activity.
      const openActivities = this.stmt("SELECT COUNT(*) AS n FROM activities WHERE step_attempt_id=? AND status IN ('scheduled','running','waiting')").get(next.attempt.id) as { n: number };
      if (openActivities.n > 0) {
        throw new Error(`Step attempt ${next.attempt.id} commits with ${openActivities.n} non-terminal activities.`);
      }
      // §4.5: the attempt must have planned against the current authoritative state.
      const stateBeforeHash = sha256Canonical(this.state(runId));
      if (attemptRow.state_before_hash !== null && attemptRow.state_before_hash !== stateBeforeHash) {
        throw Object.assign(new Error(`Step attempt ${next.attempt.id} planned against a different state than the run now holds.`), { code: 'stale_attempt_state' });
      }
      // §audit PERF-08: no history_json folding — provider_messages rows are the
      // canonical session history (materialized by activeSessionInfo).
      const hash = sha256Canonical(next.state); this.stmt('INSERT INTO procedural_snapshots VALUES(?,?,?,?,?)').run(runId,stepSeq,JSON.stringify(next.state),hash,timestamp); if(attemptRow){this.stmt("UPDATE invocations SET status='committed', step_seq=? WHERE run_id=? AND status='validated' AND step_attempt_id=?").run(stepSeq,runId,next.attempt.id);this.stmt("UPDATE provider_messages SET record_state='committed' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,next.attempt.id);this.stmt("UPDATE context_telemetry SET record_state='committed' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,next.attempt.id);this.stmt("UPDATE tool_calls SET record_state='committed' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,next.attempt.id);this.stmt("UPDATE source_accesses SET record_state='committed' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,next.attempt.id);}else{this.stmt("UPDATE invocations SET status='committed', step_seq=? WHERE run_id=? AND status='validated'").run(stepSeq,runId);this.stmt("UPDATE provider_messages SET record_state='committed' WHERE run_id=? AND record_state='staged'").run(runId);this.stmt("UPDATE context_telemetry SET record_state='committed' WHERE run_id=? AND record_state='staged'").run(runId);} this.stmt('UPDATE runs SET status=?,phase=?,step_seq=?,state_json=?,updated_at=? WHERE id=?').run(next.status ?? run.status,next.phase,stepSeq,JSON.stringify(next.state),timestamp,runId);
      // Authoritative runtime events, appended in the SAME transaction as the
      // committed step (revision directive §9.7, §4.8).
      const spine = new SqliteRuntimeEventStore(this.db);
      // §E2: the domain-event id embeds the trace event_seq of the batch just
      // inserted above (MAX(event_seq) includes this step's events).
      const firstEventSeq = (this.stmt('SELECT COALESCE(MAX(event_seq),0) n FROM trace_events WHERE run_id=?').get(runId) as {n:number}).n - next.events.length;
      const inputs: NewRuntimeEvent[] = [];
      next.events.forEach((item, index) => { if (item.visibility !== 'public' && item.visibility !== 'delegate_private') return; const domainEventId = `${runId}_evt_${String(firstEventSeq + index + 1).padStart(6, '0')}`; inputs.push({ runId, eventType: item.visibility === 'public' ? 'proceeding.public_event_committed' : 'proceeding.private_event_committed', authority: 'authoritative', visibility: item.visibility, channel: 'proceeding', committedStepId: stepId, ...(item.actorId ? { actorId: item.actorId } : {}), status: 'committed', summary: item.content, payload: { ...(item.visibility === 'public' ? item.payload : {}), domainEventId, type: item.type, content: item.content, actorId: item.actorId, committedStepId: stepId } }); });
      inputs.push({ runId, eventType: 'proceeding.phase_changed', authority: 'authoritative', visibility: 'system', channel: 'proceeding', committedStepId: stepId, payload: { phaseBefore: run.phase, phaseAfter: next.phase, committedStepId: stepId, stepSeq } });
      if (attemptRow) inputs.push({ runId, eventType: 'step_attempt.committed', authority: 'authoritative', visibility: 'system', channel: 'technical', stepAttemptId: next.attempt.id, committedStepId: stepId, status: 'committed', summary: `Step attempt ${attemptRow.intended_step_seq} committed.`, payload: { attemptId: next.attempt.id, intendedStepSeq: attemptRow.intended_step_seq, phaseBefore: attemptRow.phase_before, resolutionType: attemptRow.resolution_type, workerEpoch: attemptRow.worker_epoch, committedStepId: stepId, stepSeq, phaseAfter: next.phase, stateAfterHash: hash, firstStreamSeq: 0, lastStreamSeq: 0 } });
      inputs.push({ runId, eventType: 'proceeding.step_committed', authority: 'authoritative', visibility: 'system', channel: 'proceeding', committedStepId: stepId, status: 'committed', summary, payload: { committedStepId: stepId, stepSeq, type, phaseBefore: run.phase, phaseAfter: next.phase, stateAfterHash: hash, firstStreamSeq: 0, lastStreamSeq: 0 } });
      spine.appendMany([...inputs, ...roomRuntimeInputs]);
      // §E2: one contiguous authoritative range covers every event committed
      // by this step (artifact writes and commit events alike).
      const range = this.stmt('SELECT COALESCE(MIN(stream_seq),0) AS firstSeq, COALESCE(MAX(stream_seq),0) AS lastSeq FROM runtime_events WHERE run_id=? AND committed_step_id=?').get(runId, stepId) as { firstSeq: number; lastSeq: number };
      const firstSeq = range.firstSeq;
      const lastSeq = range.lastSeq;
        const evidence = this.stmt('SELECT lease_expires_at FROM run_control WHERE run_id=?').get(runId) as { lease_expires_at: string | null };
        this.stmt("UPDATE step_attempts SET status='committed',finished_at=?,last_stream_seq=?,commit_worker_owner=?,commit_worker_epoch=?,commit_lease_expires_at=?,committed_at=? WHERE id=?").run(timestamp, lastSeq, attemptRow.worker_owner, attemptRow.worker_epoch, evidence.lease_expires_at, timestamp, next.attempt.id);
        this.stmt("UPDATE activities SET committed_step_id=? WHERE step_attempt_id=? AND status IN ('completed','failed','skipped')").run(stepId, next.attempt.id);
        this.stmt('UPDATE run_control SET active_attempt_id=NULL WHERE run_id=? AND active_attempt_id=?').run(runId, next.attempt.id);
      this.stmt('UPDATE resolution_steps SET first_stream_seq=?,last_stream_seq=?,phase_before=?,phase_after=?,state_before_hash=?,state_after_hash=?,effects_json=? WHERE id=?').run(firstSeq, lastSeq, run.phase, next.phase, stateBeforeHash, hash, JSON.stringify(effects), stepId);
      if (next.status !== undefined && next.status !== run.status) {
        spine.append({ runId, eventType: 'run.status_changed', authority: 'observational', visibility: 'system', channel: 'control', status: next.status, summary: `Run status changed from ${run.status} to ${next.status}.`, payload: { from: run.status, to: next.status } });
      }
      return { stepId, stepSeq }; });
  }

  /**
   * §Phase-4: deliberation-room effects — applied atomically in the SAME
   * transaction as the committed step (never a nested transaction). The
   * serialized message append executes the CAS guard against
   * latest_room_seq inside this outer transaction.
   *
   * commitStep and the human-action path (applyRoomEffects) share this ONE
   * implementation so room rows are always written through the same effect
   * machinery with identical CAS guards. `stepId` is the owning resolution
   * step — null for human actions, which create no step. Effect runtime
   * events are pushed onto `roomRuntimeInputs`; the caller appends them to
   * the runtime spine inside the same transaction.
   */

  /** §audit PERF-07: writeDelegateSessionEffects — effect-family writer, extracted from the
   * commitStep transaction body; statements are precompiled via stmt(). */
  private writeDelegateSessionEffects(effects: CommitEffects, runId: string, stepId: string, stepSeq: number): void {
for(const memory of effects.memoryWrites??[]){const table=memory.kind==='research'?'research_revisions':'notebook_revisions';const row=this.stmt(`SELECT COALESCE(MAX(revision),-1) revision FROM ${table} WHERE run_id=? AND delegate_id=?`).get(runId,memory.delegateId) as {revision:number};const revision=row.revision+1;this.stmt(`INSERT INTO ${table}(run_id,delegate_id,revision,content,code_points,hash,parent_revision,committed_step_seq) VALUES(?,?,?,?,?,?,?,?)`).run(runId,memory.delegateId,revision,memory.content,memory.codePoints,createHash('sha256').update(memory.content).digest('hex'),revision-1,stepSeq);new SqliteRuntimeEventStore(this.db).append({runId,eventType:'artifact.write_committed',authority:'authoritative',visibility:'system',channel:'technical',committedStepId:stepId,status:'committed',summary:`${memory.kind} write committed for ${memory.delegateId}.`,payload:{kind:memory.kind,delegateId:memory.delegateId,revision,codePoints:memory.codePoints,committedStepId:stepId}});}
  }

  /** §audit PERF-07: writeBallotAndDrawEffects — effect-family writer, extracted from the
   * commitStep transaction body; statements are precompiled via stmt(). */
  private writeBallotAndDrawEffects(effects: CommitEffects, runId: string, stepId: string, stepSeq: number, timestamp: string): void {
for(const ballot of effects.ballots??[]){this.stmt('INSERT INTO ballots VALUES(?,?,?,?,?,?,?)').run(ballot.id,runId,ballot.motionId,ballot.requiredYes,ballot.yesCount,ballot.passed?1:0,stepSeq);for(const vote of ballot.votes)this.stmt('INSERT INTO votes VALUES(?,?,?,?,?)').run(vote.id,ballot.id,vote.delegateId,vote.choice,vote.valid?1:0);}
for(const draw of effects.randomDraws??[])this.stmt('INSERT INTO random_draws(id,run_id,step_seq,purpose,algorithm,seed,candidates_json,result_json) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(draw.id,runId,stepSeq,draw.purpose,draw.algorithm,draw.seed,JSON.stringify(draw.candidates),JSON.stringify(draw.result));
for(const delegateId of effects.speakingCountIncrements??[])this.stmt('UPDATE run_delegates SET speaking_count=speaking_count+1 WHERE id=?').run(delegateId);
for(const cursor of effects.cursorAdvances??[])this.stmt("UPDATE agent_sessions SET event_cursor=MAX(event_cursor,?) WHERE run_id=? AND delegate_id=? AND phase='conference' AND status='active'").run(cursor.publicSeq,runId,cursor.delegateId);
if(effects.archivePreparationSessions)this.stmt("UPDATE agent_sessions SET status='archived' WHERE run_id=? AND phase='preparation' AND status='active'").run(runId);
for(const delegateId of effects.startConferenceSessions??[])this.stmt('INSERT INTO agent_sessions(id,run_id,delegate_id,phase,generation,status,prompt_version,event_cursor,history_json) VALUES(?,?,?,?,?,?,?,0,?)').run(`ses_${delegateId}_conference_1`,runId,delegateId,'conference',1,'active','v1','[]');
for(const compaction of effects.compactSessions??[]){const active=this.stmt("SELECT id,event_cursor,generation FROM agent_sessions WHERE run_id=? AND delegate_id=? AND phase='conference' AND status='active' ORDER BY generation DESC LIMIT 1").get(runId,compaction.delegateId) as {id:string;event_cursor:number;generation:number}|undefined;if(!active)throw new Error('Conference session is unavailable for compaction.');this.stmt("UPDATE agent_sessions SET status='archived' WHERE id=?").run(active.id);const generation=active.generation+1;this.stmt('INSERT INTO agent_sessions(id,run_id,delegate_id,phase,generation,status,prompt_version,event_cursor,history_json) VALUES(?,?,?,?,?,?,?, ?,?)').run(`ses_${compaction.delegateId}_conference_${generation}`,runId,compaction.delegateId,'conference',generation,'active','v1',active.event_cursor,JSON.stringify([{role:'system',content:compaction.brief}]));/* §audit PERF-08: the compaction brief is canonical history — a committed provider_message row on the new generation session (materialized by activeSessionInfo). */this.db.prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(`pmsg_brief_${compaction.delegateId}_${generation}`,runId,`ses_${compaction.delegateId}_conference_${generation}`,null,0,'system',compaction.brief,null,null,null,null,null,'committed',timestamp);}
  }

  /** §audit PERF-07: writeCommitteeSessionEffects — effect-family writer, extracted from the
   * commitStep transaction body; statements are precompiled via stmt(). */
  private writeCommitteeSessionEffects(effects: CommitEffects, runId: string, stepId: string, timestamp: string): void {
// §Phase-1: committee session lifecycle effects — opened/updated/closed
// rows are written in the SAME transaction as the committed step.
for (const open of effects.sessionOpens ?? []) {
  const session = open.session;
  const originRefId = session.origin.type === 'passed_motion' ? session.origin.motionId : session.origin.type === 'chair_command' ? session.origin.chairCommandId : null;
  this.stmt('INSERT INTO committee_sessions(id,run_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,origin_ref_id,suspended_phase,return_phase,config_json,opened_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(session.id, runId, session.kind, session.status, session.stage, session.topic, session.totalSeconds, session.remainingSeconds, session.origin.type, originRefId, session.suspendedPhase, session.returnPhase, JSON.stringify(session), stepId, timestamp);
}
for (const update of effects.sessionUpdates ?? []) {
  const changed = this.stmt("UPDATE committee_sessions SET stage=?,remaining_seconds=?,config_json=?,status=COALESCE(?,status) WHERE id=? AND status IN ('opening','active','closing')").run(update.stage, update.remainingSeconds, update.stateJson, update.status ?? null, update.sessionId);
  if (changed.changes !== 1) throw new Error(`Session ${update.sessionId} is not open; cannot apply a stage update.`);
}
for (const close of effects.sessionCloses ?? []) {
  const changed = this.stmt("UPDATE committee_sessions SET status='closed',final_state_json=?,closed_step_id=?,completed_at=? WHERE id=? AND status IN ('opening','active','closing')").run(close.finalStateJson, stepId, timestamp, close.sessionId);
  if (changed.changes !== 1) throw new Error(`Session ${close.sessionId} is not open; cannot close it.`);
}
  }

  /** §audit PERF-07: writeChairCommandResults — effect-family writer, extracted from the
   * commitStep transaction body; statements are precompiled via stmt(). */
  private writeChairCommandResults(effects: CommitEffects, stepId: string, timestamp: string): void {
// §Phase-7: chair-command lifecycle completes in the SAME transaction
// as the step that executed it — acceptance, mutation, and lifecycle
// are never split across transactions.
for (const result of effects.chairCommandResults ?? []) {
  if (result.status === 'completed') {
    const changed = this.stmt("UPDATE chair_commands SET status='completed',accepted_step_id=?,completed_at=? WHERE id=? AND status='running'").run(stepId, timestamp, result.commandId);
    if (changed.changes !== 1) throw new Error(`Chair command ${result.commandId} is not running; cannot complete it.`);
  } else {
    const changed = this.stmt("UPDATE chair_commands SET status='rejected',rejection_code=?,rejection_summary=?,completed_at=? WHERE id=? AND status='running'").run(result.rejectionCode ?? 'chair_rejected', result.rejectionSummary ?? '', timestamp, result.commandId);
    if (changed.changes !== 1) throw new Error(`Chair command ${result.commandId} is not running; cannot reject it.`);
  }
}
  }

  /** §audit PERF-07: writeParticipationSettlements — effect-family writer, extracted from the
   * commitStep transaction body; statements are precompiled via stmt(). */
  private writeParticipationSettlements(effects: CommitEffects, stepId: string, timestamp: string): void {
// §remediation 8.1: durable participation windows settle atomically
// with the step that consumed them — a window never closes across a
// transaction boundary from the step that used it.
for (const settlement of effects.participationWindowSettlements ?? []) {
  const changed = this.stmt("UPDATE participation_windows SET status=?,closed_step_id=?,updated_at=? WHERE id=? AND status='open'").run(settlement.status, stepId, timestamp, settlement.id);
  if (changed.changes !== 1) throw new Error(`Participation window ${settlement.id} is not open; cannot settle it.`);
}
// §remediation 7.2: a validated human submission is consumed atomically
// with the step that used it — never replayed by a later attempt.
for (const consumption of effects.submissionConsumptions ?? []) {
  const changed = this.stmt("UPDATE delegate_action_submissions SET status='consumed',committed_step_id=? WHERE id=? AND status='validated'").run(stepId, consumption.id);
  if (changed.changes !== 1) throw new Error(`Submission ${consumption.id} is not validated; cannot consume it.`);
}
  }

  /** §audit PERF-07: writeDocumentEffects — effect-family writer, extracted from the
   * commitStep transaction body; statements are precompiled via stmt(). */
  private writeDocumentEffects(effects: CommitEffects, runId: string, stepId: string, timestamp: string, roomRuntimeInputs: NewRuntimeEvent[]): void {
// §Phase-3: collaborative document effects — applied atomically in the
// SAME transaction as the committed step; every row is repository-
// mediated and attempt-scoped (staged rows abandon on cancellation).
for (const create of effects.documentCreates ?? []) {
  this.stmt('INSERT INTO committee_documents(id,run_id,document_type,status,edit_mode,title,topic,owner_delegate_id,primary_room_id,created_by_delegate_id,created_step_id,current_revision,submitted_revision,submitted_content_hash,submitted_step_id,reviewed_step_id,approved_step_id,rejection_code,rejection_summary,visibility_scope,workflow_kind,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,?,?,?,?)')
    .run(create.id, create.runId, create.documentType, create.status, create.editMode, create.title, create.topic, create.ownerDelegateId, create.primaryRoomId, create.createdByDelegateId, stepId, create.visibilityScope, create.workflowKind, timestamp, timestamp);
  this.stmt('INSERT INTO committee_document_revisions(id,document_id,revision,parent_revision,content_json,content_hash,settlement_cycle,committed_step_id,created_at) VALUES(?,?,0,NULL,?,?,NULL,?,?)')
    .run(`${create.id}_r${String(0).padStart(8, '0')}`, create.id, JSON.stringify(create.content), sha256Canonical(create.content), stepId, timestamp);
}
for (const revision of effects.documentRevisionCreates ?? []) {
  const current = this.stmt('SELECT current_revision FROM committee_documents WHERE id=?').get(revision.documentId) as { current_revision: number } | undefined;
  if (!current) throw new Error(`Document ${revision.documentId} does not exist.`);
  if (revision.revision !== current.current_revision + 1) throw new Error(`Document ${revision.documentId} is at revision ${current.current_revision}; cannot commit revision ${revision.revision}.`);
  this.stmt('INSERT INTO committee_document_revisions(id,document_id,revision,parent_revision,content_json,content_hash,settlement_cycle,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(revision.id, revision.documentId, revision.revision, revision.parentRevision, JSON.stringify(revision.content), revision.contentHash, revision.settlementCycle, stepId, timestamp);
  this.stmt('UPDATE committee_documents SET current_revision=?,updated_at=? WHERE id=?').run(revision.revision, timestamp, revision.documentId);
}
for (const row of effects.documentOperationResults ?? []) {
  // Room-scoped document operations emit substream runtime events so
  // the room projection can be rebuilt from authoritative events.
  if (row.roomId !== null && row.roomId !== undefined) {
    roomRuntimeInputs.push({ runId, eventType: row.status === 'committed' ? 'document.operation_accepted' : 'document.operation_rejected', authority: 'authoritative', visibility: 'delegate_private', channel: 'proceeding', scope: 'substream', scopeId: row.roomId, committedStepId: stepId, actorId: row.authorDelegateId, status: 'committed', summary: row.status === 'committed' ? 'A room document operation was accepted.' : 'A room document operation was rejected.', payload: { documentId: row.documentId, roomId: row.roomId, operationType: row.operation.type, status: row.status, rejectionCode: row.rejectionCode, committedRevision: row.committedRevision } });
  }
  const staged = this.stmt('SELECT id FROM committee_document_operations WHERE id=?').get(row.id) as { id: string } | undefined;
  if (staged) {
    this.stmt("UPDATE committee_document_operations SET status=?,rejection_code=?,committed_revision=?,committed_step_id=?,record_state='committed' WHERE id=?").run(row.status, row.rejectionCode, row.committedRevision, stepId, row.id);
  } else {
    this.stmt('INSERT INTO committee_document_operations(id,run_id,document_id,room_id,batch_id,author_delegate_id,controller_type,base_document_revision,operation_type,target_id,expected_target_revision,operation_json,operation_hash,status,rejection_code,step_attempt_id,activity_id,invocation_id,committed_revision,committed_step_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(row.id, row.runId, row.documentId, row.roomId, row.batchId, row.authorDelegateId, row.controllerType, row.baseDocumentRevision, row.operation.type, operationTargetColumn(row.operation), expectedTargetRevisionColumn(row.operation), JSON.stringify(row.operation), row.operationHash, row.status, row.rejectionCode, row.stepAttemptId, row.activityId, row.invocationId, row.committedRevision, stepId, 'committed', timestamp);
  }
}
for (const conflict of effects.documentConflictChanges ?? []) {
  this.stmt('INSERT INTO committee_document_conflicts(id,run_id,document_id,target_id,base_document_revision,competing_operation_ids_json,cycle,max_cycles,status,resolution_json,opened_step_id,resolved_step_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,resolution_json=excluded.resolution_json,resolved_step_id=excluded.resolved_step_id')
    .run(conflict.id, conflict.runId, conflict.documentId, conflict.targetId, conflict.baseDocumentRevision, JSON.stringify(conflict.competingOperationIds), conflict.cycle, conflict.maxCycles, conflict.status, conflict.resolution === null ? null : JSON.stringify(conflict.resolution), stepId, conflict.status === 'open' || conflict.status === 'awaiting_sponsor_resolution' ? null : stepId);
}
for (const lock of effects.documentLockChanges ?? []) {
  if (lock.unlockedAtStepSeq !== null) {
    const changed = this.stmt('UPDATE committee_document_locks SET unlocked_at_step_seq=? WHERE document_id=? AND unlocked_at_step_seq IS NULL').run(lock.unlockedAtStepSeq, lock.documentId);
    if (changed.changes !== 1) throw new Error(`Document ${lock.documentId} has no open lock to release.`);
  } else {
    this.stmt('INSERT INTO committee_document_locks(id,document_id,edit_mode,reason,locked_at_step_seq,unlocked_at_step_seq,created_at) VALUES(?,?,?,?,?,NULL,?)').run(lock.id, lock.documentId, lock.editMode, lock.reason, lock.lockedAtStepSeq, timestamp);
  }
}
for (const role of effects.documentRoleChanges ?? []) {
  if (role.action === 'add') {
    this.stmt('INSERT OR IGNORE INTO committee_document_roles(document_id,delegate_id,role,created_at) VALUES(?,?,?,?)').run(role.documentId, role.delegateId, role.role, timestamp);
  } else {
    this.stmt('DELETE FROM committee_document_roles WHERE document_id=? AND delegate_id=? AND role=?').run(role.documentId, role.delegateId, role.role);
  }
}
for (const change of effects.documentStatusChanges ?? []) {
  const row = this.stmt('SELECT status FROM committee_documents WHERE id=?').get(change.documentId) as { status: CommitteeDocumentStatus } | undefined;
  if (!row) throw new Error(`Document ${change.documentId} does not exist.`);
  if (!canTransitionStatus(row.status, change.status)) throw new Error(`Document ${change.documentId} cannot transition from ${row.status} to ${change.status}.`);
  if (change.documentType !== undefined) {
    this.stmt('UPDATE committee_documents SET document_type=?,updated_at=? WHERE id=?').run(change.documentType, timestamp, change.documentId);
  }
  if (change.assignedSymbol !== undefined) {
    this.stmt('UPDATE committee_documents SET assigned_symbol=?,updated_at=? WHERE id=?').run(change.assignedSymbol, timestamp, change.documentId);
  }
  this.stmt('UPDATE committee_documents SET status=?,edit_mode=?,submitted_revision=COALESCE(?,submitted_revision),submitted_content_hash=COALESCE(?,submitted_content_hash),submitted_step_id=COALESCE(?,submitted_step_id),reviewed_step_id=COALESCE(?,reviewed_step_id),approved_step_id=COALESCE(?,approved_step_id),rejection_code=?,rejection_summary=?,updated_at=? WHERE id=?')
    .run(change.status, change.editMode, change.submittedRevision, change.submittedContentHash, change.status === 'submitted' ? stepId : null, change.status === 'rejected' ? stepId : null, change.status === 'approved' ? stepId : null, change.rejectionCode, change.rejectionSummary, timestamp, change.documentId);
}
  }

  private commitRoomEffects(runId: string, stepId: string | null, effects: CommitEffects, roomRuntimeInputs: NewRuntimeEvent[], timestamp = now()): void {
  const committedStepId = stepId ?? undefined;
    for (const create of effects.roomCreates ?? []) {
      // The working paper must exist BEFORE the room row: the room's
      // primary_document_id has a foreign key to committee_documents.
      if (create.workingPaper) {
        const paper = create.workingPaper;
        this.stmt('INSERT INTO committee_documents(id,run_id,document_type,status,edit_mode,title,topic,owner_delegate_id,primary_room_id,created_by_delegate_id,created_step_id,current_revision,submitted_revision,submitted_content_hash,submitted_step_id,reviewed_step_id,approved_step_id,rejection_code,rejection_summary,visibility_scope,workflow_kind,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,?,?,?,?)')
          .run(paper.id, runId, 'working_paper', 'draft', 'editable', paper.title, paper.topic, create.hostDelegateId, create.id, create.createdByDelegateId, stepId, 'committee', 'standard', timestamp, timestamp);
        this.stmt('INSERT INTO committee_document_revisions(id,document_id,revision,parent_revision,content_json,content_hash,settlement_cycle,committed_step_id,created_at) VALUES(?,?,0,NULL,?,?,NULL,?,?)')
          .run(`${paper.id}_r${String(0).padStart(8, '0')}`, paper.id, JSON.stringify(paper.content), sha256Canonical(paper.content), stepId, timestamp);
      }
      this.stmt("INSERT INTO deliberation_rooms(id,run_id,kind,title,purpose,access,persistence,status,created_by_delegate_id,host_delegate_id,parent_session_id,primary_document_id,max_members,latest_room_seq,turns_used,total_turn_limit,idle_cycles,created_step_seq,closed_step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,0,?,NULL,'committed',?)")
        .run(create.id, runId, create.kind, create.title, create.purpose, create.access, create.persistence, create.status, create.createdByDelegateId, create.hostDelegateId, create.parentSessionId, create.primaryDocumentId, create.maxMembers, create.totalTurnLimit, create.createdStepSeq, timestamp);
      const members = [create.hostDelegateId, ...create.members.filter((delegateId) => delegateId !== create.hostDelegateId)];
      const memberInsert = this.stmt("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,?,?,?,?,NULL,?)");
      for (const [index, delegateId] of members.entries()) {
        memberInsert.run(`rmem_${create.id}_${delegateId}`, create.id, delegateId, index === 0 ? 'host' : 'member', 'active', null, create.createdStepSeq, timestamp);
        this.stmt("INSERT INTO delegate_room_presence(run_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq) VALUES(?,?,?,0,?) ON CONFLICT(run_id,delegate_id) DO UPDATE SET active_room_id=excluded.active_room_id,entered_at_room_seq=excluded.entered_at_room_seq,updated_step_seq=excluded.updated_step_seq")
          .run(runId, delegateId, create.id, create.createdStepSeq);
      }
      this.stmt("INSERT INTO deliberation_room_cycle_budgets(id,run_id,room_id,cycle,turn_budget,turns_consumed,stale_retries_used,created_step_seq) VALUES(?,?,?,1,?,0,0,?) ON CONFLICT(room_id,cycle) DO NOTHING")
        .run(`rcyc_${create.id}_${String(1).padStart(6, '0')}`, runId, create.id, create.totalTurnLimit, create.createdStepSeq);
      if (create.workingPaper) {
        const paper = create.workingPaper;
        this.stmt('INSERT INTO document_workspace_links(id,run_id,document_id,room_id,is_primary,linked_at_step_seq,unlinked_at_step_seq,created_at) VALUES(?,?,?,?,1,?,NULL,?)')
          .run(`wlink_${runId}_${paper.id}_${create.id}`, runId, paper.id, create.id, create.createdStepSeq, timestamp);
        this.stmt("UPDATE committee_documents SET primary_room_id=? WHERE id=?").run(create.id, paper.id);
      }
      roomRuntimeInputs.push({ runId, eventType: 'substream.room_opened', authority: 'authoritative', visibility: create.access === 'invite_only' ? 'delegate_private' : 'system', channel: 'proceeding', scope: 'substream', scopeId: create.id, ...(committedStepId === undefined ? {} : { committedStepId }), status: 'committed', summary: `Room ${create.title} opened.`, payload: { roomId: create.id, kind: create.kind, access: create.access, persistence: create.persistence, parentSessionId: create.parentSessionId, members } });
    }
    for (const message of effects.roomMessages ?? []) {
      // Serialized append: the sequence guard runs inside the outer
      // commit transaction; a concurrent append cannot duplicate a
      // sequence number (unique index backstops it).
      const room = this.stmt("SELECT latest_room_seq FROM deliberation_rooms WHERE id=? AND run_id=? AND status IN ('forming','active')").get(message.roomId, runId) as { latest_room_seq: number } | undefined;
      if (!room) throw new Error(`Active room ${message.roomId} not found for message append.`);
      if (message.roomSeq !== room.latest_room_seq + 1) throw new Error(`Room sequence conflict: expected ${room.latest_room_seq + 1}, got ${message.roomSeq}.`);
      this.stmt("INSERT INTO deliberation_room_messages(id,run_id,room_id,room_seq,sender_delegate_id,based_on_room_seq,reply_to_message_id,addressed_delegate_ids_json,referenced_document_ids_json,referenced_clause_ids_json,response_requested,text,text_hash,controller_type,invocation_id,user_command_id,committed_step_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'committed',?)")
        .run(message.id, runId, message.roomId, message.roomSeq, message.senderDelegateId, message.basedOnRoomSeq, message.replyToMessageId, JSON.stringify(message.addressedDelegateIds), JSON.stringify(message.referencedDocumentIds), JSON.stringify(message.referencedClauseIds), message.responseRequested ? 1 : 0, message.text, message.textHash, message.controllerType, message.invocationId, message.userCommandId, stepId, timestamp);
      const updated = this.stmt('UPDATE deliberation_rooms SET latest_room_seq=? WHERE id=? AND latest_room_seq=?').run(message.roomSeq, message.roomId, room.latest_room_seq);
      if (updated.changes !== 1) throw new Error('Room sequence changed during append.');
      roomRuntimeInputs.push({ runId, eventType: 'substream.message_committed', authority: 'authoritative', visibility: 'delegate_private', channel: 'proceeding', scope: 'substream', scopeId: message.roomId, roomSeq: message.roomSeq, ...(committedStepId === undefined ? {} : { committedStepId }), actorId: message.senderDelegateId, status: 'committed', summary: 'A room message was committed.', payload: { roomId: message.roomId, roomSeq: message.roomSeq, senderDelegateId: message.senderDelegateId, textHash: message.textHash, responseRequested: message.responseRequested, addressedDelegateIds: message.addressedDelegateIds, referencedDocumentIds: message.referencedDocumentIds } });
    }
    for (const change of effects.roomMembershipChanges ?? []) {
      const memberId = `rmem_${change.roomId}_${change.delegateId}`;
      switch (change.action) {
        case 'activate': {
          // §Phase-4 human path: responding to a pending invitation.
          // `accept === false` declines (status 'declined'); true (or
          // absent) activates the membership and promotes an 'invited'
          // role to 'member'. The CAS guard (the row must exist) is
          // unchanged; the service verifies role/status before building
          // the effect.
          if (change.accept === false) {
            const changed = this.stmt("UPDATE deliberation_room_memberships SET status='declined' WHERE room_id=? AND delegate_id=? AND role='invited' AND status='pending'").run(change.roomId, change.delegateId);
            if (changed.changes !== 1) throw new Error(`Membership ${change.delegateId} in room ${change.roomId} is not a pending invitation.`);
          } else {
            const changed = this.stmt("UPDATE deliberation_room_memberships SET role=CASE WHEN role='invited' THEN 'member' ELSE role END,status='active',joined_step_seq=COALESCE(joined_step_seq,?),left_step_seq=NULL WHERE room_id=? AND delegate_id=?").run(change.stepSeq, change.roomId, change.delegateId);
            if (changed.changes !== 1) throw new Error(`Membership ${change.delegateId} in room ${change.roomId} does not exist to activate.`);
          }
          break;
        }
        case 'invite':
          this.stmt("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,'invited','pending',?,NULL,NULL,?) ON CONFLICT(room_id,delegate_id) DO UPDATE SET role='invited',status='pending',invited_by_delegate_id=excluded.invited_by_delegate_id")
            .run(memberId, change.roomId, change.delegateId, change.invitedByDelegateId ?? null, timestamp);
          break;
        case 'join_request':
          this.stmt("INSERT INTO deliberation_room_memberships(id,room_id,delegate_id,role,status,invited_by_delegate_id,joined_step_seq,left_step_seq,created_at) VALUES(?,?,?,'join_requested','pending',NULL,NULL,NULL,?) ON CONFLICT(room_id,delegate_id) DO UPDATE SET role='join_requested',status='pending'")
            .run(memberId, change.roomId, change.delegateId, timestamp);
          break;
        case 'respond_join_request': {
          const changed = this.stmt("UPDATE deliberation_room_memberships SET status=?,joined_step_seq=COALESCE(?,joined_step_seq) WHERE room_id=? AND delegate_id=? AND role='join_requested'").run(change.accept ? 'active' : 'declined', change.accept ? change.stepSeq : null, change.roomId, change.delegateId);
          if (changed.changes !== 1) throw new Error(`No pending join request for ${change.delegateId} in room ${change.roomId}.`);
          break;
        }
        case 'leave': {
          const changed = this.stmt("UPDATE deliberation_room_memberships SET status='left',left_step_seq=? WHERE room_id=? AND delegate_id=? AND status IN ('active','pending')").run(change.stepSeq, change.roomId, change.delegateId);
          if (changed.changes !== 1) throw new Error(`Membership ${change.delegateId} in room ${change.roomId} is not active; cannot leave.`);
          break;
        }
        case 'remove': {
          const changed = this.stmt("UPDATE deliberation_room_memberships SET status='removed',left_step_seq=? WHERE room_id=? AND delegate_id=?").run(change.stepSeq, change.roomId, change.delegateId);
          if (changed.changes !== 1) throw new Error(`Membership ${change.delegateId} in room ${change.roomId} does not exist; cannot remove.`);
          break;
        }
      }
      roomRuntimeInputs.push({ runId, eventType: 'substream.membership_changed', authority: 'authoritative', visibility: 'delegate_private', channel: 'proceeding', scope: 'substream', scopeId: change.roomId, ...(committedStepId === undefined ? {} : { committedStepId }), actorId: change.delegateId, status: 'committed', summary: 'Room membership changed.', payload: { roomId: change.roomId, delegateId: change.delegateId, action: change.action, accept: change.accept ?? null } });
    }
    for (const presence of effects.roomPresenceChanges ?? []) {
      this.stmt("INSERT INTO delegate_room_presence(run_id,delegate_id,active_room_id,entered_at_room_seq,updated_step_seq) VALUES(?,?,?,?,?) ON CONFLICT(run_id,delegate_id) DO UPDATE SET active_room_id=excluded.active_room_id,entered_at_room_seq=excluded.entered_at_room_seq,updated_step_seq=excluded.updated_step_seq")
        .run(presence.runId, presence.delegateId, presence.activeRoomId, presence.enteredAtRoomSeq, presence.stepSeq);
      roomRuntimeInputs.push({ runId, eventType: 'substream.presence_changed', authority: 'authoritative', visibility: 'delegate_private', channel: 'proceeding', scope: 'substream', scopeId: presence.activeRoomId ?? 'none', ...(committedStepId === undefined ? {} : { committedStepId }), actorId: presence.delegateId, status: 'committed', summary: 'Room presence changed.', payload: { delegateId: presence.delegateId, activeRoomId: presence.activeRoomId } });
    }
    for (const runtime of effects.roomRuntimeUpdates ?? []) {
      this.stmt("INSERT INTO room_participant_runtime(id,run_id,room_id,delegate_id,last_seen_room_seq,last_spoke_room_seq,next_eligible_at,cooldown_until,consecutive_turns,turns_used,wake_reasons_json,status,updated_step_seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(room_id,delegate_id) DO UPDATE SET last_seen_room_seq=excluded.last_seen_room_seq,last_spoke_room_seq=excluded.last_spoke_room_seq,next_eligible_at=excluded.next_eligible_at,cooldown_until=excluded.cooldown_until,consecutive_turns=excluded.consecutive_turns,turns_used=excluded.turns_used,wake_reasons_json=excluded.wake_reasons_json,status=excluded.status,updated_step_seq=excluded.updated_step_seq")
        .run(`rrt_${runId}_${runtime.delegateId}`, runId, runtime.roomId, runtime.delegateId, runtime.lastSeenRoomSeq, runtime.lastSpokeRoomSeq, runtime.nextEligibleAt, runtime.cooldownUntil, runtime.consecutiveTurns, runtime.turnsUsed, JSON.stringify(runtime.wakeReasons), runtime.status, runtime.stepSeq);
    }
    for (const decision of effects.roomSchedulerDecisions ?? []) {
      this.stmt("INSERT INTO room_scheduler_decisions(id,run_id,parent_session_id,cycle,step_seq,decision_ordinal,room_id,delegate_id,score,reason,wake_ref,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,'committed',?) ON CONFLICT(parent_session_id,cycle,decision_ordinal) DO NOTHING")
        .run(decision.id, decision.runId, decision.parentSessionId, decision.cycle, decision.stepSeq, decision.decisionOrdinal, decision.roomId, decision.delegateId, decision.score, decision.reason, decision.wakeRef, timestamp);
      roomRuntimeInputs.push({ runId, eventType: 'substream.scheduler_dispatch', authority: 'authoritative', visibility: 'system', channel: 'ambient', scope: 'substream', scopeId: decision.roomId, ...(committedStepId === undefined ? {} : { committedStepId }), status: 'committed', summary: 'The room scheduler dispatched a turn.', payload: { roomId: decision.roomId, delegateId: decision.delegateId, cycle: decision.cycle, decisionOrdinal: decision.decisionOrdinal, score: decision.score, reason: decision.reason, wakeRef: decision.wakeRef } });
    }
    for (const wake of effects.roomWakes ?? []) {
      this.stmt("INSERT INTO room_wakes(id,run_id,room_id,delegate_id,cycle,wake_ordinal,reason,due_at,disposition,step_seq,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'committed',?) ON CONFLICT(room_id,delegate_id,cycle,wake_ordinal) DO NOTHING")
        .run(wake.id, wake.runId, wake.roomId, wake.delegateId, wake.cycle, wake.wakeOrdinal, wake.reason, wake.dueAt, wake.disposition, wake.stepSeq, timestamp);
      roomRuntimeInputs.push({ runId, eventType: 'substream.wake_created', authority: 'authoritative', visibility: 'system', channel: 'ambient', scope: 'substream', scopeId: wake.roomId, ...(committedStepId === undefined ? {} : { committedStepId }), status: 'committed', summary: 'A room wake was scheduled.', payload: { roomId: wake.roomId, delegateId: wake.delegateId, cycle: wake.cycle, wakeOrdinal: wake.wakeOrdinal, reason: wake.reason, dueAt: wake.dueAt, disposition: wake.disposition } });
    }
    for (const budget of effects.roomCycleBudgets ?? []) {
      this.stmt("INSERT INTO deliberation_room_cycle_budgets(id,run_id,room_id,cycle,turn_budget,turns_consumed,stale_retries_used,created_step_seq) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(room_id,cycle) DO UPDATE SET turns_consumed=excluded.turns_consumed,stale_retries_used=excluded.stale_retries_used")
        .run(budget.id, budget.runId, budget.roomId, budget.cycle, budget.turnBudget, budget.turnsConsumed, budget.staleRetriesUsed, budget.createdStepSeq);
    }
    for (const change of effects.roomStatusChanges ?? []) {
      const changed = this.stmt("UPDATE deliberation_rooms SET status=?,closed_step_seq=COALESCE(?,closed_step_seq),idle_cycles=COALESCE(?,idle_cycles) WHERE id=? AND run_id=?").run(change.status, change.closedStepSeq, change.idleCycles ?? null, change.roomId, runId);
      if (changed.changes !== 1) throw new Error(`Room ${change.roomId} does not exist; cannot change status.`);
      roomRuntimeInputs.push({ runId, eventType: 'substream.room_status_changed', authority: 'authoritative', visibility: 'system', channel: 'proceeding', scope: 'substream', scopeId: change.roomId, ...(committedStepId === undefined ? {} : { committedStepId }), status: 'committed', summary: `Room status changed to ${change.status}.`, payload: { roomId: change.roomId, status: change.status, closedStepSeq: change.closedStepSeq } });
    }
    for (const link of effects.documentWorkspaceLinks ?? []) {
      if (link.unlinkedAtStepSeq === null) {
        this.stmt("INSERT INTO document_workspace_links(id,run_id,document_id,room_id,is_primary,linked_at_step_seq,unlinked_at_step_seq,created_at) VALUES(?,?,?,?,?,?,NULL,?) ON CONFLICT(document_id,room_id) DO NOTHING")
          .run(link.id, link.runId, link.documentId, link.roomId, link.isPrimary ? 1 : 0, link.linkedAtStepSeq, timestamp);
      } else {
        this.stmt("UPDATE document_workspace_links SET unlinked_at_step_seq=? WHERE document_id=? AND room_id=? AND unlinked_at_step_seq IS NULL").run(link.unlinkedAtStepSeq, link.documentId, link.roomId);
      }
      roomRuntimeInputs.push({ runId, eventType: 'substream.workspace_linked', authority: 'authoritative', visibility: 'system', channel: 'ambient', scope: 'substream', scopeId: link.roomId, ...(committedStepId === undefined ? {} : { committedStepId }), status: 'committed', summary: 'A document workspace link changed.', payload: { documentId: link.documentId, roomId: link.roomId, isPrimary: link.isPrimary, unlinkedAtStepSeq: link.unlinkedAtStepSeq } });
    }
    for (const create of effects.opportunityCreates ?? []) {
      this.stmt('INSERT INTO delegate_action_opportunities(id,run_id,window_id,delegate_id,action_kind,context_snapshot_id,context_hash,status,cycle,room_id,created_step_seq,updated_step_seq,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,?,?) ON CONFLICT(id) DO NOTHING')
        .run(create.id, create.runId, create.windowId, create.delegateId, create.actionKind, create.contextSnapshotId, create.contextHash, create.status, create.cycle, create.roomId, create.createdStepSeq, timestamp, timestamp);
    }
    for (const update of effects.opportunityUpdates ?? []) {
      const changed = this.stmt("UPDATE delegate_action_opportunities SET status=?,submission_json=COALESCE(?,submission_json),updated_step_seq=?,updated_at=? WHERE id=? AND run_id=?").run(update.status, update.submissionJson ?? null, update.stepSeq, timestamp, update.id, update.runId);
      if (changed.changes !== 1) throw new Error(`Opportunity ${update.id} does not exist; cannot update.`);
      roomRuntimeInputs.push({ runId, eventType: 'substream.opportunity_updated', authority: 'authoritative', visibility: 'system', channel: 'ambient', scope: 'substream', scopeId: update.runId, ...(committedStepId === undefined ? {} : { committedStepId }), status: 'committed', summary: 'A delegate action opportunity changed.', payload: { opportunityId: update.id, status: update.status } });
    }
    for (const question of effects.draftQuestions ?? []) {
      this.stmt('INSERT INTO draft_resolution_questions(id,run_id,session_id,document_id,requester_delegate_id,question_text,question_hash,clause_id,status,selected_step_id,answered_step_id,answer_delegate_id,answer_text,answer_hash,created_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL,?,?) ON CONFLICT(id) DO NOTHING')
        .run(question.id, question.runId, question.sessionId, question.documentId, question.requesterDelegateId, question.questionText, question.questionHash, question.clauseId, question.status, committedStepId, timestamp);
    }
    for (const update of effects.draftQuestionUpdates ?? []) {
      const changed = this.stmt("UPDATE draft_resolution_questions SET status=?,selected_step_id=COALESCE(?,selected_step_id),answered_step_id=COALESCE(?,answered_step_id),answer_delegate_id=COALESCE(?,answer_delegate_id),answer_text=COALESCE(?,answer_text),answer_hash=COALESCE(?,answer_hash) WHERE id=? AND run_id=?").run(update.status, update.selectedStepId ?? null, update.answeredStepId ?? null, update.answerDelegateId ?? null, update.answerText ?? null, update.answerHash ?? null, update.id, update.runId);
      if (changed.changes !== 1) throw new Error(`Draft question ${update.id} does not exist; cannot update.`);
    }
  }
  // §audit PERF-01: specialized event queries — the hot paths never
  // materialize the full TraceEvent[] (with JSON payload parsing) merely to
  // obtain a number, a tail slice, or ids.
  latestPublicSeq(runId: string): number {
    return (this.db.prepare('SELECT COALESCE(MAX(public_seq),0) n FROM trace_events WHERE run_id=? AND visibility=?').get(runId, 'public') as { n: number }).n;
  }
  /** §audit PERF-17: export transcript lines — public events without
   * payload parsing (type + content only). */
  publicEventLines(runId: string): Array<{ type: string; content: string }> {
    return this.db.prepare("SELECT type,content FROM trace_events WHERE run_id=? AND visibility='public' ORDER BY event_seq").all(runId) as Array<{ type: string; content: string }>;
  }
  /** §audit PERF-17: export summary counters via COUNT — never materializes
   * the full event history for four numbers. */
  eventSummary(runId: string): { noAction: number; speeches: number; listenerBatches: number; failures: number } {
    const count = (sql: string): number => (this.db.prepare(sql).get(runId) as { n: number }).n;
    return {
      noAction: count("SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND type LIKE '%.no_action'"),
      speeches: count("SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND type='speech.delivered'"),
      listenerBatches: count("SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND type='listener_batch.completed'"),
      failures: count("SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND (type LIKE '%failed' OR type LIKE '%rejected')"),
    };
  }
  countEvents(runId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM trace_events WHERE run_id=?').get(runId) as { n: number }).n;
  }
  /** Public events strictly after a public sequence, bounded. */
  publicEventsAfter(runId: string, publicSeq: number, limit: number): TraceEvent[] {
    const rows = this.db.prepare('SELECT * FROM trace_events WHERE run_id=? AND visibility=? AND public_seq>? ORDER BY public_seq LIMIT ?').all(runId, 'public', publicSeq, Math.max(1, Math.min(limit, 2000))) as Record<string, unknown>[];
    return rows.map(traceEventFromRow);
  }
  /** The latest public events (ascending), bounded. */
  latestPublicEvents(runId: string, limit: number): TraceEvent[] {
    const rows = this.db.prepare('SELECT * FROM trace_events WHERE run_id=? AND visibility=? ORDER BY public_seq DESC LIMIT ?').all(runId, 'public', Math.max(1, Math.min(limit, 2000))) as Record<string, unknown>[];
    return rows.reverse().map(traceEventFromRow);
  }
  /** Public event ids through a public sequence (reference completeness —
   * ids only, never JSON payload parsing). */
  publicEventIdsThrough(runId: string, sequence: number): string[] {
    const rows = this.db.prepare('SELECT id FROM trace_events WHERE run_id=? AND visibility=? AND public_seq<=? ORDER BY public_seq').all(runId, 'public', sequence) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }
  events(runId: string, visibility?: Visibility): TraceEvent[] { const rows = (visibility ? this.db.prepare('SELECT * FROM trace_events WHERE run_id=? AND visibility=? ORDER BY event_seq').all(runId, visibility) : this.db.prepare('SELECT * FROM trace_events WHERE run_id=? ORDER BY event_seq').all(runId)) as Record<string, unknown>[]; return rows.map(traceEventFromRow); }
  saveMemory(kind: 'research' | 'notebook', runId: string, delegateId: string, content: string, codePoints: number, stepSeq: number): number { const table = kind === 'research' ? 'research_revisions' : 'notebook_revisions'; const row = this.db.prepare(`SELECT COALESCE(MAX(revision),-1) revision FROM ${table} WHERE run_id=? AND delegate_id=?`).get(runId,delegateId) as {revision:number}; const revision = row.revision + 1; this.db.prepare(`INSERT INTO ${table}(run_id,delegate_id,revision,content,code_points,hash,parent_revision,committed_step_seq) VALUES(?,?,?,?,?,?,?,?)`).run(runId,delegateId,revision,content,codePoints,createHash('sha256').update(content).digest('hex'),revision-1,stepSeq); return revision; }
  readMemory(kind: 'research' | 'notebook', runId: string, delegateId: string): { revision:number; content:string; codePoints:number } { const table = kind === 'research' ? 'research_revisions' : 'notebook_revisions'; const row = this.db.prepare(`SELECT revision,content,code_points FROM ${table} WHERE run_id=? AND delegate_id=? ORDER BY revision DESC LIMIT 1`).get(runId,delegateId) as {revision:number;content:string;code_points:number}|undefined; if (!row) return { revision: 0, content: '', codePoints: 0 }; return { revision:row.revision,content:row.content,codePoints:row.code_points }; }
  /** §19.5: the memory revision committed at or before stepSeq (NULL
   * committed_step_seq is the bootstrap revision zero at step 0) — historical
   * inspection never leaks future private state. */
  readMemoryAtStep(kind: 'research' | 'notebook', runId: string, delegateId: string, stepSeq: number): { revision:number; content:string; codePoints:number } { const table = kind === 'research' ? 'research_revisions' : 'notebook_revisions'; const row = this.db.prepare(`SELECT revision,content,code_points FROM ${table} WHERE run_id=? AND delegate_id=? AND (committed_step_seq IS NULL OR committed_step_seq<=?) ORDER BY revision DESC LIMIT 1`).get(runId,delegateId,stepSeq) as {revision:number;content:string;code_points:number}|undefined; if (!row) return { revision: 0, content: '', codePoints: 0 }; return { revision:row.revision,content:row.content,codePoints:row.code_points }; }
  addSession(runId: string, delegateId: string, phase: 'preparation' | 'conference', generation: number): void { this.db.prepare('INSERT INTO agent_sessions(id,run_id,delegate_id,phase,generation,status,prompt_version,event_cursor,history_json) VALUES(?,?,?,?,?,?,?,0,?)').run(`ses_${delegateId}_${phase}_${generation}`,runId,delegateId,phase,generation,'active','v1','[]'); }
  // §audit PERF-08: session history materializes from the canonical
  // provider_messages rows (committed, session-scoped, ordered) — the
  // history_json blob is never parsed/appended/reserialized on the hot path.
  activeSessionInfo(runId:string,delegateId:string,phase:'preparation'|'conference'):{id:string;cursor:number;history:Array<{role:'system'|'user'|'assistant'|'tool';content:string;toolCalls?:Array<{id:string;name:string;arguments:Record<string,unknown>}>;toolCallId?:string}>}|undefined{const row=this.db.prepare("SELECT id,event_cursor FROM agent_sessions WHERE run_id=? AND delegate_id=? AND phase=? AND status='active' ORDER BY generation DESC LIMIT 1").get(runId,delegateId,phase) as {id:string;event_cursor:number}|undefined;if(!row)return undefined;const rows=this.db.prepare("SELECT role,normalized_content,normalized_payload_json FROM provider_messages WHERE session_id=? AND record_state='committed' ORDER BY created_at,message_order,id").all(row.id) as Array<{role:string;normalized_content:string;normalized_payload_json:string|null}>;const history:Array<{role:'system'|'user'|'assistant'|'tool';content:string;toolCalls?:Array<{id:string;name:string;arguments:Record<string,unknown>}>;toolCallId?:string}>=[];for(const message of rows){if(!['system','user','assistant','tool'].includes(message.role))continue;const item=message.normalized_payload_json?JSON.parse(message.normalized_payload_json) as Record<string,unknown>:{role:message.role,content:message.normalized_content};history.push({role:item.role as 'system'|'user'|'assistant'|'tool',content:String(item.content??''),...(item.toolCalls?{toolCalls:item.toolCalls as Array<{id:string;name:string;arguments:Record<string,unknown>}>}:{}),...(item.toolCallId?{toolCallId:String(item.toolCallId)}:{})});}return {id:row.id,cursor:row.event_cursor,history};}
  activeSession(runId:string,delegateId:string,phase:'preparation'|'conference'):{cursor:number;history:Array<{role:'system'|'user'|'assistant'|'tool';content:string;toolCalls?:Array<{id:string;name:string;arguments:Record<string,unknown>}>;toolCallId?:string}>}|undefined{const session=this.activeSessionInfo(runId,delegateId,phase);return session&&{cursor:session.cursor,history:session.history};}
  // §audit PERF-08: appendSessionHistory removed — provider_messages rows are canonical.
  advanceSessionCursor(runId:string,delegateId:string,publicSeq:number):void{this.db.prepare("UPDATE agent_sessions SET event_cursor=MAX(event_cursor,?) WHERE run_id=? AND delegate_id=? AND phase='conference' AND status='active'").run(publicSeq,runId,delegateId);}
  /** §Phase-1: one persisted committee session row with parsed JSON columns. */
  sessionState(sessionId: string): Record<string, unknown> | null {
    // §Phase-4: the active UnmoderatedCaucusSession JSON is persisted in
    // committee_sessions.config_json (migration 020) — there is no
    // state_json column.
    const row = this.db.prepare('SELECT config_json FROM committee_sessions WHERE id=?').get(sessionId) as { config_json: string } | undefined;
    return row ? (JSON.parse(row.config_json) as Record<string, unknown>) : null;
  }
  sessionRow(id: string): { id: string; runId: string; kind: string; status: string; stage: string; topic: string; totalSeconds: number; remainingSeconds: number; originType: string; originRefId: string | null; suspendedPhase: string; returnPhase: string; config: Record<string, unknown>; finalState: Record<string, unknown> | null; openedStepId: string | null; closedStepId: string | null; createdAt: string; completedAt: string | null } | undefined {
    const row = this.db.prepare('SELECT * FROM committee_sessions WHERE id=?').get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return { id: String(row.id), runId: String(row.run_id), kind: String(row.session_kind), status: String(row.status), stage: String(row.stage), topic: String(row.topic), totalSeconds: Number(row.total_seconds), remainingSeconds: Number(row.remaining_seconds), originType: String(row.origin_type), originRefId: row.origin_ref_id === null ? null : String(row.origin_ref_id), suspendedPhase: String(row.suspended_phase), returnPhase: String(row.return_phase), config: JSON.parse(String(row.config_json)) as Record<string, unknown>, finalState: row.final_state_json === null ? null : (JSON.parse(String(row.final_state_json)) as Record<string, unknown>), openedStepId: row.opened_step_id === null ? null : String(row.opened_step_id), closedStepId: row.closed_step_id === null ? null : String(row.closed_step_id), createdAt: String(row.created_at), completedAt: row.completed_at === null ? null : String(row.completed_at) };
  }
  /** §Phase-1: full session history for a run in open order (oldest first). */
  sessionHistory(runId: string): Array<{ id: string; kind: string; status: string; stage: string; topic: string; totalSeconds: number; remainingSeconds: number; originType: string; suspendedPhase: string; returnPhase: string; openedStepId: string | null; closedStepId: string | null; createdAt: string; completedAt: string | null }> {
    return (this.db.prepare('SELECT id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,suspended_phase,return_phase,opened_step_id,closed_step_id,created_at,completed_at FROM committee_sessions WHERE run_id=? ORDER BY id').all(runId) as Record<string, unknown>[]).map((row) => ({ id: String(row.id), kind: String(row.session_kind), status: String(row.status), stage: String(row.stage), topic: String(row.topic), totalSeconds: Number(row.total_seconds), remainingSeconds: Number(row.remaining_seconds), originType: String(row.origin_type), suspendedPhase: String(row.suspended_phase), returnPhase: String(row.return_phase), openedStepId: row.opened_step_id === null ? null : String(row.opened_step_id), closedStepId: row.closed_step_id === null ? null : String(row.closed_step_id), createdAt: String(row.created_at), completedAt: row.completed_at === null ? null : String(row.completed_at) }));
  }
  /** §Phase-2: generic motion repository (motions_v2). */
  insertMany(runId: string, stepSeq: number, motions: Array<{ id: string; proposerDelegateId: string; motionType: string; payload: Record<string, unknown>; payloadHash: string; validity: 'valid' | 'invalid' | 'withdrawn'; rulingCode: string | null; rulingSummary: string | null }>): void {
    const insert = this.db.prepare('INSERT INTO motions_v2(id,run_id,step_attempt_id,activity_id,proposer_delegate_id,motion_type,payload_json,payload_hash,validity,ruling_code,ruling_summary,created_step_seq,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const timestamp = now();
    for (const motion of motions) insert.run(motion.id, runId, null, null, motion.proposerDelegateId, motion.motionType, canonicalJson(motion.payload), motion.payloadHash, motion.validity, motion.rulingCode, motion.rulingSummary, stepSeq, timestamp);
  }
  get(runId: string, motionId: string): MotionView | undefined {
    const row = this.db.prepare('SELECT * FROM motions_v2 WHERE run_id=? AND id=?').get(runId, motionId) as Record<string, unknown> | undefined;
    return row ? rowToMotionView(row) : undefined;
  }
  listValidForWindow(runId: string, motionIds: string[]): MotionView[] {
    if (!motionIds.length) return [];
    const placeholders = motionIds.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT * FROM motions_v2 WHERE run_id=? AND id IN (${placeholders}) AND validity='valid' ORDER BY created_step_seq, id`).all(runId, ...motionIds) as Array<Record<string, unknown>>;
    return rows.map(rowToMotionView);
  }
  listMotions(runId: string): MotionView[] {
    const rows = this.db.prepare('SELECT * FROM motions_v2 WHERE run_id=? ORDER BY created_step_seq, id').all(runId) as Array<Record<string, unknown>>;
    return rows.map(rowToMotionView);
  }
  /** Earliest compaction candidate (committed record_state, active session, compact/hard_stop telemetry). */
  compactionCandidate(runId: string): string | undefined {
    const row = this.db.prepare("SELECT context_telemetry.delegate_id FROM context_telemetry JOIN agent_sessions ON agent_sessions.id=context_telemetry.session_id WHERE context_telemetry.run_id=? AND context_telemetry.record_state='committed' AND agent_sessions.status='active' AND context_telemetry.level IN ('compact','hard_stop') ORDER BY context_telemetry.created_at,context_telemetry.id LIMIT 1").get(runId) as { delegate_id: string } | undefined;
    return row?.delegate_id;
  }
  /** §16.2: advance the fencing token to the committing attempt's epoch. */
  /** Next attempt epoch for a step: MAX(worker_epoch)+1 over prior attempts. */
  nextAttemptEpoch(runId: string, intendedStepSeq: number): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(worker_epoch),0) AS n FROM step_attempts WHERE run_id=? AND intended_step_seq=?').get(runId, intendedStepSeq) as { n: number };
    return row.n + 1;
  }
  /**
   * §audit PERF-09: fast per-run health for interactive surfaces — cheap
   * counts and state invariants only, never PRAGMA scans, per-row walks,
   * hashes or filesystem checks. The deep integrity() stays the explicit
   * verifier for diagnostics/CLI/manual action.
   */
  fastHealth(runId: string): { ok: boolean; checks: Record<string, boolean> } {
    const runExists = this.db.prepare('SELECT 1 FROM runs WHERE id=?').get(runId) !== undefined;
    if (!runExists) return { ok: false, checks: { run_exists: false } };
    const stepCount = (this.db.prepare('SELECT COUNT(*) AS n FROM resolution_steps WHERE run_id=?').get(runId) as { n: number }).n;
    const eventCount = (this.db.prepare('SELECT COUNT(*) AS n FROM trace_events WHERE run_id=?').get(runId) as { n: number }).n;
    const attempts = (this.db.prepare('SELECT COUNT(*) AS n FROM step_attempts WHERE run_id=?').get(runId) as { n: number }).n;
    const openActivities = (this.db.prepare("SELECT COUNT(*) AS n FROM activities WHERE run_id=? AND status IN ('scheduled','running','waiting')").get(runId) as { n: number }).n;
    const checks = {
      run_exists: true,
      has_steps: stepCount > 0,
      has_events: eventCount > 0,
      attempts_recorded: attempts > 0,
      no_open_activities: openActivities === 0,
    };
    return { ok: Object.values(checks).every(Boolean), checks };
  }
  integrity(runId: string, exportRoot?:string): { ok: boolean; checks: Record<string, boolean> } { const fk = this.db.prepare('PRAGMA foreign_key_check').all().length === 0; const quick = (this.db.prepare('PRAGMA quick_check').get() as Record<string,string>).quick_check === 'ok'; const steps = this.db.prepare('SELECT step_seq FROM resolution_steps WHERE run_id=? ORDER BY step_seq').all(runId) as {step_seq:number}[]; const events=this.db.prepare('SELECT event_seq,public_seq,step_id FROM trace_events WHERE run_id=? ORDER BY event_seq').all(runId) as {event_seq:number;public_seq:number|null;step_id:string}[]; const continuousSteps = steps.every((row,index) => row.step_seq===index+1); const continuousEvents=events.every((row,index)=>row.event_seq===index+1); const publicEvents=events.filter((row)=>row.public_seq!==null); const continuousPublic=publicEvents.every((row,index)=>row.public_seq===index+1); const committed=this.db.prepare("SELECT COUNT(*) AS n FROM trace_events LEFT JOIN resolution_steps ON resolution_steps.id=trace_events.step_id WHERE trace_events.run_id=? AND (resolution_steps.status IS NULL OR resolution_steps.status!='committed')").get(runId) as {n:number}; const maxPublic=(publicEvents.at(-1)?.public_seq??0); const cursor=this.db.prepare("SELECT COUNT(*) AS n FROM agent_sessions WHERE run_id=? AND event_cursor>? ").get(runId,maxPublic) as {n:number}; const snapshots=this.db.prepare('SELECT state_json,hash FROM procedural_snapshots WHERE run_id=?').all(runId) as Array<{state_json:string;hash:string}>;const snapshotHashes=snapshots.every((snapshot)=>sha256Canonical(JSON.parse(snapshot.state_json))===snapshot.hash);const sources=this.db.prepare('SELECT source_documents.text,source_documents.hash FROM source_documents JOIN runs ON runs.scenario_snapshot_id=source_documents.scenario_snapshot_id WHERE runs.id=?').all(runId) as Array<{text:string;hash:string}>;const sourceHashes=sources.every((source)=>createHash('sha256').update(source.text).digest('hex')===source.hash);const memory=this.db.prepare("SELECT content,hash FROM research_revisions WHERE run_id=? UNION ALL SELECT content,hash FROM notebook_revisions WHERE run_id=?").all(runId,runId) as Array<{content:string;hash:string}>;const memoryRevisionHashes=memory.every((row)=>createHash('sha256').update(row.content).digest('hex')===row.hash);const exports=this.db.prepare('SELECT path,content_hash FROM exports WHERE run_id=?').all(runId) as Array<{path:string;content_hash:string}>;const exportHashes=exportRoot===undefined?exports.every((row)=>/^[a-f0-9]{64}$/.test(row.content_hash)):this.verifyExportHashes(runId,exports,exportRoot);const committedAttempts=this.db.prepare("SELECT id FROM step_attempts WHERE run_id=? AND status='committed'").all(runId) as Array<{id:string}>;
    // §7.5: a committed attempt contains no non-terminal activity.
    const committedAttemptsHaveOnlyTerminalActivities=committedAttempts.every((attempt)=>{const open=this.db.prepare("SELECT COUNT(*) AS n FROM activities WHERE step_attempt_id=? AND status IN ('scheduled','running','waiting')").get(attempt.id) as {n:number};return open.n===0;});
    const noCommittedAttemptHasScheduledActivities=committedAttempts.every((attempt)=>{const open=this.db.prepare("SELECT COUNT(*) AS n FROM activities WHERE step_attempt_id=? AND status='scheduled'").get(attempt.id) as {n:number};return open.n===0;});
    // §7.5: activity types match the resolution purpose (compaction is never prepare_motion).
    const activityTypeMatchesResolutionPurpose=committedAttempts.every((attempt)=>{const attemptRow=this.db.prepare('SELECT resolution_type FROM step_attempts WHERE id=?').get(attempt.id) as {resolution_type:string}|undefined;if(!attemptRow)return false;const types=this.db.prepare('SELECT DISTINCT activity_type AS type FROM activities WHERE step_attempt_id=?').all(attempt.id) as Array<{type:string}>;if(attemptRow.resolution_type==='compaction')return types.length>0&&types.every((row)=>row.type==='compact_delegate_session');return types.every((row)=>row.type!=='compact_delegate_session');});
    // §15.3: a complete bootstrap leaves none of these missing (detects legacy
    // incomplete runs and any future partial bootstrap).
    const hasScenarioSnapshot = this.db.prepare('SELECT COUNT(*) AS n FROM scenario_snapshots WHERE id=(SELECT scenario_snapshot_id FROM runs WHERE id=?)').get(runId) as { n: number };
    const hasControlRow = this.db.prepare('SELECT COUNT(*) AS n FROM run_control WHERE run_id=?').get(runId) as { n: number };
    const hasStreamSequence = this.db.prepare('SELECT COUNT(*) AS n FROM run_stream_sequences WHERE run_id=?').get(runId) as { n: number };
    const hasInitialSnapshot = this.db.prepare('SELECT COUNT(*) AS n FROM procedural_snapshots WHERE run_id=? AND step_seq=0').get(runId) as { n: number };
    const rosterSizeRow = this.db.prepare("SELECT json_extract(config_json,'$.rosterSize') AS n FROM runs WHERE id=?").get(runId) as { n: number } | undefined;
    const delegateCount = (this.db.prepare('SELECT COUNT(*) AS n FROM run_delegates WHERE run_id=?').get(runId) as { n: number }).n;
    const hasAllDelegates = delegateCount === (rosterSizeRow?.n ?? -1);
    const hasPreparationSessions = this.db.prepare("SELECT COUNT(*) AS n FROM agent_sessions WHERE run_id=? AND phase='preparation'").get(runId) as { n: number };
    const missingChunks = this.db.prepare('SELECT COUNT(*) AS n FROM source_chunks c JOIN source_documents d ON d.id=c.source_document_id JOIN runs r ON r.scenario_snapshot_id=d.scenario_snapshot_id LEFT JOIN source_chunks_fts f ON f.chunk_id=c.id WHERE r.id=? AND f.chunk_id IS NULL').get(runId) as { n: number };
    const runSourcesCompleteRow = this.db.prepare('SELECT COUNT(*) AS n FROM source_documents WHERE scenario_snapshot_id=(SELECT scenario_snapshot_id FROM runs WHERE id=?)').get(runId) as { n: number };
    const runSourcesComplete = runSourcesCompleteRow.n > 0 && missingChunks.n === 0;
    // §22: fencing/control consistency. activeAttemptMatchesControl: the
    // control row's active attempt must exist and belong to the run.
    const runStatusRow = this.db.prepare('SELECT status FROM runs WHERE id=?').get(runId) as { status: string } | undefined;
    const activeAttemptRow = this.db.prepare("SELECT COUNT(*) AS n FROM run_control rc LEFT JOIN step_attempts t ON t.id=rc.active_attempt_id WHERE rc.run_id=? AND rc.active_attempt_id IS NOT NULL AND (t.id IS NULL OR t.run_id!=rc.run_id OR t.status!='running' OR t.worker_owner!=rc.worker_owner OR t.worker_epoch!=rc.worker_epoch OR t.intended_step_seq!=(SELECT step_seq+1 FROM runs WHERE id=rc.run_id) OR t.phase_before!=(SELECT phase FROM runs WHERE id=rc.run_id))").get(runId) as { n: number };
    const activeAttemptMatchesControl = activeAttemptRow.n === 0;
    // liveWorkerLeaseIsConsistent: a live worker must hold an unexpired lease
    // (a worker_owner with no lease means the coordinator died mid-run and
    // recovery has not run).
    const controlRow = this.db.prepare('SELECT desired_state AS desiredState,worker_owner AS workerOwner,lease_expires_at AS leaseExpiresAt,heartbeat_at AS heartbeatAt,worker_epoch AS workerEpoch,active_attempt_id AS activeAttemptId FROM run_control WHERE run_id=?').get(runId) as { desiredState: string; workerOwner: string | null; leaseExpiresAt: string | null; heartbeatAt: string | null; workerEpoch: number; activeAttemptId: string | null } | undefined;
    const liveWorkerLeaseIsConsistent = controlRow?.workerOwner === null ? controlRow?.leaseExpiresAt === null && controlRow?.heartbeatAt === null : Boolean(controlRow?.leaseExpiresAt && controlRow.heartbeatAt && controlRow.workerEpoch > 0);
    // completedRunHasNoRunningControl / failedRunRequiresRecovery: terminal
    // run states must not claim a worker or a running control.
    let completedRunHasNoRunningControl = true;
    let failedRunRequiresRecovery = true;
    if (runStatusRow?.status === 'completed') {
      completedRunHasNoRunningControl = (controlRow?.desiredState ?? '') !== 'running' && controlRow?.activeAttemptId === null && (controlRow?.workerOwner === null || controlRow?.workerOwner === undefined);
    }
    if (runStatusRow?.status === 'failed') {
      failedRunRequiresRecovery = (controlRow?.desiredState ?? '') !== 'running';
    }
    // commitLeaseWasValid: committed attempts never claim a worker epoch
    // newer than the control row (epochs only advance under fencing).
    const invalidEvidence = this.db.prepare("SELECT COUNT(*) AS n FROM step_attempts WHERE run_id=? AND status='committed' AND (commit_worker_owner IS NULL OR commit_worker_epoch IS NULL OR commit_lease_expires_at IS NULL OR committed_at IS NULL OR commit_lease_expires_at<=committed_at OR commit_worker_owner!=worker_owner OR commit_worker_epoch!=worker_epoch)").get(runId) as { n: number };
    const commitLeaseWasValid = invalidEvidence.n === 0;
    const committedRows = this.db.prepare("SELECT id,intended_step_seq AS step,state_before_hash AS hash FROM step_attempts WHERE run_id=? AND status='committed'").all(runId) as Array<{ id: string; step: number; hash: string | null }>;
    let attemptStateBeforeHashMatches = true;
    for (const attempt of committedRows) {
      if (attempt.hash === null) { attemptStateBeforeHashMatches = false; break; }
      const before = this.db.prepare('SELECT state_json AS json FROM procedural_snapshots WHERE run_id=? AND step_seq=?').get(runId, attempt.step - 1) as { json: string } | undefined;
      if (!before || sha256Canonical(JSON.parse(before.json)) !== attempt.hash) { attemptStateBeforeHashMatches = false; break; }
    }
    // committedActivitiesHaveTerminalTraceNodes: committed activities leave
    // no open trace nodes (running/waiting) behind.
    const openNodesOnCommitted = this.db.prepare("SELECT COUNT(*) AS n FROM activity_trace_nodes n JOIN activities a ON a.id=n.activity_id WHERE n.run_id=? AND a.committed_step_id IS NOT NULL AND n.status NOT IN ('completed','failed','cancelled','abandoned')").get(runId) as { n: number };
    const committedActivitiesHaveTerminalTraceNodes = openNodesOnCommitted.n === 0;
    // globalIdsAreCollisionSafe: every attempt-scoped id embeds the run's
    // 96-bit sha256 marker (§6), so two runs with shared suffixes can never
    // collide. provider_messages has a documented legacy fallback id.
    const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
    // Top-level ids start with <prefix><hash24>_; composite ids (trace nodes,
    // tool calls, provider messages, telemetry) embed the hash through their
    // parent id. provider_messages keeps a documented legacy fallback id.
    const prefixedTables: Array<[string, string]> = [['step_attempts', 'sat_'], ['activities', 'act_'], ['invocations', 'inv_'], ['runtime_events', 'rte_'], ['stream_moments', 'smo_']];
    const embeddedTables = ['activity_trace_nodes', 'tool_calls', 'provider_messages', 'context_telemetry'];
    let globalIdsAreCollisionSafe = true;
    for (const [table, prefix] of prefixedTables) {
      const bad = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE run_id=? AND id NOT LIKE ?`).get(runId, `${prefix}${runHash}_%`) as { n: number };
      if (bad.n > 0) { globalIdsAreCollisionSafe = false; break; }
    }
    if (globalIdsAreCollisionSafe) {
      for (const table of embeddedTables) {
        const bad = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE run_id=? AND id NOT LIKE ? AND NOT (id LIKE 'pmsg_tool_legacy_%')`).get(runId, `%${runHash}%`) as { n: number };
        if (bad.n > 0) { globalIdsAreCollisionSafe = false; break; }
      }
    }
    // retryRowsArePreserved: retry links never dangle (abandoned parent
    // attempts are kept, never deleted).
    const orphanRetries = this.db.prepare('SELECT COUNT(*) AS n FROM step_attempts t LEFT JOIN step_attempts p ON p.id=t.retry_of_attempt_id WHERE t.run_id=? AND t.retry_of_attempt_id IS NOT NULL AND p.id IS NULL').get(runId) as { n: number };
    const retryRowsArePreserved = orphanRetries.n === 0;
    // streamCursorIsMonotonic: the run's next-stream cursor never falls
    // behind the newest event.
    // projectionVersionMatches / projectionRowsNeverRegress: all moments are
    // written at the current projector version and never move backwards.
    // §E6: cursor equality (next_stream_seq is the next sequence to allocate,
    // so it equals MAX(stream_seq) when no range reservation is outstanding).
    const seqRow = this.db.prepare('SELECT next_stream_seq AS n FROM run_stream_sequences WHERE run_id=?').get(runId) as { n: number } | undefined;
    const maxEvent = this.db.prepare('SELECT COALESCE(MAX(stream_seq),0) AS n FROM runtime_events WHERE run_id=?').get(runId) as { n: number };
    const streamCursorIsMonotonic = seqRow === undefined || seqRow.n === maxEvent.n;
    const projectionStates = this.db.prepare('SELECT projector_name,projection_version,projection_generation,active_generation,rebuild_in_progress,last_stream_seq FROM stream_projection_state WHERE run_id=?').all(runId) as Array<{ projector_name: string; projection_version: number; projection_generation: number; active_generation: number; rebuild_in_progress: number; last_stream_seq: number }>;
    // §9.3: moments must match the ACTIVE generation (the generation readers
    // filter on). A shadow rebuild legitimately holds mixed generations until
    // its flip, so the lease exempts the generation half of the check; the
    // version half must always hold.
    const projectionVersionMatches = projectionStates.every((state) => { const moments = this.db.prepare('SELECT DISTINCT projection_version AS v,projection_generation AS g FROM stream_moments WHERE run_id=? AND projector_name=?').all(runId, state.projector_name) as Array<{ v: number; g: number }>; return moments.every((row) => row.v === state.projection_version && (state.rebuild_in_progress === 1 || row.g === state.active_generation)); });
    const regressedMoments = this.db.prepare('SELECT COUNT(*) AS n FROM stream_moments WHERE run_id=? AND last_stream_seq<first_stream_seq').get(runId) as { n: number };
    const projectionRowsNeverRegress = regressedMoments.n === 0;
    // entityQueriesAreRunScoped: attempt-scoped rows never point at entities
    // of another run (a cross-run reference would leak on run-scoped queries).
    const crossRunInvocations = this.db.prepare('SELECT COUNT(*) AS n FROM invocations i LEFT JOIN activities a ON a.id=i.activity_id WHERE i.run_id=? AND i.activity_id IS NOT NULL AND a.run_id!=i.run_id').get(runId) as { n: number };
    const crossRunTools = this.db.prepare('SELECT COUNT(*) AS n FROM tool_calls t LEFT JOIN invocations i ON i.id=t.invocation_id WHERE t.run_id=? AND t.invocation_id IS NOT NULL AND i.run_id!=t.run_id').get(runId) as { n: number };
    const crossRunNodes = this.db.prepare('SELECT COUNT(*) AS n FROM activity_trace_nodes n LEFT JOIN activities a ON a.id=n.activity_id WHERE n.run_id=? AND a.run_id!=n.run_id').get(runId) as { n: number };
    const entityQueriesAreRunScoped = crossRunInvocations.n === 0 && crossRunTools.n === 0 && crossRunNodes.n === 0;
    // publicProjectionContainsNoPrivateData: the projection materializes
    // public/system narrative moments plus omniscient operator activity
    // (§remediation S2: live activity is operator-proceedings content and is
    // filtered at READ time for public viewers); delegate-private content
    // never materializes.
    const privateMoments = this.db.prepare("SELECT COUNT(*) AS n FROM stream_moments WHERE run_id=? AND visibility NOT IN ('public','system','omniscient')").get(runId) as { n: number };
    const publicProjectionContainsNoPrivateData = privateMoments.n === 0;
    // scenarioSnapshotHashValid: the scenario snapshot's canonical hash
    // matches its content (tamper/partial-write detection).
    const scenarioRow = this.db.prepare('SELECT content_json AS json,hash FROM scenario_snapshots WHERE id=(SELECT scenario_snapshot_id FROM runs WHERE id=?)').get(runId) as { json: string; hash: string } | undefined;
    const scenarioSnapshotHashValid = scenarioRow !== undefined && sha256Canonical(JSON.parse(scenarioRow.json)) === scenarioRow.hash;
    // randomDrawsReproduce: every recorded draw replays to its recorded
    // result under the documented algorithm (§18).
    const draws = this.db.prepare('SELECT seed,candidates_json AS candidates,result_json AS result FROM random_draws WHERE run_id=?').all(runId) as Array<{ seed: string; candidates: string; result: string }>;
    let randomDrawsReproduce = true;
    for (const draw of draws) {
      const candidates = JSON.parse(draw.candidates) as string[];
      const replayed = candidates[Math.floor(new Xoshiro128StarStar(draw.seed).next() * candidates.length)];
      if (replayed !== (JSON.parse(draw.result) as string)) { randomDrawsReproduce = false; break; }
    }
    // §Phase-7 integrity: controller neutrality and durable opportunities.
  const activeControllers=this.db.prepare("SELECT delegate_id,COUNT(*) AS n FROM delegate_control_assignments WHERE run_id=? AND status IN ('active','scheduled') GROUP BY delegate_id HAVING n>1").all(runId) as {delegate_id:string;n:number}[];
  const oneActiveControllerPerDelegate=activeControllers.length===0;
  // A worker never waits on a human: windows settle in the loop's finally,
  // so an OPEN window whose opening step is already committed has leaked.
  const windowLeaks=this.db.prepare("SELECT w.id FROM participation_windows w JOIN resolution_steps s ON s.id=w.opened_step_id JOIN runs r ON r.id=w.run_id WHERE w.run_id=? AND w.status='open' AND s.step_seq<r.step_seq").all(runId) as {id:string}[];
  const humanOpportunityHasNoActiveWorkerAttempt=windowLeaks.length===0;
  const publicEventRows=this.db.prepare("SELECT payload_json FROM trace_events WHERE run_id=? AND visibility='public'").all(runId) as {payload_json:string}[];
  const publicEventsContainNoPrincipalIdentity=publicEventRows.every((row)=>!row.payload_json.includes('principalId')&&!row.payload_json.includes('principal_id'));
  const checks={foreignKeys:fk,quickCheck:quick,continuousSteps,continuousEvents,continuousPublicEvents:continuousPublic,eventsHaveCommittedStep:committed.n===0,cursorsWithinTranscript:cursor.n===0,snapshotHashes,sourceHashes,memoryRevisionHashes,exportHashes,committedAttemptsHaveOnlyTerminalActivities,noCommittedAttemptHasScheduledActivities,activityTypeMatchesResolutionPurpose,runHasScenarioSnapshot:hasScenarioSnapshot.n>0,runHasControlRow:hasControlRow.n>0,runHasStreamSequence:hasStreamSequence.n>0,runHasInitialSnapshot:hasInitialSnapshot.n>0,runHasAllDelegates:hasAllDelegates,runHasPreparationSessions:hasPreparationSessions.n>0,runSourcesComplete,activeAttemptMatchesControl,liveWorkerLeaseIsConsistent,completedRunHasNoRunningControl,failedRunRequiresRecovery,commitLeaseWasValid,attemptStateBeforeHashMatches,committedActivitiesHaveTerminalTraceNodes,globalIdsAreCollisionSafe,retryRowsArePreserved,streamCursorIsMonotonic,projectionVersionMatches,projectionRowsNeverRegress,entityQueriesAreRunScoped,publicProjectionContainsNoPrivateData,scenarioSnapshotHashValid,randomDrawsReproduce,oneActiveControllerPerDelegate,humanOpportunityHasNoActiveWorkerAttempt,publicEventsContainNoPrincipalIdentity}; return { ok: Object.values(checks).every(Boolean), checks }; }
  private verifyExportHashes(runId:string,exports:Array<{path:string;content_hash:string}>,exportRoot:string):boolean{if(!exports.length)return true;const root=resolve(exportRoot);const directory=resolve(root,runId);if(relative(root,directory).startsWith('..')||!existsSync(directory))return false;const actualDirectory=realpathSync(directory);if(relative(realpathSync(root),actualDirectory).startsWith('..'))return false;return exports.every((item)=>{const target=resolve(directory,item.path);if(relative(directory,target).startsWith('..')||!existsSync(target))return false;const actual=realpathSync(target);if(relative(actualDirectory,actual).startsWith('..'))return false;return createHash('sha256').update(readFileSync(actual)).digest('hex')===item.content_hash;});}
  acquireLease(runId: string, owner: string, ttlSeconds = 30): boolean { const expires=new Date(Date.now()+ttlSeconds*1000).toISOString(); return this.transaction(()=>{const current=this.db.prepare('SELECT owner,expires_at FROM command_leases WHERE run_id=?').get(runId) as {owner:string;expires_at:string}|undefined;if(current&&current.owner!==owner&&Date.parse(current.expires_at)>Date.now())return false;this.db.prepare('INSERT INTO command_leases(run_id,owner,expires_at) VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at').run(runId,owner,expires);return true;}); }
  releaseLease(runId: string, owner: string): void { this.db.prepare('DELETE FROM command_leases WHERE run_id=? AND owner=?').run(runId,owner); }
  getCommand(commandId: string): unknown | undefined { const row=this.db.prepare("SELECT status,result_json FROM application_commands WHERE id=?").get(commandId) as {status:string;result_json:string|null}|undefined;return row?.status==='completed'&&row.result_json?JSON.parse(row.result_json):undefined; }
  /** §17: full idempotency record for replay/conflict decisions. */
  getCommandRecord(commandId: string): { runId: string; type: string; requestHash: string; status: 'accepted' | 'running' | 'completed' | 'failed'; resultJson: string | null; failureJson: string | null } | undefined {
    const row = this.db.prepare('SELECT run_id AS runId,type,request_hash AS requestHash,status,result_json AS resultJson,failure_json AS failureJson FROM application_commands WHERE id=?').get(commandId) as { runId: string; type: string; requestHash: string; status: string; resultJson: string | null; failureJson: string | null } | undefined;
    if (!row) return undefined;
    return { runId: row.runId, type: row.type, requestHash: row.requestHash, status: (row.status === 'running' ? 'running' : row.status === 'failed' ? 'failed' : row.status === 'completed' ? 'completed' : 'accepted'), resultJson: row.resultJson, failureJson: row.failureJson };
  }
  /** §17: record the structured failure of a command so repeats replay it. */
  failCommand(commandId: string, failure: unknown): void { this.db.prepare("UPDATE application_commands SET status='failed',failure_json=?,completed_at=? WHERE id=?").run(JSON.stringify(failure), now(), commandId); }
  /** §corrective F0: a fenced create-run reservation lease. The holder
   * token is random per acquisition; the generation increases on takeover.
   * Every mutation is a CAS keyed on (holder_token, lease_generation). */
  getCreateRequest(commandId: string): CreateRequestRecord | undefined {
    const row = this.db.prepare('SELECT request_hash,status,result_json,failure_json,lease_expires_at,holder_token,lease_generation FROM create_run_requests WHERE id=?').get(commandId) as { request_hash: string; status: 'reserved' | 'completed' | 'failed'; result_json: string | null; failure_json: string | null; lease_expires_at: string | null; holder_token: string | null; lease_generation: number } | undefined;
    if (!row) return undefined;
    return { requestHash: row.request_hash, status: row.status, result: row.result_json === null ? null : JSON.parse(row.result_json), failure: row.failure_json === null ? null : JSON.parse(row.failure_json), leaseExpiresAt: row.lease_expires_at, holderToken: row.holder_token, generation: row.lease_generation };
  }
  /** §corrective F0: initial reservation. Returns the caller's lease when the
   * INSERT wins (changes === 1); otherwise the existing durable record. */
  reserveCreateRequest(commandId: string, requestHash: string, holderToken: string, nowIso: string, ttlMs: number): { acquired: true; lease: CreateReservationLease } | { acquired: false; record: CreateRequestRecord } {
    const expires = new Date(Date.parse(nowIso) + ttlMs).toISOString();
    const changes = this.db.prepare('INSERT OR IGNORE INTO create_run_requests(id,request_hash,result_json,created_at,status,lease_expires_at,holder_token,lease_generation) VALUES(?,?,NULL,?,?,?,?,0)').run(commandId, requestHash, nowIso, 'reserved', expires, holderToken).changes;
    if (changes > 0) return { acquired: true, lease: { commandId, requestHash, holderToken, generation: 0, leaseExpiresAt: expires } };
    return { acquired: false, record: this.getCreateRequest(commandId)! };
  }
  /** §corrective F0: CAS takeover of an expired reservation. The observed
   * (holder_token, generation) must match the row AND the lease must already
   * be expired; the generation bumps on success. Returns null when the
   * takeover lost the race (someone else owns it now). */
  takeOverExpiredCreateRequest(commandId: string, requestHash: string, observedHolderToken: string | null, observedGeneration: number, newHolderToken: string, nowIso: string, ttlMs: number): CreateReservationLease | null {
    const expires = new Date(Date.parse(nowIso) + ttlMs).toISOString();
    const changes = this.db.prepare("UPDATE create_run_requests SET holder_token=?,lease_generation=lease_generation+1,lease_expires_at=? WHERE id=? AND request_hash=? AND status='reserved' AND holder_token IS ? AND lease_generation=? AND lease_expires_at IS NOT NULL AND lease_expires_at<=?").run(newHolderToken, expires, commandId, requestHash, observedHolderToken, observedGeneration, nowIso).changes;
    if (changes !== 1) return null;
    const record = this.getCreateRequest(commandId)!;
    return { commandId, requestHash, holderToken: record.holderToken!, generation: record.generation, leaseExpiresAt: record.leaseExpiresAt! };
  }
  /** §corrective F0: CAS completion. Only the current holder may terminalize
   * the reservation; a stale holder gets false and must not publish a result. */
  completeCreateRequest(lease: CreateReservationLease, result: unknown): boolean {
    return this.db.prepare("UPDATE create_run_requests SET status='completed',result_json=?,completed_at=?,lease_expires_at=NULL WHERE id=? AND status='reserved' AND holder_token IS ? AND lease_generation=?").run(JSON.stringify(result), now(), lease.commandId, lease.holderToken, lease.generation).changes > 0;
  }
  /** §corrective F0: CAS failure recording. Only the current holder may mark
   * the reservation failed; a stale holder gets false and its failure is
   * discarded (the new holder owns the outcome). */
  failCreateRequest(lease: CreateReservationLease, failure: unknown): boolean {
    return this.db.prepare("UPDATE create_run_requests SET status='failed',failure_json=?,completed_at=?,lease_expires_at=NULL WHERE id=? AND status='reserved' AND holder_token IS ? AND lease_generation=?").run(JSON.stringify(failure), now(), lease.commandId, lease.holderToken, lease.generation).changes > 0;
  }
  /** §corrective F0: fenced lease renewal. Returns the renewed lease (same
   * token/generation, later expiry) or null when the holder was fenced. */
  renewCreateRequestLease(lease: CreateReservationLease, nowIso: string, ttlMs: number): CreateReservationLease | null {
    const expires = new Date(Date.parse(nowIso) + ttlMs).toISOString();
    const changes = this.db.prepare("UPDATE create_run_requests SET lease_expires_at=? WHERE id=? AND status='reserved' AND holder_token IS ? AND lease_generation=?").run(expires, lease.commandId, lease.holderToken, lease.generation).changes;
    if (changes !== 1) return null;
    return { ...lease, leaseExpiresAt: expires };
  }
  saveCreateRequest(commandId:string,requestHash:string,result:unknown):void{this.db.prepare('INSERT INTO create_run_requests(id,request_hash,result_json,created_at) VALUES(?,?,?,?)').run(commandId,requestHash,JSON.stringify(result),now());}
  providerProbe(providerId:string,model:string,configHash:string):Record<string,unknown>|undefined{const row=this.db.prepare('SELECT capability_json FROM provider_capability_probes WHERE provider_id=? AND model=? AND config_hash=?').get(providerId,model,configHash) as {capability_json:string}|undefined;if(!row)return undefined;try{const capability=JSON.parse(row.capability_json);return capability&&typeof capability==='object'&&!Array.isArray(capability)?capability as Record<string,unknown>:undefined;}catch{return undefined;}}
  startCommand(commandId: string, runId: string, type: string, request: unknown): void { this.db.prepare('INSERT INTO application_commands(id,run_id,type,request_hash,status,result_json,created_at,completed_at) VALUES(?,?,?,?,?,?,?,NULL)').run(commandId,runId,type,sha256Canonical(request),'running',null,now()); }
  completeCommand(commandId: string, result: unknown): void { this.db.prepare("UPDATE application_commands SET status='completed',result_json=?,completed_at=? WHERE id=?").run(JSON.stringify(result),now(),commandId); }
  /** §18/Phase 8: staged recovery PRESERVES records — mark them abandoned, never delete. */
  abandonStaged(runId: string): void { this.transaction(()=>{const staged=this.db.prepare("SELECT id FROM invocations WHERE run_id=? AND status NOT IN ('committed','abandoned')").all(runId) as {id:string}[];for(const item of staged)this.db.prepare("UPDATE tool_calls SET record_state='abandoned' WHERE invocation_id=?").run(item.id);this.db.prepare("UPDATE invocations SET status='abandoned' WHERE run_id=? AND status NOT IN ('committed','abandoned')").run(runId);this.db.prepare("UPDATE provider_messages SET record_state='abandoned' WHERE run_id=? AND record_state='staged'").run(runId);this.db.prepare("UPDATE context_telemetry SET record_state='abandoned' WHERE run_id=? AND record_state='staged'").run(runId);this.db.prepare("UPDATE committee_document_operations SET status='abandoned',record_state='abandoned' WHERE run_id=? AND record_state='staged'").run(runId);this.db.prepare("UPDATE source_accesses SET record_state='abandoned' WHERE run_id=? AND record_state='staged'").run(runId);}); }
  /** §18: preserve the staged transport records of one abandoned attempt (mark, never delete). */
  abandonAttemptRecords(runId: string, attemptId: string): void { this.transaction(()=>{this.db.prepare("UPDATE provider_messages SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);this.db.prepare("UPDATE context_telemetry SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);this.db.prepare("UPDATE tool_calls SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);this.db.prepare("UPDATE committee_document_operations SET status='abandoned',record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);this.db.prepare("UPDATE source_accesses SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);}); }  /** Phase 9: orchestration-facing accessors so packages/application holds no direct SQL. */
  markRunRunning(runId: string): void { this.db.prepare("UPDATE runs SET status='running',updated_at=? WHERE id=?").run(now(), runId); }
  markRunPaused(runId: string): void { this.db.prepare("UPDATE runs SET status='paused',updated_at=? WHERE id=?").run(now(), runId); }
  abandonAttemptActivities(runId: string, attemptId: string): Array<{ id: string; activity_type: string; actor_id: string | null; trigger_type: string }> { const rows = this.openActivities(attemptId, ['scheduled', 'running', 'waiting']); this.db.prepare("UPDATE activities SET status='abandoned',completed_at=? WHERE run_id=? AND step_attempt_id=? AND status IN ('scheduled','running','waiting')").run(now(), runId, attemptId); return rows; }
  /** §2.4: open trace nodes of the attempt's activities are abandoned. */
  abandonAttemptTraceNodes(runId: string, attemptId: string): void { this.db.prepare("UPDATE activity_trace_nodes SET status='abandoned',completed_at=? WHERE run_id=? AND status NOT IN ('completed','failed','cancelled','abandoned') AND activity_id IN (SELECT id FROM activities WHERE run_id=? AND step_attempt_id=?)").run(now(), runId, runId, attemptId); }
  abandonAttemptInvocations(runId: string, attemptId: string): void { this.db.prepare("UPDATE invocations SET status='abandoned' WHERE run_id=? AND step_attempt_id=? AND status!='committed'").run(runId, attemptId); }
  pauseRun(runId: string): void { this.db.prepare("UPDATE runs SET status='paused',error=NULL,updated_at=? WHERE id=?").run(now(), runId); }
  failRun(runId: string, message: string): void { this.db.prepare("UPDATE runs SET status='failed',error=?,updated_at=? WHERE id=?").run(message, now(), runId); }
  /** §2.5: clear legacy error text and structured failure JSON. */
  clearRunFailure(runId: string): void { this.db.prepare("UPDATE runs SET error=NULL,failure_json=NULL,updated_at=? WHERE id=?").run(now(), runId); }
  lastStepType(runId: string): string | undefined { return (this.db.prepare('SELECT type FROM resolution_steps WHERE run_id=? ORDER BY step_seq DESC LIMIT 1').get(runId) as { type: string } | undefined)?.type; }
  stateAtStep(runId: string, stepSeq: number): Record<string, unknown> { const row = this.db.prepare('SELECT state_json FROM procedural_snapshots WHERE run_id=? AND step_seq=?').get(runId, stepSeq) as { state_json: string } | undefined; if (!row) throw new Error('State snapshot not found'); return JSON.parse(row.state_json) as Record<string, unknown>; }
  listSteps(runId: string): unknown[] { return this.db.prepare('SELECT id,step_seq AS stepSeq,type,status,summary,created_at AS createdAt,completed_at AS completedAt FROM resolution_steps WHERE run_id=? ORDER BY step_seq').all(runId); }
  stepRow(runId: string, stepId: string): Record<string, unknown> | undefined { return this.db.prepare('SELECT * FROM resolution_steps WHERE run_id=? AND id=?').get(runId, stepId) as Record<string, unknown> | undefined; }
  stepSeqById(runId: string, stepId: string): number | undefined { return (this.db.prepare('SELECT step_seq FROM resolution_steps WHERE id=? AND run_id=?').get(stepId, runId) as { step_seq: number } | undefined)?.step_seq; }
  /** §remediation S2: the committed step's contiguous stream-event range —
   * the step-boundary moment sorts at the step's first event, not the
   * step_committed event's own late seq. */
  stepStreamRange(runId: string, stepId: string): { first: number; last: number } | undefined {
    const row = this.db.prepare('SELECT first_stream_seq AS first,last_stream_seq AS last FROM resolution_steps WHERE id=? AND run_id=?').get(stepId, runId) as { first: number; last: number } | undefined;
    if (row === undefined || row.first === 0 && row.last === 0) return undefined;
    return row;
  }
  previousStateHash(runId: string, stepSeq: number): string | undefined { return (this.db.prepare('SELECT state_after_hash FROM resolution_steps WHERE run_id=? AND step_seq=?').get(runId, stepSeq) as { state_after_hash: string } | undefined)?.state_after_hash; }
  randomDraws(runId: string, stepSeq: number): unknown[] { return this.db.prepare('SELECT id,purpose,algorithm,seed,candidates_json AS candidatesJson,result_json AS resultJson FROM random_draws WHERE run_id=? AND step_seq=? ORDER BY id').all(runId, stepSeq); }
  upsertInvocation(id: string, runId: string, delegateId: string, reason: string, status: string, stepAttemptId: string | null, activityId: string | null, payloadJson: string, createdAt: string): void { this.db.prepare('INSERT INTO invocations(id,run_id,delegate_id,reason,status,step_attempt_id,activity_id,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(id,runId,delegateId,reason,status,stepAttemptId,activityId,payloadJson,createdAt); }
  setInvocationStatus(id: string, status: string): void { this.db.prepare('UPDATE invocations SET status=? WHERE id=?').run(status, id); }
  setInvocationPayload(id: string, payloadJson: string): void { this.db.prepare('UPDATE invocations SET payload_json=? WHERE id=?').run(payloadJson, id); }
  failInvocation(id: string): void { this.db.prepare("UPDATE invocations SET status='failed' WHERE id=?").run(id); }
  invocationById(runId: string, id: string): unknown { return this.db.prepare('SELECT id,reason,status,step_seq AS stepSeq,payload_json AS payloadJson,created_at AS createdAt FROM invocations WHERE id=? AND run_id=?').get(id, runId); }
  invocationByActivity(runId: string, activityId: string): unknown[] { return this.db.prepare('SELECT id,reason,status,step_seq AS stepSeq,payload_json AS payloadJson,created_at AS createdAt FROM invocations WHERE run_id=? AND activity_id=? ORDER BY created_at,id').all(runId, activityId); }
  listInvocations(runId: string): unknown[] { return this.db.prepare('SELECT * FROM invocations WHERE run_id=? ORDER BY created_at').all(runId); }
  saveProviderMessage(id: string, runId: string, sessionId: string | null, invocationId: string | null, messageOrder: number, role: string, content: string, payloadJson: string | null, rawRequest: string | null, rawResponse: string | null, stepAttemptId: string | null, activityId: string | null, recordState: 'staged' | 'committed' | 'abandoned', createdAt: string): void { this.db.prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(id,runId,sessionId,invocationId,messageOrder,role,content,payloadJson,rawRequest,rawResponse,stepAttemptId,activityId,recordState,createdAt); }
  listProviderMessages(runId: string): unknown[] { return this.db.prepare('SELECT * FROM provider_messages WHERE run_id=? ORDER BY created_at,message_order').all(runId); }
  traceMessages(runId: string): unknown[] { return this.db.prepare('SELECT id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,created_at FROM provider_messages WHERE run_id=? ORDER BY created_at,message_order,id').all(runId); }
  insertToolCall(id: string, runId: string, invocationId: string, providerCallId: string, name: string, argumentsJson: string, resultJson: string, status: string, idempotencyHash: string, stepAttemptId: string | null, activityId: string | null, recordState: 'staged' | 'committed' | 'abandoned', createdAt: string): void { this.db.prepare('INSERT INTO tool_calls(id,run_id,invocation_id,provider_call_id,name,arguments_json,result_json,status,idempotency_hash,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(invocation_id, provider_call_id) DO NOTHING').run(id,runId,invocationId,providerCallId,name,argumentsJson,resultJson,status,idempotencyHash,stepAttemptId,activityId,recordState,createdAt); }
  toolCallByProviderCallId(runId: string, providerCallId: string): unknown { return this.db.prepare('SELECT id,name,arguments_json AS argumentsJson,result_json AS resultJson,status,record_state AS recordState FROM tool_calls WHERE provider_call_id=? AND run_id=?').get(providerCallId, runId); }
  toolCallResult(runId: string, providerCallId: string): string | undefined { return (this.db.prepare('SELECT result_json FROM tool_calls WHERE run_id=? AND provider_call_id=? ORDER BY created_at DESC LIMIT 1').get(runId, providerCallId) as { result_json: string } | undefined)?.result_json; }
  updateToolCallResult(runId: string, providerCallId: string, resultJson: string, invocationId: string): void { this.db.prepare("UPDATE tool_calls SET result_json=?,status='completed' WHERE run_id=? AND provider_call_id=? AND invocation_id=?").run(resultJson, runId, providerCallId, invocationId); }
  toolCallInvocationId(runId: string, providerCallId: string): string | undefined { return (this.db.prepare('SELECT invocation_id FROM tool_calls WHERE run_id=? AND provider_call_id=? ORDER BY created_at DESC LIMIT 1').get(runId, providerCallId) as { invocation_id: string } | undefined)?.invocation_id; }
  listToolCalls(runId: string): unknown[] { return this.db.prepare('SELECT id,invocation_id AS invocationId,provider_call_id AS providerCallId,name,arguments_json AS argumentsJson,result_json AS resultJson,status,created_at AS createdAt FROM tool_calls WHERE run_id=? ORDER BY created_at,id').all(runId); }
  traceToolCalls(runId: string): unknown[] { return this.db.prepare('SELECT id,invocation_id,provider_call_id,name,arguments_json,result_json,status,created_at FROM tool_calls WHERE run_id=? ORDER BY created_at,id').all(runId); }
  executedProviderCallIds(runId: string, sessionId: string): string[] { return (this.db.prepare("SELECT DISTINCT tool_calls.provider_call_id FROM tool_calls JOIN provider_messages ON provider_messages.invocation_id=tool_calls.invocation_id WHERE tool_calls.run_id=? AND provider_messages.session_id=? AND provider_messages.record_state='committed'").all(runId, sessionId) as Array<{ provider_call_id: string }>).map((row) => row.provider_call_id); }
  saveContextTelemetry(id: string, runId: string, delegateId: string, sessionId: string | null, invocationId: string, estimatedTokens: number, level: string, estimated: number, countMethod: string, stepAttemptId: string | null, activityId: string | null, recordState: 'staged' | 'committed' | 'abandoned', createdAt: string): void { this.db.prepare('INSERT INTO context_telemetry(id,run_id,delegate_id,session_id,invocation_id,estimated_tokens,level,estimated,count_method,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id, invocation_id) DO NOTHING').run(id,runId,delegateId,sessionId,invocationId,estimatedTokens,level,estimated,countMethod,stepAttemptId,activityId,recordState,createdAt); }
  contextByActivity(runId: string, activityId: string): unknown[] { return this.db.prepare('SELECT invocation_id AS invocationId,estimated_tokens AS estimatedTokens,level FROM context_telemetry WHERE run_id=? AND activity_id=? ORDER BY created_at,id').all(runId, activityId); }
  contextByInvocation(runId: string, invocationId: string): unknown { return this.db.prepare('SELECT invocation_id AS invocationId,estimated_tokens AS estimatedTokens,level FROM context_telemetry WHERE invocation_id=? AND run_id=? ORDER BY created_at,id LIMIT 1').get(invocationId, runId); }
  listContext(runId: string): unknown[] { return this.db.prepare("SELECT id,delegate_id AS delegateId,invocation_id AS invocationId,estimated_tokens AS estimatedTokens,level,estimated,count_method AS countMethod,created_at AS createdAt FROM context_telemetry WHERE run_id=? AND record_state='committed' ORDER BY created_at,id").all(runId); }
  traceContext(runId: string): unknown[] { return this.db.prepare("SELECT invocation_id,estimated_tokens,level,count_method FROM context_telemetry WHERE run_id=? AND record_state='committed'").all(runId); }
  insertAttempt(id: string, runId: string, retryOfAttemptId: string | null, intendedStepSeq: number, phaseBefore: string, resolutionType: string, status: string, workerOwner: string, workerEpoch: number, firstStreamSeq: number, lastStreamSeq: number | null, startedAt: string, finishedAt: string | null, failureJson: string | null, stateBeforeHash: string | null = null, retryOrdinal: number = 1): void { this.db.prepare('INSERT INTO step_attempts(id,run_id,retry_of_attempt_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,first_stream_seq,last_stream_seq,started_at,finished_at,failure_json,state_before_hash,retry_ordinal) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,runId,retryOfAttemptId,intendedStepSeq,phaseBefore,resolutionType,status,workerOwner,workerEpoch,firstStreamSeq,lastStreamSeq,startedAt,finishedAt,failureJson,stateBeforeHash,retryOrdinal); }
  listExports(runId: string, audience?: 'public' | 'operator_audit' | 'delegate_private'): unknown[] { return (audience === undefined ? this.db.prepare('SELECT id,path,content_hash AS contentHash,audience,authorized_delegate_id AS authorizedDelegateId,snapshot_step_seq AS snapshotStepSeq,created_at AS createdAt FROM exports WHERE run_id=? ORDER BY path').all(runId) : this.db.prepare('SELECT id,path,content_hash AS contentHash,audience,authorized_delegate_id AS authorizedDelegateId,snapshot_step_seq AS snapshotStepSeq,created_at AS createdAt FROM exports WHERE run_id=? AND audience=? ORDER BY path').all(runId, audience)); }
  attemptRow(runId: string, attemptId: string): Record<string, unknown> | undefined { return this.db.prepare('SELECT * FROM step_attempts WHERE run_id=? AND id=?').get(runId, attemptId) as Record<string, unknown> | undefined; }
  attemptStatus(attemptId: string): { status: string; worker_owner: string; worker_epoch: number } | undefined { return this.db.prepare('SELECT status,worker_owner,worker_epoch FROM step_attempts WHERE id=?').get(attemptId) as { status: string; worker_owner: string; worker_epoch: number } | undefined; }
  attemptStepSeq(attemptId: string, runId: string): number | undefined { return (this.db.prepare('SELECT intended_step_seq FROM step_attempts WHERE id=? AND run_id=?').get(attemptId, runId) as { intended_step_seq: number } | undefined)?.intended_step_seq; }
  priorAttemptId(runId: string, intendedStepSeq: number, workerEpoch: number): string | undefined { return (this.db.prepare('SELECT id FROM step_attempts WHERE run_id=? AND intended_step_seq=? AND worker_epoch<=? ORDER BY worker_epoch DESC, retry_ordinal DESC, started_at DESC LIMIT 1').get(runId, intendedStepSeq, workerEpoch) as { id: string } | undefined)?.id; }
  /** §5.3: 1-based retry ordinal within (run, step, fencing epoch). */
  nextAttemptOrdinal(runId: string, intendedStepSeq: number, workerEpoch: number): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(retry_ordinal),0) AS n FROM step_attempts WHERE run_id=? AND intended_step_seq=? AND worker_epoch=?').get(runId, intendedStepSeq, workerEpoch) as { n: number };
    return row.n + 1;
  }
  abandonAttempt(attemptId: string, finishedAt: string): void { this.db.prepare("UPDATE step_attempts SET status='abandoned',finished_at=? WHERE id=?").run(finishedAt, attemptId); }
  cancelAttempt(attemptId: string, finishedAt: string): void { this.db.prepare("UPDATE step_attempts SET status='cancelled',finished_at=? WHERE id=?").run(finishedAt, attemptId); }
  failAttempt(attemptId: string, finishedAt: string, failureJson: string): void { this.db.prepare('UPDATE step_attempts SET status=?,finished_at=?,failure_json=? WHERE id=?').run('failed', finishedAt, failureJson, attemptId); }
  insertActivity(id: string, runId: string, stepAttemptId: string, committedStepId: string | null, parentActivityId: string | null, retryOfActivityId: string | null, opportunityId: string | null, actorId: string | null, activityType: string, triggerType: string, triggerRef: string | null, status: string, outcomeType: string | null, outcomeRef: string | null, summary: string | null, startedStreamSeq: number, endedStreamSeq: number | null, startedAt: string, completedAt: string | null): void { this.db.prepare('INSERT INTO activities(id,run_id,step_attempt_id,committed_step_id,parent_activity_id,retry_of_activity_id,opportunity_id,actor_id,activity_type,trigger_type,trigger_ref,status,outcome_type,outcome_ref,summary,started_stream_seq,ended_stream_seq,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,runId,stepAttemptId,committedStepId,parentActivityId,retryOfActivityId,opportunityId,actorId,activityType,triggerType,triggerRef,status,outcomeType,outcomeRef,summary,startedStreamSeq,endedStreamSeq,startedAt,completedAt); }
  activityRow(runId: string, activityId: string): Record<string, unknown> | undefined { return this.db.prepare('SELECT * FROM activities WHERE run_id=? AND id=?').get(runId, activityId) as Record<string, unknown> | undefined; }
  activityExists(runId: string, activityId: string): boolean { return Boolean(this.db.prepare('SELECT 1 FROM activities WHERE run_id=? AND id=?').get(runId, activityId)); }
  openTraceNodes(activityId: string): Array<{ id: string; status: string }> { return this.db.prepare("SELECT id,status FROM activity_trace_nodes WHERE activity_id=? AND status IN ('pending','running')").all(activityId) as Array<{ id: string; status: string }>; }
  activityStatus(activityId: string): string | undefined { return (this.db.prepare('SELECT status FROM activities WHERE id=?').get(activityId) as { status: string } | undefined)?.status; }
  openActivities(attemptId: string, statuses: string[]): Array<{ id: string; activity_type: string; actor_id: string | null; trigger_type: string }> { return this.db.prepare(`SELECT id,activity_type,actor_id,trigger_type FROM activities WHERE step_attempt_id=? AND status IN (${statuses.map(() => '?').join(',')})`).all(attemptId, ...statuses) as Array<{ id: string; activity_type: string; actor_id: string | null; trigger_type: string }>; }
  cancelActivity(id: string, completedAt: string): void { this.db.prepare("UPDATE activities SET status='cancelled',completed_at=? WHERE id=?").run(completedAt, id); }
  failActivity(id: string, completedAt: string, summary: string): void { this.db.prepare("UPDATE activities SET status='failed',completed_at=?,outcome_type='failure',summary=? WHERE id=?").run(completedAt, summary, id); }
  rootNodeId(activityId: string): string | null { return (this.db.prepare('SELECT id FROM activity_trace_nodes WHERE activity_id=? AND parent_node_id IS NULL LIMIT 1').get(activityId) as { id: string } | undefined)?.id ?? null; }
  countActivitiesForStep(runId: string, stepId: string): number { return (this.db.prepare('SELECT COUNT(*) n FROM activities WHERE run_id=? AND committed_step_id=?').get(runId, stepId) as { n: number }).n; }
  attemptIdForCommittedStep(runId: string, stepId: string): string | undefined { return (this.db.prepare('SELECT step_attempt_id FROM activities WHERE run_id=? AND committed_step_id=? LIMIT 1').get(runId, stepId) as { step_attempt_id: string } | undefined)?.step_attempt_id; }
  activitiesForStep(runId: string, stepId: string): unknown[] { return this.db.prepare('SELECT id,actor_id AS actorId,activity_type AS activityType,status,outcome_type AS outcomeType,outcome_ref AS outcomeRef,summary,started_stream_seq AS startedStreamSeq,ended_stream_seq AS endedStreamSeq FROM activities WHERE run_id=? AND committed_step_id=? ORDER BY started_stream_seq,id').all(runId, stepId); }
  insertTraceNode(id: string, runId: string, activityId: string, parentNodeId: string | null, ordinal: number, nodeType: string, status: string, label: string, summary: string | null, inputRefJson: string | null, outputRefJson: string | null, metadataJson: string | null, startedAt: string, completedAt: string | null): void { this.db.prepare('INSERT INTO activity_trace_nodes(id,run_id,activity_id,parent_node_id,ordinal,revision,node_type,status,label,summary,input_ref_json,output_ref_json,metadata_json,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(activity_id, parent_node_id, ordinal) DO NOTHING').run(id,runId,activityId,parentNodeId,ordinal,1,nodeType,status,label,summary,inputRefJson,outputRefJson,metadataJson,startedAt,completedAt); }
  traceNodeById(nodeId: string): { activity_id: string; parent_node_id: string | null; node_type: string; revision: number; label: string } | undefined { return this.db.prepare('SELECT activity_id,parent_node_id,node_type,revision,label FROM activity_trace_nodes WHERE id=?').get(nodeId) as { activity_id: string; parent_node_id: string | null; node_type: string; revision: number; label: string } | undefined; }
  completeTraceNode(nodeId: string, status: string, completedAt: string, outputRefJson: string | null): void { this.db.prepare('UPDATE activity_trace_nodes SET status=?,revision=revision+1,completed_at=?,output_ref_json=? WHERE id=?').run(status, completedAt, outputRefJson, nodeId); }
  setActiveAttempt(runId: string, attemptId: string, workerOwner: string): void { this.db.prepare('UPDATE run_control SET active_attempt_id=? WHERE run_id=? AND worker_owner=?').run(attemptId, runId, workerOwner); }
  clearActiveAttempt(runId: string, attemptId: string): void { this.db.prepare('UPDATE run_control SET active_attempt_id=NULL WHERE run_id=? AND active_attempt_id=?').run(runId, attemptId); }
  insertSourceAccess(id: string, runId: string, delegateId: string, sessionId: string | null, kind: string, query: string, resultIdsJson: string, stepAttemptId: string | null, activityId: string | null, recordState: 'staged' | 'committed' | 'abandoned', createdAt: string): void { this.db.prepare('INSERT INTO source_accesses(id,run_id,delegate_id,session_id,kind,query,result_ids_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,runId,delegateId,sessionId,kind,query,resultIdsJson,stepAttemptId,activityId,recordState,createdAt); }
  searchSources(runId: string, ftsQuery: string, maxResults: number): Array<{ source_id: string; title: string; chunk_index: number; text: string }> { return this.db.prepare('SELECT source_documents.id AS source_id,source_documents.title,source_chunks.chunk_index,source_chunks.text FROM source_chunks_fts JOIN source_chunks ON source_chunks.id=source_chunks_fts.chunk_id JOIN source_documents ON source_documents.id=source_chunks.source_document_id JOIN runs ON runs.scenario_snapshot_id=source_documents.scenario_snapshot_id WHERE runs.id=? AND source_chunks_fts MATCH ? ORDER BY source_documents.id,source_chunks.chunk_index LIMIT ?').all(runId, ftsQuery, maxResults) as Array<{ source_id: string; title: string; chunk_index: number; text: string }>; }
  readSourceChunk(runId: string, sourceId: string, chunkIndex: number): { text: string; title: string } | undefined { return this.db.prepare('SELECT source_chunks.text,source_documents.title FROM source_chunks JOIN source_documents ON source_documents.id=source_chunks.source_document_id JOIN runs ON runs.scenario_snapshot_id=source_documents.scenario_snapshot_id WHERE runs.id=? AND source_documents.id LIKE ? AND source_chunks.chunk_index=?').get(runId, `%_${sourceId}`, chunkIndex) as { text: string; title: string } | undefined; }
  traceInvocations(runId: string): unknown[] { return this.db.prepare("SELECT id,delegate_id,reason,status,CASE WHEN status='committed' THEN 'committed' WHEN status='abandoned' THEN 'abandoned' ELSE 'staged' END AS stage,step_seq,payload_json,created_at FROM invocations WHERE run_id=? ORDER BY created_at,id").all(runId); }
  traceSessions(runId: string): unknown[] { return this.db.prepare('SELECT id,phase FROM agent_sessions WHERE run_id=?').all(runId); }
  runtimeEventsRange(runId: string, afterStreamSeq: number, upToStreamSeq: number): unknown[] { return this.db.prepare('SELECT stream_seq AS streamSeq,event_type AS eventType,authority,visibility,channel,summary,payload_json AS payloadJson FROM runtime_events WHERE run_id=? AND stream_seq>? AND stream_seq<=? ORDER BY stream_seq').all(runId, afterStreamSeq, upToStreamSeq); }
  listProviderProbes(): unknown[] { return this.db.prepare('SELECT id,provider_id AS providerId,model,config_hash AS configHash,endpoint_origin AS endpointOrigin,capability_json AS capabilityJson,raw_json AS rawJson,created_at AS createdAt FROM provider_capability_probes ORDER BY created_at,id').all(); }
  saveProviderProbe(id: string, providerId: string, model: string, configHash: string, endpointOrigin: string, capabilityJson: string, createdAt: string): void { this.db.prepare('INSERT OR REPLACE INTO provider_capability_probes(id,provider_id,model,config_hash,endpoint_origin,capability_json,raw_json,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id,providerId,model,configHash,endpointOrigin,capabilityJson,capabilityJson,createdAt); }
  /** Audit-export helpers (Phase 9/§26): whitelisted table dumps plus envelope queries. */
  schemaVersion(): number { return (this.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number }).version; }
  scenarioSnapshot(runId: string): { id: string; scenario_id: string; hash: string; content: unknown } { const row = this.db.prepare('SELECT scenario_snapshots.id,scenario_snapshots.scenario_id,scenario_snapshots.hash,scenario_snapshots.content_json FROM runs JOIN scenario_snapshots ON scenario_snapshots.id=runs.scenario_snapshot_id WHERE runs.id=?').get(runId) as { id: string; scenario_id: string; hash: string; content_json: string } | undefined; if (!row) throw new Error('Run not found'); return { id: row.id, scenario_id: row.scenario_id, hash: row.hash, content: JSON.parse(row.content_json) }; }
  sourceDocuments(snapshotId: string): Array<{ id: string; title: string; text: string; hash: string }> { return this.db.prepare('SELECT id,title,text,hash FROM source_documents WHERE scenario_snapshot_id=? ORDER BY id').all(snapshotId) as Array<{ id: string; title: string; text: string; hash: string }>; }
  /** §17.4/§17.5: one distinct export row per operation — never INSERT OR REPLACE. */
  /** §audit PERF-17: records exports from precomputed streaming hashes —
   * content never re-materializes in memory for hashing. */
  recordExport(runId: string, exportId: string, fileHashes: Map<string, string>, createdAt: string, audience: 'public' | 'operator_audit' | 'delegate_private' = 'operator_audit'): void {
    const insert = this.db.prepare('INSERT INTO exports(id,run_id,path,content_hash,created_at,audience,snapshot_step_seq) VALUES(?,?,?,?,?,?,?)');
    const stepSeq = (this.db.prepare('SELECT step_seq FROM runs WHERE id=?').get(runId) as { step_seq: number } | undefined)?.step_seq ?? null;
    for (const [relative, contentHash] of fileHashes) {
      insert.run(`exp_${exportId}_${createHash('sha256').update(relative).digest('hex').slice(0, 12)}`, runId, `${exportId}/${relative}`, contentHash, createdAt, audience, stepSeq);
    }
  }
  votesForRun(runId: string): unknown[] { return this.db.prepare('SELECT votes.* FROM votes JOIN ballots ON ballots.id=votes.ballot_id WHERE ballots.run_id=? ORDER BY ballots.created_step_seq,ballots.id,votes.delegate_id,votes.id').all(runId); }
  /** §corrective S14 (§16.2): the audience-specific export plans that are
   * expressible in SQL — public document filtering via EXISTS (never a
   * materialized public-document-id set) and the computed authoritative
   * flag for the activity family (§16.3). Everything stays registry-owned:
   * no SQL identifiers ever cross the persistence boundary. */
  private exportTableRowsSql(runId: string, key: ExportTableKey, options?: { publicOnly?: boolean; authoritative?: boolean }): { sql: string; bind: unknown[] } {
    const descriptor = EXPORT_TABLES[key] as ExportTableDescriptor | undefined;
    if (!descriptor) throw new Error('Unknown export table key');
    const orderSql = descriptor.orderBy.map((column) => {
      if (!/^[a-z_]+$/.test(column)) throw new Error('Ordering columns not allowlisted');
      return `${descriptor.scope.type === 'parent_join' ? `${descriptor.scope.childAlias}.` : `${descriptor.table}.`}${column}`;
    }).join(', ');
    const where: string[] = [];
    if (options?.publicOnly && key === 'committeeDocuments') {
      where.push(`${descriptor.table}.visibility_scope = 'public'`);
    }
    // §16.3: parent-scoped public document children via EXISTS — the
    // public document set is never materialized. The qualifier depends on
    // the scope: direct tables are referenced by name, parent-joined
    // children by their alias (their table name is not in the query).
    if (options?.publicOnly && DOCUMENT_CHILD_TABLE_KEYS.has(key)) {
      where.push(`EXISTS (SELECT 1 FROM committee_documents pub WHERE pub.id = ${descriptor.scope.type === 'parent_join' ? descriptor.scope.childAlias : descriptor.table}.document_id AND pub.visibility_scope = 'public')`);
    }
    if (descriptor.scope.type === 'direct_run_id') {
      const select = options?.authoritative && descriptor.authoritativeJoin
        ? `${descriptor.table}.*, ${descriptor.authoritativeExpression} AS authoritative`
        : '*';
      const join = options?.authoritative && descriptor.authoritativeJoin ? ` ${descriptor.authoritativeJoin}` : '';
      if (descriptor.whereSql !== undefined) where.push(descriptor.whereSql);
      return {
        sql: `SELECT ${select} FROM ${descriptor.table}${join} WHERE ${descriptor.table}.${descriptor.scope.runIdColumn}=?${where.length > 0 ? ` AND ${where.join(' AND ')}` : ''} ORDER BY ${orderSql}`,
        bind: [runId],
      };
    }
    const { parentTable, parentAlias, childAlias, joinSql, parentRunIdColumn } = descriptor.scope;
    if (options?.publicOnly && key !== 'committeeDocuments' && !DOCUMENT_CHILD_TABLE_KEYS.has(key)) throw new Error('publicOnly is only defined for the public document family');
    if (options?.authoritative && descriptor.authoritativeJoin) throw new Error('authoritative is not defined for parent-scoped tables');
    // §remediation Part VII / Step 4A §10: child rows without run_id are
    // scoped through their owning parent — never a bare `WHERE run_id = ?`.
    const scopedWhere = `${parentAlias}.${parentRunIdColumn}=?${where.length > 0 ? ` AND ${where.join(' AND ')}` : ''}`;
    return {
      sql: `SELECT ${childAlias}.* FROM ${descriptor.table} ${childAlias} JOIN ${parentTable} ${parentAlias} ON ${joinSql} WHERE ${scopedWhere} ORDER BY ${orderSql}`,
      bind: [runId],
    };
  }
  /** Deterministic export rows: the caller selects a known EXPORT_TABLES
   * descriptor key — never ad hoc SQL identifiers. The descriptor owns the
   * table name, run-scoping strategy, and TOTAL ORDER (every ordering ends
   * in a unique id column or the complete declared composite key), so
   * repeated exports of the same database are byte-identical. */
  tableRows(runId: string, key: ExportTableKey): unknown[] {
    const { sql, bind } = this.exportTableRowsSql(runId, key);
    return this.db.prepare(sql).all(...bind);
  }
  /** §corrective S14 (§16.2): the streaming sibling of `tableRows` —
   * better-sqlite3 `.iterate()` yields one bounded row at a time, so
   * exports never materialize a table's rows in memory. The descriptor
   * still owns every table name, join, and ordering column. */
  iterateTableRows(runId: string, key: ExportTableKey, options?: { publicOnly?: boolean; authoritative?: boolean }): IterableIterator<Record<string, unknown>> {
    const { sql, bind } = this.exportTableRowsSql(runId, key, options);
    return this.db.prepare(sql).iterate(...bind) as IterableIterator<Record<string, unknown>>;
  }
  /** §corrective S14: votes stream in the same deterministic order the
   * materializing variant used (ballot step/id, then delegate/id). */
  iterateVotesForRun(runId: string): IterableIterator<Record<string, unknown>> {
    return this.db.prepare('SELECT votes.* FROM votes JOIN ballots ON ballots.id=votes.ballot_id WHERE ballots.run_id=? ORDER BY ballots.created_step_seq,ballots.id,votes.delegate_id,votes.id').iterate(runId) as IterableIterator<Record<string, unknown>>;
  }
  /** §corrective S14 (§16.6): transcript lines stream — the full public
   * event history is never materialized as one array or string. */
  iteratePublicEventLines(runId: string): IterableIterator<{ type: string; content: string }> {
    return this.db.prepare("SELECT type,content FROM trace_events WHERE run_id=? AND visibility='public' ORDER BY event_seq").iterate(runId) as IterableIterator<{ type: string; content: string }>;
  }
  /** §corrective S14: scenario source documents stream in id order. */
  iterateSourceDocuments(snapshotId: string): IterableIterator<{ id: string; title: string; text: string; hash: string }> {
    return this.db.prepare('SELECT id,title,text,hash FROM source_documents WHERE scenario_snapshot_id=? ORDER BY id').iterate(snapshotId) as IterableIterator<{ id: string; title: string; text: string; hash: string }>;
  }
  /** §corrective S14 (§16.7): one delegate's provider messages, streamed —
   * per-delegate session traces never build a full delegate→messages map. */
  iterateDelegateMessages(runId: string, delegateId: string): IterableIterator<Record<string, unknown>> {
    return this.db.prepare('SELECT provider_messages.* FROM provider_messages JOIN invocations ON invocations.id=provider_messages.invocation_id WHERE provider_messages.run_id=? AND invocations.delegate_id=? ORDER BY provider_messages.created_at,message_order,id').iterate(runId, delegateId) as IterableIterator<Record<string, unknown>>;
  }
  // -------------------------------------------------------------------------
  // §Phase-4: deliberation-room reads (all run-scoped, deterministic order)
  // -------------------------------------------------------------------------

  roomRow(runId: string, roomId: string): Record<string, unknown> | undefined {
    return this.db.prepare('SELECT * FROM deliberation_rooms WHERE run_id=? AND id=?').get(runId, roomId) as Record<string, unknown> | undefined;
  }
  /**
   * §audit PERF-03: session-scoped unmoderated-caucus snapshot. Room state is
   * the largest reconstruction hotspot in the engine; this loads only the
   * rooms the current planning step can act on (forming/active/idle_for_cycle)
   * plus their memberships, runtime, budgets and messages — never the whole
  /**
   * §corrective S11 (§13.5/§13.6): the planning snapshot for ONE active
   * unmoderated-caucus session cycle. Every array is bounded by the
   * session/cycle scope:
   *   - rooms: parent session + active statuses only;
   *   - budgets: ONE cycle;
   *   - latestMessages: ONE latest message per room (window function), never
   *     the full thread;
   *   - opportunities: current-cycle rows only (the roomless gate and the
   *     planner consume cycle-scoped participation);
   *   - schedulerDecisions: the current-cycle COUNT, not the rows;
   *   - wakes: grouped counts by (room, delegate) for the current cycle;
   *   - documents: the head rows plus the CURRENT revision rows in one
   *     batch — no N+1 reads.
   */
  loadUnmoderatedCycleSnapshot(runId: string, parentSessionId: string, cycle: number): {
    rooms: Array<Record<string, unknown>>;
    memberships: Array<Record<string, unknown>>;
    presence: Array<Record<string, unknown>>;
    runtime: Array<Record<string, unknown>>;
    budgets: Array<Record<string, unknown>>;
    latestMessages: Array<Record<string, unknown>>;
    opportunities: Array<Record<string, unknown>>;
    schedulerDecisionCount: number;
    wakes: Array<{ room_id: string; delegate_id: string; count: number }>;
    workspaceLinks: Array<Record<string, unknown>>;
    documents: Array<Record<string, unknown>>;
    documentRevisions: Array<Record<string, unknown>>;
    documentCount: number;
  } {
    const ACTIVE = "status IN ('forming','active','idle_for_cycle')";
    const rooms = this.db.prepare(`SELECT * FROM deliberation_rooms WHERE run_id=? AND parent_session_id=? AND ${ACTIVE} ORDER BY created_step_seq,id`).all(runId, parentSessionId) as Array<Record<string, unknown>>;
    const roomIds = rooms.map((row) => String(row.id));
    if (roomIds.length === 0) {
      // The roomless-turn gate reads COMMITTED opportunities even while no
      // room exists yet (the first rounds of a session are roomless): an
      // empty list here would re-dispatch delegates that already took a
      // roomless turn and starve the rest.
      const opportunities = this.db.prepare('SELECT * FROM delegate_action_opportunities WHERE run_id=? AND cycle=? ORDER BY window_id,delegate_id,id').all(runId, cycle) as Array<Record<string, unknown>>;
      return {
        rooms,
        memberships: [], presence: this.db.prepare('SELECT * FROM delegate_room_presence WHERE run_id=? ORDER BY delegate_id').all(runId) as Array<Record<string, unknown>>,
        runtime: [], budgets: [], latestMessages: [], opportunities, schedulerDecisionCount: 0, wakes: [],
        workspaceLinks: [], documents: [], documentRevisions: [], documentCount: (this.db.prepare('SELECT COUNT(*) AS n FROM committee_documents WHERE run_id=?').get(runId) as { n: number }).n,
      };
    }
    const placeholders = roomIds.map(() => '?').join(',');
    const roomScope = `room_id IN (${placeholders})`;
    const memberships = this.db.prepare(`SELECT * FROM deliberation_room_memberships WHERE ${roomScope} ORDER BY room_id,delegate_id,id`).all(...roomIds) as Array<Record<string, unknown>>;
    const runtime = this.db.prepare(`SELECT * FROM room_participant_runtime WHERE ${roomScope} ORDER BY room_id,delegate_id,id`).all(...roomIds) as Array<Record<string, unknown>>;
    const budgets = this.db.prepare(`SELECT * FROM deliberation_room_cycle_budgets WHERE ${roomScope} AND cycle=? ORDER BY room_id,id`).all(...roomIds, cycle) as Array<Record<string, unknown>>;
    // One latest message per room — a windowed rank, never the full thread.
    const latestMessages = this.db.prepare(`SELECT * FROM (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY room_id ORDER BY room_seq DESC, id DESC) AS rn
      FROM deliberation_room_messages WHERE run_id=? AND ${roomScope}
    ) WHERE rn = 1`).all(runId, ...roomIds) as Array<Record<string, unknown>>;
    const workspaceLinks = this.db.prepare(`SELECT * FROM document_workspace_links WHERE ${roomScope} ORDER BY document_id,room_id,id`).all(...roomIds) as Array<Record<string, unknown>>;
    const opportunities = this.db.prepare('SELECT * FROM delegate_action_opportunities WHERE run_id=? AND cycle=? ORDER BY window_id,delegate_id,id').all(runId, cycle) as Array<Record<string, unknown>>;
    
    const schedulerDecisionCount = (this.db.prepare('SELECT COUNT(*) AS n FROM room_scheduler_decisions WHERE run_id=? AND cycle=?').get(runId, cycle) as { n: number }).n;
    const wakes = this.db.prepare('SELECT room_id, delegate_id, COUNT(*) AS count FROM room_wakes WHERE run_id=? AND cycle=? GROUP BY room_id, delegate_id ORDER BY room_id, delegate_id').all(runId, cycle) as Array<{ room_id: string; delegate_id: string; count: number }>;
    const documentIds = [...new Set([
      ...workspaceLinks.map((row) => String(row.document_id)).filter(Boolean),
      ...rooms.map((row) => String(row.primary_document_id ?? '')).filter(Boolean),
    ])];
    const documents = documentIds.length === 0
      ? []
      : this.db.prepare(`SELECT d.*, s.step_seq AS created_step_seq FROM committee_documents d LEFT JOIN resolution_steps s ON s.id = d.created_step_id WHERE d.run_id=? AND d.id IN (${documentIds.map(() => '?').join(',')})`).all(runId, ...documentIds) as Array<Record<string, unknown>>;
    // Head revisions in ONE batch (join on the documents.current_revision
    // column) — the per-document N+1 reads are gone.
    const documentRevisions = documentIds.length === 0
      ? []
      : this.db.prepare(`SELECT r.* FROM committee_document_revisions r JOIN committee_documents d ON d.id = r.document_id AND d.run_id = ? AND r.document_id IN (${documentIds.map(() => '?').join(',')}) AND r.revision = d.current_revision`).all(runId, ...documentIds) as Array<Record<string, unknown>>;
    const documentCount = (this.db.prepare('SELECT COUNT(*) AS n FROM committee_documents WHERE run_id=?').get(runId) as { n: number }).n;
    return {
      rooms,
      memberships,
      presence: this.db.prepare('SELECT * FROM delegate_room_presence WHERE run_id=? ORDER BY delegate_id').all(runId) as Array<Record<string, unknown>>,
      workspaceLinks,
      runtime,
      budgets,
      latestMessages,
      opportunities,
      schedulerDecisionCount,
      wakes,
      documents,
      documentRevisions,
      documentCount,
    };
  }
  /** §corrective S11 (§13.8): ONE repository read for the fallback
   * ROOM_CONTEXT prompt — room, membership/presence/runtime, the LATEST
   * message, the primary document revision, and discoverable active rooms.
   * Never the full message thread or the run-wide room history. */
  loadRoomPromptContext(runId: string, roomId: string, delegateId: string): {
    room: Record<string, unknown> | undefined;
    membership: Record<string, unknown> | undefined;
    presence: Record<string, unknown> | undefined;
    runtime: Record<string, unknown> | undefined;
    latestMessage: Record<string, unknown> | undefined;
    primaryDocumentRevision: number | null;
    discoverableRooms: Array<{ id: string; title: string; access: string }>;
  } {
    const room = this.db.prepare('SELECT * FROM deliberation_rooms WHERE run_id=? AND id=?').get(runId, roomId) as Record<string, unknown> | undefined;
    const membership = this.db.prepare('SELECT * FROM deliberation_room_memberships WHERE room_id=? AND delegate_id=?').get(roomId, delegateId) as Record<string, unknown> | undefined;
    const presence = this.db.prepare('SELECT * FROM delegate_room_presence WHERE run_id=? AND delegate_id=?').get(runId, delegateId) as Record<string, unknown> | undefined;
    const runtime = this.db.prepare('SELECT * FROM room_participant_runtime WHERE room_id=? AND delegate_id=?').get(roomId, delegateId) as Record<string, unknown> | undefined;
    const latestMessage = this.db.prepare('SELECT * FROM deliberation_room_messages WHERE run_id=? AND room_id=? ORDER BY room_seq DESC, id DESC LIMIT 1').get(runId, roomId) as Record<string, unknown> | undefined;
    let primaryDocumentRevision: number | null = null;
    if (room && room.primary_document_id !== null && room.primary_document_id !== undefined) {
      const revision = this.db.prepare('SELECT revision FROM committee_document_revisions WHERE document_id=? ORDER BY revision DESC LIMIT 1').get(String(room.primary_document_id)) as { revision: number } | undefined;
      primaryDocumentRevision = revision ? revision.revision : null;
    }
    const discoverableRooms = this.db.prepare(`
      SELECT id, title, access FROM deliberation_rooms
      WHERE run_id=? AND status='active' AND access != 'invite_only' AND id != ?
        AND NOT EXISTS (
          SELECT 1 FROM deliberation_room_memberships m
          WHERE m.room_id = deliberation_rooms.id AND m.delegate_id = ?
        )
      ORDER BY created_step_seq, id LIMIT 50
    `).all(runId, roomId, delegateId) as Array<{ id: string; title: string; access: string }>;
    return { room, membership, presence, runtime, latestMessage, primaryDocumentRevision, discoverableRooms };
  }
  roomRows(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM deliberation_rooms WHERE run_id=? ORDER BY created_step_seq,id').all(runId) as Array<Record<string, unknown>>;
  }
  /** §Phase-6: draft-resolution questions for a run (or one session). */
  // §Phase-7: chair commands, controller assignments, participation
  // windows, and delegate action submissions.
  insertChairCommand(record: { id: string; runId: string; commandType: string; payload: unknown; requestHash: string; expectedStepSeq: number; expectedPhase: string; expectedControlRevision: number; expectedActiveSessionId: string | null; status: 'accepted' }): void {
    this.db.prepare('INSERT INTO chair_commands(id,run_id,command_type,payload_json,request_hash,expected_step_seq,expected_phase,expected_control_revision,expected_active_session_id,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.commandType, JSON.stringify(record.payload), record.requestHash, record.expectedStepSeq, record.expectedPhase, record.expectedControlRevision, record.expectedActiveSessionId, record.status, now());
  }
  /** Claim the earliest accepted command whose expectations match the
   * CURRENT committed state. Atomic: a concurrent claim cannot double-book. */
  /** Claim the earliest accepted command whose expectations still match
   * committed state. `expected_control_revision` is intentionally NOT part
   * of the claim predicate: it is a worker-coordination counter bumped by
   * lease acquire/release, so it always differs inside an advance. The
   * stepSeq/phase/activeSessionId triple is the real staleness guard. */
  claimChairCommand(runId: string, expectations: { stepSeq: number; phase: string; activeSessionId: string | null }): Record<string, unknown> | undefined {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT id FROM chair_commands WHERE run_id=? AND status=? AND expected_step_seq=? AND expected_phase=? AND (expected_active_session_id IS ?) ORDER BY created_at,id LIMIT 1')
        .get(runId, 'accepted', expectations.stepSeq, expectations.phase, expectations.activeSessionId) as { id: string } | undefined;
      if (!row) return undefined;
      this.db.prepare("UPDATE chair_commands SET status='running' WHERE id=? AND status='accepted'").run(row.id);
      return this.chairCommandRow(row.id);
    });
  }
  /** Reject accepted commands whose expectation window passed (the state
   * moved on without them). Transactional; only 'accepted' rows are
   * touched. */
  rejectStaleChairCommands(runId: string, currentStepSeq: number): number {
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT id FROM chair_commands WHERE run_id=? AND status='accepted' AND expected_step_seq < ?").all(runId, currentStepSeq) as { id: string }[];
      for (const row of rows) {
        this.db.prepare("UPDATE chair_commands SET status='rejected',rejection_code='stale_expectations',rejection_summary='The committee state advanced past the command expectations.',completed_at=? WHERE id=? AND status='accepted'").run(now(), row.id);
      }
      return rows.length;
    });
  }
  releaseRunningChairCommand(runId: string): void {
    this.db.prepare("UPDATE chair_commands SET status='accepted',accepted_step_id=NULL WHERE run_id=? AND status='running'").run(runId);
  }
  chairCommandRow(id: string): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT id,run_id AS runId,command_type AS commandType,payload_json AS payloadJson,request_hash AS requestHash,expected_step_seq AS expectedStepSeq,expected_phase AS expectedPhase,expected_control_revision AS expectedControlRevision,expected_active_session_id AS expectedActiveSessionId,status,accepted_step_id AS acceptedStepId,rejection_code AS rejectionCode,rejection_summary AS rejectionSummary,created_at AS createdAt,completed_at AS completedAt FROM chair_commands WHERE id=?").get(id) as Record<string, unknown> | undefined;
  }
  listChairCommands(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT id,command_type AS commandType,payload_json AS payloadJson,expected_step_seq AS expectedStepSeq,expected_phase AS expectedPhase,status,created_at AS createdAt,completed_at AS completedAt FROM chair_commands WHERE run_id=? ORDER BY created_at,id').all(runId) as Array<Record<string, unknown>>;
  }
  insertDelegateMessageDelivery(record: { id: string; runId: string; messageId: string; recipientDelegateId: string | null; recipientKind: string; deliveredStepId: string }): void {
    this.db.prepare('INSERT INTO delegate_message_deliveries(id,run_id,message_id,recipient_delegate_id,recipient_kind,delivered_step_id,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.messageId, record.recipientDelegateId, record.recipientKind, record.deliveredStepId, now());
  }
  delegateMessageDeliveryRows(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM delegate_message_deliveries WHERE run_id=? ORDER BY created_at,id').all(runId) as Array<Record<string, unknown>>;
  }
  insertDelegateMessage(record: { id: string; runId: string; contextKind: string; contextId: string | null; senderDelegateId: string; recipientKind: string; recipientJson: string; subject: string | null; text: string; textHash: string; authorControllerType: string; authorPrincipalId: string | null; authorInvocationId: string | null; authorCommandId: string | null; committedStepId: string }): void {
    this.db.prepare('INSERT INTO delegate_messages(id,run_id,context_kind,context_id,sender_delegate_id,recipient_kind,recipient_json,subject,text,text_hash,author_controller_type,author_principal_id,author_invocation_id,author_command_id,committed_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.contextKind, record.contextId, record.senderDelegateId, record.recipientKind, record.recipientJson, record.subject, record.text, record.textHash, record.authorControllerType, record.authorPrincipalId, record.authorInvocationId, record.authorCommandId, record.committedStepId, now());
  }
  delegateMessageRows(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    return delegateId === undefined
      ? this.db.prepare('SELECT * FROM delegate_messages WHERE run_id=? ORDER BY created_at,id').all(runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM delegate_messages WHERE run_id=? AND (sender_delegate_id=? OR recipient_json LIKE ?) ORDER BY created_at,id').all(runId, delegateId, `%"${delegateId}"%`) as Array<Record<string, unknown>>;
  }
  insertDelegateControlAssignment(record: { id: string; runId: string; delegateId: string; controllerType: string; principalId: string | null; agentProfileId: string | null; activeFromStepSeq: number; activeThroughStepSeq: number | null; status: 'scheduled' | 'active' | 'ended' }): void {
    this.db.prepare('INSERT INTO delegate_control_assignments(id,run_id,delegate_id,controller_type,principal_id,agent_profile_id,active_from_step_seq,active_through_step_seq,status) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.delegateId, record.controllerType, record.principalId, record.agentProfileId, record.activeFromStepSeq, record.activeThroughStepSeq, record.status);
  }
  controlAssignmentRows(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    return delegateId === undefined
      ? this.db.prepare('SELECT * FROM delegate_control_assignments WHERE run_id=? ORDER BY active_from_step_seq,id').all(runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM delegate_control_assignments WHERE run_id=? AND delegate_id=? ORDER BY active_from_step_seq,id').all(runId, delegateId) as Array<Record<string, unknown>>;
  }
  /** §corrective S7 (§9.5): only the CURRENT effective assignment per
   * delegate (status active/scheduled) — the unique index
   * uq_delegate_control_effective guarantees at most one row. History
   * (ended rows) is queried via `controlAssignmentRows` for audit only. */
  effectiveControlAssignmentRows(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    return delegateId === undefined
      ? this.db.prepare("SELECT * FROM delegate_control_assignments WHERE run_id=? AND status IN ('active','scheduled') ORDER BY active_from_step_seq,id").all(runId) as Array<Record<string, unknown>>
      : this.db.prepare("SELECT * FROM delegate_control_assignments WHERE run_id=? AND delegate_id=? AND status IN ('active','scheduled') ORDER BY active_from_step_seq,id").all(runId, delegateId) as Array<Record<string, unknown>>;
  }
  setControlAssignmentEnded(assignmentId: string, activeThroughStepSeq: number): void {
    this.db.prepare("UPDATE delegate_control_assignments SET status='ended',active_through_step_seq=? WHERE id=? AND status!='ended'").run(activeThroughStepSeq, assignmentId);
  }
  /** §remediation: the authoritative grant source for a principal — every
   * ACTIVE human/assisted assignment. A header can never create a grant;
   * grants are always derived from these committed rows. */
  principalGrantRows(principalId: string): Array<{ run_id: string; delegate_id: string; controller_type: string }> {
    return this.db.prepare("SELECT run_id,delegate_id,controller_type FROM delegate_control_assignments WHERE principal_id=? AND status='active' AND controller_type IN ('human','assisted') ORDER BY run_id,delegate_id").all(principalId) as Array<{ run_id: string; delegate_id: string; controller_type: string }>;
  }
  /** The latest COMMITTED step id — the anchor for notes and windows opened
   * during an attempt (their own step id materializes only at commit). */
  latestCommittedStepId(runId: string): string | null {
    return (this.db.prepare('SELECT id FROM resolution_steps WHERE run_id=? ORDER BY step_seq DESC LIMIT 1').get(runId) as { id: string } | undefined)?.id ?? null;
  }
  insertParticipationWindow(record: { id: string; runId: string; kind: string; phase: string; sessionId: string | null; settlementPolicy: string; status: 'open' | 'ready_to_settle' | 'settling' | 'settled' | 'cancelled' | 'expired'; openedStepId: string | null; revision?: number; requiredDelegateIds?: string; toolOpportunityId?: string | null; contextVersion?: number; contextJson?: string }): void {
    const timestamp = now();
    const revision = record.revision ?? 1;
    this.db.prepare('INSERT INTO participation_windows(id,run_id,kind,phase,session_id,settlement_policy,status,opened_step_id,revision,required_delegate_ids,tool_opportunity_id,context_version,context_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.kind, record.phase, record.sessionId, record.settlementPolicy, record.status, record.openedStepId, revision, record.requiredDelegateIds ?? '[]', record.toolOpportunityId ?? null, record.contextVersion ?? 1, record.contextJson ?? '{}', timestamp, timestamp);
  }
  participationWindowRows(runId: string, status?: string): Array<Record<string, unknown>> {
    return status === undefined
      ? this.db.prepare('SELECT * FROM participation_windows WHERE run_id=? ORDER BY created_at,id').all(runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM participation_windows WHERE run_id=? AND status=? ORDER BY created_at,id').all(runId, status) as Array<Record<string, unknown>>;
  }
  insertDelegateActionSubmission(record: { id: string; runId: string; opportunityId: string; delegateId: string; actionType: string; payloadJson: string; payloadHash: string; expectedStepSeq: number; expectedPhase: string; expectedSessionId: string | null; expectedOpportunityRevision: number; expectedContextVersion: number; principalId: string; commandId: string; status: 'received' | 'validated' | 'rejected' | 'consumed' }): void {
    this.db.prepare('INSERT INTO delegate_action_submissions(id,run_id,opportunity_id,delegate_id,action_type,payload_json,payload_hash,expected_step_seq,expected_phase,expected_session_id,expected_opportunity_revision,expected_context_version,principal_id,command_id,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.opportunityId, record.delegateId, record.actionType, record.payloadJson, record.payloadHash, record.expectedStepSeq, record.expectedPhase, record.expectedSessionId, record.expectedOpportunityRevision, record.expectedContextVersion, record.principalId, record.commandId, record.status, now());
  }
  settleParticipationWindow(windowId: string, status: string, closedStepId: string | null): void {
    this.db.prepare("UPDATE participation_windows SET status=?,closed_step_id=?,updated_at=? WHERE id=?").run(status, closedStepId, now(), windowId);
  }
  updateSubmissionStatus(submissionId: string, status: 'validated' | 'rejected' | 'consumed', committedStepId: string | null): void {
    this.db.prepare('UPDATE delegate_action_submissions SET status=?,committed_step_id=? WHERE id=?').run(status, committedStepId, submissionId);
  }
  /**
   * §audit PERF-02: responder sets grouped by opportunity in ONE query —
   * the participation-window projection's real lookup shape. Indexed by
   * (run_id, opportunity_id, status, delegate_id).
   */
  submissionResponderSets(runId: string): Map<string, string[]> {
    const rows = this.db.prepare("SELECT opportunity_id, delegate_id FROM delegate_action_submissions WHERE run_id=? AND status IN ('validated','consumed','received') ORDER BY created_at,id").all(runId) as Array<{ opportunity_id: string; delegate_id: string }>;
    const byWindow = new Map<string, string[]>();
    for (const row of rows) {
      const list = byWindow.get(row.opportunity_id) ?? [];
      if (!list.includes(row.delegate_id)) list.push(row.delegate_id);
      byWindow.set(row.opportunity_id, list);
    }
    return byWindow;
  }
  /** §audit ARCH-01: application-layer reads move behind the gateway. */
  activeRunIds(): string[] {
    return (this.db.prepare("SELECT id FROM runs WHERE status IN ('running','paused')").all() as Array<{ id: string }>).map((row) => row.id);
  }
  opportunityRow(runId: string, opportunityId: string): Record<string, unknown> | undefined {
    return this.db.prepare('SELECT * FROM delegate_action_opportunities WHERE id=? AND run_id=?').get(opportunityId, runId) as Record<string, unknown> | undefined;
  }
  documentHead(runId: string, documentId: string): Record<string, unknown> | undefined {
    return this.db.prepare('SELECT id,title,topic,current_revision,primary_room_id FROM committee_documents WHERE id=? AND run_id=?').get(documentId, runId) as Record<string, unknown> | undefined;
  }
  countActiveRoomMembers(runId: string, roomId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM deliberation_room_memberships m JOIN deliberation_rooms r ON r.id=m.room_id WHERE r.run_id=? AND m.room_id=? AND m.status=?').get(runId, roomId, 'active') as { n: number }).n;
  }
  activeMembersByRoom(runId: string): Array<{ roomId: string; n: number }> {
    return this.db.prepare('SELECT m.room_id AS roomId, COUNT(*) AS n FROM deliberation_room_memberships m JOIN deliberation_rooms r ON r.id=m.room_id WHERE r.run_id=? AND m.status=? GROUP BY m.room_id').all(runId, 'active') as Array<{ roomId: string; n: number }>;
  }
  activityStatuses(activityIds: string[]): Array<{ id: string; status: string }> {
    if (activityIds.length === 0) return [];
    const placeholders = activityIds.map(() => '?').join(',');
    return this.db.prepare(`SELECT id,status FROM activities WHERE id IN (${placeholders})`).all(...activityIds) as Array<{ id: string; status: string }>;
  }
  openedStepSeq(stepId: string): number | undefined {
    return (this.db.prepare('SELECT step_seq FROM resolution_steps WHERE id=?').get(stepId) as { step_seq: number } | undefined)?.step_seq;
  }
  latestAbandonedAttempt(runId: string, intendedStepSeq: number): { id: string } | undefined {
    return this.db.prepare("SELECT id FROM step_attempts WHERE run_id=? AND status='abandoned' AND intended_step_seq=? ORDER BY started_at DESC LIMIT 1").get(runId, intendedStepSeq) as { id: string } | undefined;
  }
  updateRunConfig(runId: string, config: unknown): void {
    this.db.prepare('UPDATE runs SET config_json=? WHERE id=?').run(JSON.stringify(config), runId);
  }
  presentationSessionsForDocument(runId: string, documentId: string): Array<{ id: string; status: string; stage: string }> {
    return this.db.prepare("SELECT id, status, stage FROM committee_sessions WHERE run_id=? AND session_kind='draft_resolution_presentation' AND json_extract(config_json, '$.draftResolutionId')=? ORDER BY created_at,id").all(runId, documentId) as Array<{ id: string; status: string; stage: string }>;
  }
  controlRevision(runId: string): number | undefined {
    return (this.db.prepare('SELECT control_revision FROM run_control WHERE run_id=?').get(runId) as { control_revision: number } | undefined)?.control_revision;
  }
  attemptCountForStep(runId: string, intendedStepSeq: number): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM step_attempts WHERE run_id=? AND intended_step_seq=?').get(runId, intendedStepSeq) as { n: number }).n;
  }
  sessionsForRun(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM committee_sessions WHERE run_id=? ORDER BY id').all(runId) as Array<Record<string, unknown>>;
  }
  documentsForRun(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM committee_documents WHERE run_id=? ORDER BY id').all(runId) as Array<Record<string, unknown>>;
  }
  stepSeqByStepId(runId: string): Array<{ id: string; step_seq: number }> {
    return this.db.prepare('SELECT id,step_seq FROM resolution_steps WHERE run_id=?').all(runId) as Array<{ id: string; step_seq: number }>;
  }
  submissionRows(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    return delegateId === undefined
      ? this.db.prepare('SELECT * FROM delegate_action_submissions WHERE run_id=? ORDER BY created_at,id').all(runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM delegate_action_submissions WHERE run_id=? AND delegate_id=? ORDER BY created_at,id').all(runId, delegateId) as Array<Record<string, unknown>>;
  }
  /** §corrective S9 (§11.3): ONLY consumed responses for the GIVEN windows —
   * the blocking predicate is consumed-specific, never a generic responder
   * query whose status set would include validated/received rows. */
  consumedResponderSets(runId: string, windowIds: string[]): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();
    if (windowIds.length === 0) return result;
    const placeholders = windowIds.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT opportunity_id, delegate_id FROM delegate_action_submissions WHERE run_id=? AND opportunity_id IN (${placeholders}) AND status='consumed'`).all(runId, ...windowIds) as Array<{ opportunity_id: string; delegate_id: string }>;
    for (const row of rows) {
      let set = result.get(row.opportunity_id);
      if (!set) { set = new Set(); result.set(row.opportunity_id, set); }
      set.add(row.delegate_id);
    }
    return result;
  }
  /** §corrective S9 (§11.2): open room opportunities (turn/question
   * responders) scoped to the given windows only. */
  openRoomOpportunityResponders(runId: string, windowIds: string[]): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();
    if (windowIds.length === 0) return result;
    const placeholders = windowIds.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT window_id, delegate_id FROM delegate_action_opportunities WHERE run_id=? AND window_id IN (${placeholders}) AND status='open'`).all(runId, ...windowIds) as Array<{ window_id: string; delegate_id: string }>;
    for (const row of rows) {
      let set = result.get(row.window_id);
      if (!set) { set = new Set(); result.set(row.window_id, set); }
      set.add(row.delegate_id);
    }
    return result;
  }
  /** §corrective S9 (§11.4): the controller type per delegate for the given
   * ids in ONE query — active-only, matching `controllerTypeOf` semantics
   * (a scheduled row is not yet effective). */
  effectiveControllers(runId: string, delegateIds: string[]): Map<string, string> {
    const result = new Map<string, string>();
    if (delegateIds.length === 0) return result;
    const placeholders = delegateIds.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT delegate_id, controller_type FROM delegate_control_assignments WHERE run_id=? AND delegate_id IN (${placeholders}) AND status='active'`).all(runId, ...delegateIds) as Array<{ delegate_id: string; controller_type: string }>;
    for (const row of rows) result.set(row.delegate_id, row.controller_type);
    return result;
  }
  insertDelegateSuggestion(record: { id: string; runId: string; delegateId: string; actionType: string; windowId: string; toolName: string; argumentsJson: string; createdAt: string }): void {
    this.db.prepare('INSERT OR IGNORE INTO delegate_suggestions(id,run_id,delegate_id,action_type,window_id,tool_name,arguments_json,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(record.id, record.runId, record.delegateId, record.actionType, record.windowId, record.toolName, record.argumentsJson, record.createdAt);
  }
  suggestionRows(runId: string, delegateId?: string): Array<Record<string, unknown>> {
    return delegateId === undefined
      ? this.db.prepare('SELECT * FROM delegate_suggestions WHERE run_id=? ORDER BY created_at,id').all(runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM delegate_suggestions WHERE run_id=? AND delegate_id=? ORDER BY created_at,id').all(runId, delegateId) as Array<Record<string, unknown>>;
  }
  draftQuestionRows(runId: string, sessionId?: string): Array<Record<string, unknown>> {
    if (sessionId) return this.db.prepare('SELECT * FROM draft_resolution_questions WHERE run_id=? AND session_id=? ORDER BY created_at,id').all(runId, sessionId) as Array<Record<string, unknown>>;
    return this.db.prepare('SELECT * FROM draft_resolution_questions WHERE run_id=? ORDER BY created_at,id').all(runId) as Array<Record<string, unknown>>;
  }
  roomMessages(runId: string, roomId?: string): Array<Record<string, unknown>> {
    return roomId === undefined
      ? this.db.prepare('SELECT * FROM deliberation_room_messages WHERE run_id=? ORDER BY room_id,room_seq,id').all(runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM deliberation_room_messages WHERE run_id=? AND room_id=? ORDER BY room_seq,id').all(runId, roomId) as Array<Record<string, unknown>>;
  }

  /** §audit SUB-01: bounded room-message page — never loads the full thread
   * before slicing. Returns at most `limit` rows with room_seq > after. */
  roomMessagesAfter(runId: string, roomId: string, afterRoomSeq: number, limit: number): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM deliberation_room_messages WHERE run_id=? AND room_id=? AND room_seq>? ORDER BY room_seq,id LIMIT ?').all(runId, roomId, afterRoomSeq, limit) as Array<Record<string, unknown>>;
  }
  /** §corrective S10 (§12.4): the LATEST `limit` messages, ascending — a
   * DESC LIMIT scan reversed in memory, so an old room never materializes
   * its full thread. */
  roomMessagesTail(runId: string, roomId: string, limit: number): Array<Record<string, unknown>> {
    return (this.db.prepare('SELECT * FROM deliberation_room_messages WHERE run_id=? AND room_id=? ORDER BY room_seq DESC,id DESC LIMIT ?').all(runId, roomId, limit) as Array<Record<string, unknown>>).reverse();
  }
  /** §corrective S10 (§12.4): the latest `limit` messages strictly BELOW
   * `beforeRoomSeq`, ascending. */
  roomMessagesBefore(runId: string, roomId: string, beforeRoomSeq: number, limit: number): Array<Record<string, unknown>> {
    return (this.db.prepare('SELECT * FROM deliberation_room_messages WHERE run_id=? AND room_id=? AND room_seq<? ORDER BY room_seq DESC,id DESC LIMIT ?').all(runId, roomId, beforeRoomSeq, limit) as Array<Record<string, unknown>>).reverse();
  }
  /** §corrective S5: the latest committed message sequence of a room —
   * used to build the authoritative room-turn window context. */
  roomLatestSeq(runId: string, roomId: string): number {
    const row = this.db.prepare('SELECT MAX(room_seq) AS n FROM deliberation_room_messages WHERE run_id=? AND room_id=?').get(runId, roomId) as { n: number | null } | undefined;
    return row?.n ?? 0;
  }
  roomMemberships(runId: string, roomId?: string): Array<Record<string, unknown>> {
    return roomId === undefined
      ? this.db.prepare('SELECT * FROM deliberation_room_memberships WHERE room_id IN (SELECT id FROM deliberation_rooms WHERE run_id=?) ORDER BY room_id,delegate_id,id').all(runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM deliberation_room_memberships WHERE room_id=? ORDER BY delegate_id,id').all(roomId) as Array<Record<string, unknown>>;
  }
  roomPresence(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM delegate_room_presence WHERE run_id=? ORDER BY delegate_id').all(runId) as Array<Record<string, unknown>>;
  }
  roomRuntimeRows(runId: string, roomId?: string): Array<Record<string, unknown>> {
    return roomId === undefined
      ? this.db.prepare('SELECT * FROM room_participant_runtime WHERE run_id=? ORDER BY room_id,delegate_id,id').all(runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM room_participant_runtime WHERE run_id=? AND room_id=? ORDER BY delegate_id,id').all(runId, roomId) as Array<Record<string, unknown>>;
  }
  roomCycleBudgets(runId: string, roomId?: string): Array<Record<string, unknown>> {
    return roomId === undefined
      ? this.db.prepare('SELECT * FROM deliberation_room_cycle_budgets WHERE run_id=? ORDER BY room_id,cycle,id').all(runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM deliberation_room_cycle_budgets WHERE run_id=? AND room_id=? ORDER BY cycle,id').all(runId, roomId) as Array<Record<string, unknown>>;
  }
  /** §corrective S10 (§12.7): one room's budgets for ONE cycle — the UI
   * only needs the current cycle, never the run's full budget history. */
  roomCycleBudgetsFor(runId: string, roomId: string, cycle: number): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM deliberation_room_cycle_budgets WHERE run_id=? AND room_id=? AND cycle=? ORDER BY id').all(runId, roomId, cycle) as Array<Record<string, unknown>>;
  }
  roomSchedulerDecisions(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM room_scheduler_decisions WHERE run_id=? ORDER BY cycle,decision_ordinal,id').all(runId) as Array<Record<string, unknown>>;
  }
  roomWakes(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT * FROM room_wakes WHERE run_id=? ORDER BY room_id,delegate_id,cycle,wake_ordinal,id').all(runId) as Array<Record<string, unknown>>;
  }
  workspaceLinks(runId: string, roomId?: string): Array<Record<string, unknown>> {
    return roomId === undefined
      ? this.db.prepare('SELECT * FROM document_workspace_links WHERE run_id=? ORDER BY document_id,room_id,id').all(runId) as Array<Record<string, unknown>>
      : this.db.prepare('SELECT * FROM document_workspace_links WHERE run_id=? AND room_id=? ORDER BY document_id,id').all(runId, roomId) as Array<Record<string, unknown>>;
  }
  roomOpportunities(runId: string, statuses?: string[]): Array<Record<string, unknown>> {
    if (!statuses?.length) return this.db.prepare('SELECT * FROM delegate_action_opportunities WHERE run_id=? ORDER BY window_id,delegate_id,id').all(runId) as Array<Record<string, unknown>>;
    const placeholders = statuses.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM delegate_action_opportunities WHERE run_id=? AND status IN (${placeholders}) ORDER BY window_id,delegate_id,id`).all(runId, ...statuses) as Array<Record<string, unknown>>;
  }
  /** §corrective S10 (§12.7): a SINGLE delegate's opportunities for a
   * SINGLE room (plus the roomless gate) in the given statuses — scoped
   * SQL instead of loading the run-wide history and filtering in JS. */
  roomOpportunitiesForDelegate(runId: string, delegateId: string, roomId: string, statuses: string[]): Array<Record<string, unknown>> {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM delegate_action_opportunities WHERE run_id=? AND delegate_id=? AND (room_id=? OR room_id IS NULL) AND status IN (${placeholders}) ORDER BY created_at,id`).all(runId, delegateId, roomId, ...statuses) as Array<Record<string, unknown>>;
  }
  /** Active (not closed/dormant) rooms of the run — cap enforcement reads
   * this at creation time; the reducer enforces it again pre-commit. */
  countActiveRooms(runId: string, sessionId: string | null): number {
    const row = sessionId === null
      ? this.db.prepare("SELECT COUNT(*) AS n FROM deliberation_rooms WHERE run_id=? AND status IN ('forming','active','idle_for_cycle')").get(runId) as { n: number }
      : this.db.prepare("SELECT COUNT(*) AS n FROM deliberation_rooms WHERE run_id=? AND parent_session_id=? AND status IN ('forming','active','idle_for_cycle')").get(runId, sessionId) as { n: number };
    return row.n;
  }
  countRoomsCreatedByDelegate(runId: string, delegateId: string, sessionId: string | null): number {
    const row = sessionId === null
      ? this.db.prepare('SELECT COUNT(*) AS n FROM deliberation_rooms WHERE run_id=? AND created_by_delegate_id=?').get(runId, delegateId) as { n: number }
      : this.db.prepare('SELECT COUNT(*) AS n FROM deliberation_rooms WHERE run_id=? AND created_by_delegate_id=? AND parent_session_id=?').get(runId, delegateId, sessionId) as { n: number };
    return row.n;
  }

  /** §Phase-4/§C: apply human room-action effects (membership/presence)
   * through the SAME commitRoomEffects machinery commitStep uses, in ONE
   * transaction with the resulting runtime events. Human actions create no
   * resolution step (committed_step_id stays NULL on their events). */
  applyRoomEffects(runId: string, effects: CommitEffects): void {
    this.transaction(() => {
      const roomRuntimeInputs: NewRuntimeEvent[] = [];
      this.commitRoomEffects(runId, null, effects, roomRuntimeInputs);
      if (roomRuntimeInputs.length) new SqliteRuntimeEventStore(this.db).appendMany(roomRuntimeInputs);
    });
  }

  /** §Phase-4/§C: flip an open delegate-action opportunity to 'submitted'
   * with the canonical submission JSON. The CAS guard (id, run, status
   * 'open') makes concurrent double-submission safe — a second writer sees
   * changes !== 1 and fails with code 'opportunity_conflict'. The
   * substream.opportunity_updated runtime event (system visibility, never
   * carries submission content) commits in the same transaction. */
  submitOpportunity(runId: string, opportunityId: string, submissionJson: string, stepSeq: number): void {
    this.transaction(() => {
      const changed = this.db.prepare("UPDATE delegate_action_opportunities SET status='submitted',submission_json=?,updated_step_seq=?,updated_at=? WHERE id=? AND run_id=? AND status='open'").run(submissionJson, stepSeq, now(), opportunityId, runId);
      if (changed.changes !== 1) throw Object.assign(new Error('Opportunity is not open for submission.'), { code: 'opportunity_conflict' });
      const row = this.db.prepare('SELECT room_id FROM delegate_action_opportunities WHERE id=?').get(opportunityId) as { room_id: string | null } | undefined;
      const scopeId = row?.room_id ?? null;
      if (scopeId !== null) {
        new SqliteRuntimeEventStore(this.db).appendMany([{ runId, eventType: 'substream.opportunity_updated', authority: 'authoritative', visibility: 'system', channel: 'ambient', scope: 'substream', scopeId, status: 'committed', summary: 'A delegate action opportunity changed.', payload: { opportunityId, status: 'submitted' } }]);
      }
    });
  }

}

export {
  DefaultClock,
  DeterministicIdGenerator,
  SqliteDocumentRepository,
  SqliteActivityRepository,
  SqliteRunControlRepository,
  SqliteRunRepository,
  SqliteRuntimeEventStore,
  SqliteStepAttemptRepository,
  SqliteStreamMomentRepository,
  SqliteProjectionEffectRepository,
  SqliteTraceRepository,
  SqliteWorkerLeaseRepository,
} from './repositories.js';
export type { Sqlite as SqliteConnection } from './repositories.js';
export { encodeMomentCursor, decodeMomentCursor } from './repositories.js';
export type { MomentCursor } from './repositories.js';
