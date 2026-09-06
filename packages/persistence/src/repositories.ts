/**
 * SQLite implementations of the revision ports (revision directive §5.3, §10).
 *
 * These classes implement the interfaces in packages/ports. They are the only
 * new code paths allowed to touch SQLite; the legacy HarnessDatabase gateway
 * remains untouched until its consumers migrate.
 */
import { randomUUID } from 'node:crypto';
import { runHash } from '../../domain/src/ids.js';
import type Database from 'better-sqlite3';
import type { Statement } from 'better-sqlite3';
import { visibleLineageOf, visibleLineagePredicate } from './visible-lineage.js';
import type { HeartbeatResult } from '../../ports/src/index.js';
import type { RunStatus, RunView } from '../../contracts/src/index.js';
import type { DocumentBranchHeadView, CommitteeDocumentRevisionView, CommitteeDocumentView } from '../../domain/src/documents.js';
import type { DocumentConflict } from '../../domain/src/document-operations.js';
import type { DocumentContributionView } from '../../domain/src/document-templates.js';
import type { PendingDocumentOperationResult } from '../../domain/src/resolution-outcome.js';
import type {
  ActivityRepository,
  ActivityStatus,
  ActivityView,
  Clock,
  IdGenerator,
  RunControlRepository,
  RunDesiredState,
  RunExecutionMode,
  RunRepository,
  RuntimeEventStore,
  StepAttemptRepository,
  StepAttemptRow,
  StepAttemptStatus,
  DocumentOperationRepository,
  DocumentRepository,
  DocumentVisibilityQuery,
  StreamMomentRepository,
  TraceNodeStatus,
  TraceNodeType,
  TraceNodeView,
  TraceRepository,
  WorkerLeaseRepository,
} from '../../ports/src/index.js';
import type { NewRuntimeEvent, RuntimeEvent } from '../../domain/src/runtime-event.js';
import type { StreamMoment } from '../../domain/src/stream-moment.js';
import type { RunControlView } from '../../domain/src/run-control.js';
import type { ActivityType, TraceNodeView as TraceNodeViewType } from '../../domain/src/activity.js';

export type Sqlite = InstanceType<typeof Database>;

/** §corrective S3: the IMMUTABLE keyset cursor of the moment order
 * (first_stream_seq, id). `first_stream_seq` is written once at moment
 * creation and never updated (the upsert CAS only advances
 * `last_stream_seq`), and `id` is fixed — so a page's identity can never
 * shift under a loaded page, even when a later event updates a moment.
 * `last_stream_seq`, revision, and status are deliberately NOT part of the
 * page identity. Opaque-encoded at the HTTP boundary; the collection can
 * grow while older pages stay anchored. */
export interface MomentCursor {
  firstStreamSeq: number;
  id: string;
}

/** Encode a keyset cursor for the HTTP boundary (base64url JSON). */
export function encodeMomentCursor(cursor: MomentCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/** Decode an opaque keyset cursor; throws a 400-class error when malformed. */
export function decodeMomentCursor(encoded: string): MomentCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw Object.assign(new Error('The stream cursor is malformed.'), { code: 'invalid_request' });
  }
  const candidate = parsed as Partial<MomentCursor>;
  if (typeof candidate.firstStreamSeq !== 'number' || !Number.isFinite(candidate.firstStreamSeq) || candidate.firstStreamSeq < 0
    || typeof candidate.id !== 'string' || candidate.id === '') {
    throw Object.assign(new Error('The stream cursor is malformed.'), { code: 'invalid_request' });
  }
  return { firstStreamSeq: candidate.firstStreamSeq, id: candidate.id };
}

/** §audit PERF-03: bounded per-repo prepared-statement cache — better-sqlite3
 * parses + plans per prepare(), so hot reads must not re-prepare the same
 * SQL every call. Keys are full SQL texts (lineage predicates vary by
 * depth, hence the bound).
 * ponytail: clear-on-full instead of LRU. */
class StatementCache {
  private readonly stmts = new Map<string, Statement>();
  constructor(private readonly db: Sqlite) {}
  stmt(sql: string): Statement {
    const cached = this.stmts.get(sql);
    if (cached) return cached;
    if (this.stmts.size > 96) this.stmts.clear();
    const fresh = this.db.prepare(sql);
    this.stmts.set(sql, fresh);
    return fresh;
  }
}

export class DefaultClock implements Clock {
  now(): string { return new Date().toISOString(); }
}

/** Deterministic id allocation (§7). Run-short = last 8 chars of the run id. */
export class DeterministicIdGenerator implements IdGenerator {
  /** §6.1: global keys never depend on an 8-char run suffix; 96+ bits of
   * sha256 keep two runs with shared suffixes distinct (see domain ids). */
  stepAttemptId(runId: string, intendedStepSeq: number, workerEpoch: number, retryOrdinal = 1): string {
    return `sat_${runHash(runId)}_${String(intendedStepSeq).padStart(10, '0')}_e${workerEpoch}_r${retryOrdinal}`;
  }
  activityId(runId: string, intendedStepSeq: number, workerEpoch: number, ordinal: number, retryOrdinal = 1): string { return `act_${runHash(runId)}_${String(intendedStepSeq).padStart(10, '0')}_e${workerEpoch}_r${retryOrdinal}_${String(ordinal).padStart(6, '0')}`; }
  traceNodeId(activityId: string, ordinal: number): string { return `trn_${activityId}_${String(ordinal).padStart(6, '0')}`; }
  runtimeEventId(runId: string, streamSeq: number): string { return `rte_${runHash(runId)}_${String(streamSeq).padStart(12, '0')}`; }
  /** §11.2: stable per-source moment ids. The source is NOT truncated: ids
   *  like `act_<hash24>_<step10>_e<epoch>_r<ordinal>_<ordinal6>` share their
   *  tail across steps, so a short tail would merge distinct moments. */
  streamMomentId(runId: string, kind: string, sourceId: string): string { return `smo_${runHash(runId)}_${kind}_${sourceId}`; }
}

export class SqliteRuntimeEventStore implements RuntimeEventStore {
  constructor(private readonly db: Sqlite, private readonly ids: IdGenerator = new DeterministicIdGenerator(), private readonly clock: Clock = new DefaultClock()) {
    // §13.4: prepared once — the hot runtime-event list-after-cursor query
    // (query-plans §17.1: idx_runtime_events_run_seq).
    // §audit PERF-03: projected columns (mapRow reads exactly these).
    this.listAfterStmt = this.db.prepare('SELECT id,run_id,stream_seq,event_type,authority,visibility,channel,scope,scope_id,room_seq,timeline_scope,branch_id,step_attempt_id,committed_step_id,activity_id,invocation_id,trace_node_id,actor_id,domain_event_id,status,summary,payload_json,occurred_at FROM runtime_events WHERE run_id=? AND stream_seq>? ORDER BY stream_seq LIMIT ?');
  }
  private readonly listAfterStmt: Statement;
  ensureRun(runId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO run_stream_sequences(run_id,next_stream_seq) VALUES(?,0)').run(runId);
  }
  append(input: NewRuntimeEvent): RuntimeEvent { return this.appendMany([input])[0]!; }
  appendMany(inputs: NewRuntimeEvent[]): RuntimeEvent[] {
    if (!inputs.length) return [];
    return this.db.transaction(() => {
      const allocate = this.db.prepare('UPDATE run_stream_sequences SET next_stream_seq=next_stream_seq+1 WHERE run_id=? RETURNING next_stream_seq');
      const insert = this.db.prepare(
        'INSERT INTO runtime_events(id,run_id,stream_seq,event_type,authority,visibility,channel,scope,scope_id,room_seq,timeline_scope,branch_id,step_attempt_id,committed_step_id,activity_id,invocation_id,trace_node_id,actor_id,domain_event_id,status,summary,payload_json,occurred_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      );
      const branchOfStep = this.db.prepare('SELECT branch_id AS branchId FROM resolution_steps WHERE id=?');
      const branchOfAttempt = this.db.prepare('SELECT branch_id AS branchId FROM step_attempts WHERE id=?');
      const occurredAt = this.clock.now();
      return inputs.map((input) => {
        const allocated = allocate.get(input.runId) as { next_stream_seq: number } | undefined;
        if (!allocated) throw new Error(`No stream sequence row for run ${input.runId}; call ensureRun first.`);
        const streamSeq = allocated.next_stream_seq;
        // §timeline-064 Task 4 (§6.2/§6.3): resolve explicit timeline scope.
        // 'branch' ⇒ branchId required; 'global' ⇒ branchId forbidden; absent
        // ⇒ deterministic derivation (step branch → attempt branch → global).
        let timelineScope = input.timelineScope;
        let branchId = input.branchId;
        if (timelineScope === undefined) {
          if (input.committedStepId !== undefined) {
            const stepBranch = branchOfStep.get(input.committedStepId) as { branchId: string } | undefined;
            if (stepBranch !== undefined) { timelineScope = 'branch'; branchId = stepBranch.branchId; }
          } else if (input.stepAttemptId !== undefined) {
            const attemptBranch = branchOfAttempt.get(input.stepAttemptId) as { branchId: string } | undefined;
            if (attemptBranch !== undefined) { timelineScope = 'branch'; branchId = attemptBranch.branchId; }
          }
        }
        if (timelineScope === undefined) timelineScope = 'global';
        if (timelineScope === 'branch' && branchId === undefined) throw new Error(`Branch-scoped runtime event ${input.eventType} requires branchId.`);
        if (timelineScope === 'global' && branchId !== undefined) throw new Error(`Global runtime event ${input.eventType} cannot carry branchId.`);
        // exactOptionalPropertyTypes: strip the optional scope fields before
        // the spread so an explicit `undefined` never violates the type.
        const { scope: inputScope, scopeId: inputScopeId, roomSeq: inputRoomSeq, ...rest } = input;
        const event: RuntimeEvent = {
          ...rest,
          timelineScope,
          ...(branchId === undefined ? {} : { branchId }),
          id: this.ids.runtimeEventId(input.runId, streamSeq),
          streamSeq,
          occurredAt,
          scope: inputScope ?? 'committee',
          ...(inputScopeId === undefined ? {} : { scopeId: inputScopeId }),
          ...(inputRoomSeq === undefined ? {} : { roomSeq: inputRoomSeq }),
        };
        insert.run(
          event.id, event.runId, event.streamSeq, event.eventType, event.authority, event.visibility, event.channel,
          event.scope ?? 'committee', event.scopeId ?? null, event.roomSeq ?? null,
          event.timelineScope, event.branchId ?? null,
          event.stepAttemptId ?? null, event.committedStepId ?? null, event.activityId ?? null, event.invocationId ?? null,
          event.traceNodeId ?? null, event.actorId ?? null, event.domainEventId ?? null, event.status ?? null,
          event.summary ?? null, JSON.stringify(event.payload), event.occurredAt,
        );
        return event;
      });
    })();
  }
  list(runId: string, afterStreamSeq: number, limit: number): RuntimeEvent[] {
    const rows = this.listAfterStmt.all(runId, afterStreamSeq, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRow(row));
  }
  latestSequence(runId: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(stream_seq),0) AS n FROM runtime_events WHERE run_id=?').get(runId) as { n: number };
    return row.n;
  }
  private mapRow(row: Record<string, unknown>): RuntimeEvent {
    const optionalFields = (name: string): { [k: string]: string } => {
      const value = row[name] as string | null;
      return value === null ? {} : { [name.replace(/(_[a-z])/g, (m) => m[1]!.toUpperCase())]: value };
    };
    const base: RuntimeEvent = {
      id: row.id as string,
      runId: row.run_id as string,
      streamSeq: row.stream_seq as number,
      eventType: row.event_type as string,
      authority: row.authority as RuntimeEvent['authority'],
      visibility: row.visibility as RuntimeEvent['visibility'],
      channel: row.channel as RuntimeEvent['channel'],
      ...(row.timeline_scope === 'legacy' || row.timeline_scope === undefined ? {} : { timelineScope: row.timeline_scope as 'global' | 'branch' }),
      ...(row.branch_id === null || row.branch_id === undefined ? {} : { branchId: row.branch_id as string }),
      ...optionalFields('step_attempt_id'),
      ...optionalFields('committed_step_id'),
      ...optionalFields('activity_id'),
      ...optionalFields('invocation_id'),
      ...optionalFields('trace_node_id'),
      ...optionalFields('actor_id'),
      ...optionalFields('domain_event_id'),
      ...optionalFields('status'),
      ...optionalFields('summary'),
      ...(row.scope === null || row.scope === undefined ? {} : { scope: row.scope as import('../../domain/src/runtime-event.js').RuntimeEventScope }),
      ...optionalFields('scope_id'),
      ...(row.room_seq === null || row.room_seq === undefined ? {} : { roomSeq: row.room_seq as number }),
      payload: JSON.parse(row.payload_json as string) as Record<string, unknown>,
      occurredAt: row.occurred_at as string,
    };
    return base;
  }
}

export class SqliteRunRepository implements RunRepository {
  /** §audit PERF-03: bounded hot-statement cache (lineage-free here, but
   * shared shape with the other repos). */
  private readonly cache: StatementCache;
  constructor(private readonly db: Sqlite) { this.cache = new StatementCache(db); }
  get(runId: string): RunView | undefined {
    const row = this.cache.stmt('SELECT id,status,phase,step_seq,seed,mode,config_json,created_at,updated_at FROM runs WHERE id=?').get(runId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return this.mapRow(row);
  }
  /** §audit PERF-03: single projected query — the former SELECT id + get()
   * per row was N+1 (a full row parse + config_json JSON.parse per run). */
  list(): RunView[] {
    return (this.cache.stmt('SELECT id,status,phase,step_seq,seed,mode,config_json,created_at,updated_at FROM runs ORDER BY created_at DESC').all() as Array<Record<string, unknown>>).map((row) => this.mapRow(row));
  }
  private mapRow(row: Record<string, unknown>): RunView {
    return {
      id: row.id as string,
      status: row.status as RunStatus,
      phase: row.phase as RunView['phase'],
      stepSeq: row.step_seq as number,
      seed: row.seed as string,
      mode: row.mode as RunView['mode'],
      config: JSON.parse(row.config_json as string) as RunView['config'],
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    };
  }
  updateSnapshot(input: { runId: string; status: RunStatus; phase: string; stepSeq: number; stateJson: string }): void {
    this.db.prepare('UPDATE runs SET status=?,phase=?,step_seq=?,state_json=?,updated_at=? WHERE id=?')
      .run(input.status, input.phase, input.stepSeq, input.stateJson, new Date().toISOString(), input.runId);
  }
}

export class SqliteRunControlRepository implements RunControlRepository {
  constructor(private readonly db: Sqlite, private readonly clock: Clock = new DefaultClock()) {}
  get(runId: string): RunControlView | undefined {
    const row = this.db.prepare('SELECT * FROM run_control WHERE run_id=?').get(runId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      runId: row.run_id as string,
      desiredState: row.desired_state as RunDesiredState,
      executionMode: row.execution_mode as RunExecutionMode,
      remainingStepBudget: row.remaining_step_budget as number | null,
      pauseAfterStep: (row.pause_after_step as number) === 1,
      stopRequested: (row.stop_requested as number) === 1,
      controlRevision: row.control_revision as number,
      stateRevision: row.state_revision as number,
      leaseEpoch: row.lease_epoch as number,
      workerOwner: row.worker_owner as string | null,
      workerEpoch: row.worker_epoch as number,
      leaseExpiresAt: row.lease_expires_at as string | null,
      heartbeatAt: row.heartbeat_at as string | null,
      activeAttemptId: row.active_attempt_id as string | null,
      updatedAt: row.updated_at as string,
    };
  }
  ensure(runId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO run_control(run_id,desired_state,execution_mode,remaining_step_budget,pause_after_step,stop_requested,control_revision,worker_owner,worker_epoch,lease_expires_at,heartbeat_at,active_attempt_id,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(runId, 'paused', 'manual', null, 0, 0, 0, null, 0, null, null, null, this.clock.now());
  }
  update(runId: string, patch: { desiredState?: RunDesiredState; executionMode?: RunExecutionMode; remainingStepBudget?: number | null; pauseAfterStep?: boolean; stopRequested?: boolean; activeAttemptId?: string | null }): void {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];
    if (patch.desiredState !== undefined) { sets.push('desired_state=?'); values.push(patch.desiredState); }
    if (patch.executionMode !== undefined) { sets.push('execution_mode=?'); values.push(patch.executionMode); }
    if (patch.remainingStepBudget !== undefined) { sets.push('remaining_step_budget=?'); values.push(patch.remainingStepBudget); }
    if (patch.pauseAfterStep !== undefined) { sets.push('pause_after_step=?'); values.push(patch.pauseAfterStep ? 1 : 0); }
    if (patch.stopRequested !== undefined) { sets.push('stop_requested=?'); values.push(patch.stopRequested ? 1 : 0); }
    if (patch.activeAttemptId !== undefined) { sets.push('active_attempt_id=?'); values.push(patch.activeAttemptId); }
    if (!sets.length) return;
    // 081: execution intent moves state_revision; lease churn must not.
    // control_revision keeps moving for existing readers.
    sets.push('control_revision=control_revision+1');
    sets.push('state_revision=state_revision+1');
    sets.push('updated_at=?');
    values.push(this.clock.now(), runId);
    this.db.prepare(`UPDATE run_control SET ${sets.join(',')} WHERE run_id=?`).run(...values);
  }
  setWorker(runId: string, owner: string | null, epoch: number, leaseExpiresAt: string | null, heartbeatAt: string | null): void {
    // 081: worker ownership moves lease_epoch, never state_revision.
    this.db.prepare('UPDATE run_control SET worker_owner=?,worker_epoch=?,lease_expires_at=?,heartbeat_at=?,lease_epoch=lease_epoch+1,control_revision=control_revision+1,updated_at=? WHERE run_id=?')
      .run(owner, epoch, leaseExpiresAt, heartbeatAt, this.clock.now(), runId);
  }
  /** §10.1: typed heartbeat result — callers MUST act on failure (abort the
   * local AbortController, stop scheduling), never ignore it. */
  heartbeat(runId: string, owner: string, epoch: number, expiresAt: string): HeartbeatResult {
    const changes = this.db.prepare('UPDATE run_control SET heartbeat_at=?,lease_expires_at=?,updated_at=? WHERE run_id=? AND worker_owner=? AND worker_epoch=?')
      .run(this.clock.now(), expiresAt, this.clock.now(), runId, owner, epoch).changes;
    if (changes === 1) return { ok: true, expiresAt };
    const row = this.db.prepare('SELECT worker_owner,worker_epoch FROM run_control WHERE run_id=?').get(runId) as { worker_owner: string | null; worker_epoch: number } | undefined;
    if (!row) return { ok: false, reason: 'row_missing' };
    if (row.worker_owner !== owner) return { ok: false, reason: 'owner_changed' };
    return { ok: false, reason: 'epoch_changed' };
  }
  clearActiveAttempt(runId: string): void {
    this.db.prepare('UPDATE run_control SET active_attempt_id=NULL,lease_epoch=lease_epoch+1,control_revision=control_revision+1,updated_at=? WHERE run_id=?').run(this.clock.now(), runId);
  }
  /** 081: the attempt-opening gate lives ONLY on ControlRepository
   * (controlPermitsAttemptOpening) — this class no longer duplicates it. */
}

export class SqliteWorkerLeaseRepository implements WorkerLeaseRepository {
  constructor(private readonly db: Sqlite, private readonly clock: Clock = new DefaultClock(), private readonly ttlMs = 30_000) {}
  acquire(input: { runId: string; owner: string; ttlMs?: number; takeOver?: boolean; now?: string }): { ok: true; epoch: number; expiresAt: string } | { ok: false; owner: string; expiresAt: string } {
    return this.db.transaction((): { ok: true; epoch: number; expiresAt: string } | { ok: false; owner: string; expiresAt: string } => {
      this.db.prepare('INSERT OR IGNORE INTO run_control(run_id,desired_state,execution_mode,remaining_step_budget,pause_after_step,stop_requested,control_revision,worker_owner,worker_epoch,lease_expires_at,heartbeat_at,active_attempt_id,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(input.runId, 'paused', 'manual', null, 0, 0, 0, null, 0, null, null, null, this.clock.now());
      const current = this.db.prepare('SELECT worker_owner,worker_epoch,lease_expires_at FROM run_control WHERE run_id=?').get(input.runId) as { worker_owner: string | null; worker_epoch: number; lease_expires_at: string | null } | undefined;
      if (!current) throw new Error(`run_control row missing for run ${input.runId}`);
      const now = input.now ?? this.clock.now();
      const occupied = current.worker_owner !== null && current.worker_owner !== input.owner && (current.lease_expires_at === null || current.lease_expires_at > now);
      if (occupied && !input.takeOver) {
        return { ok: false, owner: current.worker_owner!, expiresAt: current.lease_expires_at! };
      }
      const epoch = current.worker_epoch + 1;
      const ttlMs = input.ttlMs ?? this.ttlMs;
      const expiresAt = new Date(Date.parse(now) + ttlMs).toISOString();
      this.db.prepare('UPDATE run_control SET worker_owner=?,worker_epoch=?,lease_expires_at=?,heartbeat_at=?,lease_epoch=lease_epoch+1,control_revision=control_revision+1,updated_at=? WHERE run_id=?')
        .run(input.owner, epoch, expiresAt, now, now, input.runId);
      return { ok: true, epoch, expiresAt };
    })();
  }
  verify(input: { runId: string; owner: string; epoch: number; now?: string }): boolean {
    const row = this.db.prepare('SELECT worker_owner,worker_epoch,lease_expires_at FROM run_control WHERE run_id=?').get(input.runId) as { worker_owner: string | null; worker_epoch: number; lease_expires_at: string | null } | undefined;
    if (!row || row.worker_owner !== input.owner || row.worker_epoch !== input.epoch) return false;
    return row.lease_expires_at !== null && row.lease_expires_at > (input.now ?? this.clock.now());
  }
  release(runId: string, owner: string, epoch: number): boolean {
    const result = this.db.prepare('UPDATE run_control SET worker_owner=NULL,lease_expires_at=NULL,heartbeat_at=NULL,lease_epoch=lease_epoch+1,control_revision=control_revision+1,updated_at=? WHERE run_id=? AND worker_owner=? AND worker_epoch=?')
      .run(this.clock.now(), runId, owner, epoch);
    return result.changes === 1;
  }
}

export class SqliteStepAttemptRepository implements StepAttemptRepository {
  constructor(private readonly db: Sqlite) {}
  /** §audit PERF-03: projected columns (mapRow reads exactly these). */
  private static readonly ATTEMPT_COLS = 'id,run_id,retry_of_attempt_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,first_stream_seq,last_stream_seq,started_at,finished_at,failure_json';
  insert(attempt: StepAttemptRow): void {
    // §timeline-064 Task 4 (§6.1): attempts open on the run's active branch.
    const branch = this.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(attempt.runId) as { branchId: string | null } | undefined;
    this.db.prepare('INSERT INTO step_attempts(id,run_id,retry_of_attempt_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,first_stream_seq,last_stream_seq,started_at,finished_at,failure_json,branch_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(attempt.id, attempt.runId, attempt.retryOfAttemptId, attempt.intendedStepSeq, attempt.phaseBefore, attempt.resolutionType, attempt.status, attempt.workerOwner, attempt.workerEpoch, attempt.firstStreamSeq, attempt.lastStreamSeq, attempt.startedAt, attempt.finishedAt, attempt.failureJson, branch?.branchId ?? null);
  }
  get(attemptId: string): StepAttemptRow | undefined {
    const row = this.db.prepare(`SELECT ${SqliteStepAttemptRepository.ATTEMPT_COLS} FROM step_attempts WHERE id=?`).get(attemptId) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }
  setStreamRange(attemptId: string, lastStreamSeq: number): void {
    this.db.prepare('UPDATE step_attempts SET last_stream_seq=? WHERE id=?').run(lastStreamSeq, attemptId);
  }
  listByRun(runId: string): StepAttemptRow[] {
    return (this.db.prepare(`SELECT ${SqliteStepAttemptRepository.ATTEMPT_COLS} FROM step_attempts WHERE run_id=? ORDER BY intended_step_seq,started_at`).all(runId) as Array<Record<string, unknown>>).map((row) => this.mapRow(row));
  }
  latestForRun(runId: string): StepAttemptRow | undefined {
    const row = this.db.prepare(`SELECT ${SqliteStepAttemptRepository.ATTEMPT_COLS} FROM step_attempts WHERE run_id=? ORDER BY intended_step_seq DESC,started_at DESC LIMIT 1`).get(runId) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }
  activeForRun(runId: string): StepAttemptRow[] {
    return (this.db.prepare(`SELECT ${SqliteStepAttemptRepository.ATTEMPT_COLS} FROM step_attempts WHERE run_id=? AND status='running' ORDER BY intended_step_seq DESC,started_at DESC`).all(runId) as Array<Record<string, unknown>>).map((row) => this.mapRow(row));
  }
  private mapRow(row: Record<string, unknown>): StepAttemptRow {
    return {
      id: row.id as string,
      runId: row.run_id as string,
      retryOfAttemptId: row.retry_of_attempt_id as string | null,
      intendedStepSeq: row.intended_step_seq as number,
      phaseBefore: row.phase_before as string,
      resolutionType: row.resolution_type as string,
      status: row.status as StepAttemptStatus,
      workerOwner: row.worker_owner as string,
      workerEpoch: row.worker_epoch as number,
      firstStreamSeq: row.first_stream_seq as number,
      lastStreamSeq: row.last_stream_seq as number | null,
      startedAt: row.started_at as string,
      finishedAt: row.finished_at as string | null,
      failureJson: row.failure_json as string | null,
    };
  }
}

export class SqliteActivityRepository implements ActivityRepository {
  constructor(private readonly db: Sqlite) {}
  /** §audit PERF-03: projected columns (mapRow reads exactly these). */
  private static readonly ACTIVITY_COLS = 'id,run_id,step_attempt_id,committed_step_id,parent_activity_id,retry_of_activity_id,opportunity_id,actor_id,activity_type,trigger_type,trigger_ref,status,outcome_type,outcome_ref,summary,started_stream_seq,ended_stream_seq,started_at,completed_at';
  insert(activity: ActivityView): void {
    this.db.prepare('INSERT INTO activities(id,run_id,step_attempt_id,committed_step_id,parent_activity_id,retry_of_activity_id,opportunity_id,actor_id,activity_type,trigger_type,trigger_ref,status,outcome_type,outcome_ref,summary,started_stream_seq,ended_stream_seq,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(activity.id, activity.runId, activity.stepAttemptId, activity.committedStepId, activity.parentActivityId, activity.retryOfActivityId, activity.opportunityId, activity.actorId, activity.activityType, activity.triggerType, activity.triggerRef, activity.status, activity.outcomeType, activity.outcomeRef, activity.summary, activity.startedStreamSeq, activity.endedStreamSeq, activity.startedAt, activity.completedAt);
  }
  get(activityId: string): ActivityView | undefined {
    const row = this.db.prepare(`SELECT ${SqliteActivityRepository.ACTIVITY_COLS} FROM activities WHERE id=?`).get(activityId) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }
  updateStatus(input: { activityId: string; status: ActivityStatus; completedAt: string | null; startedStreamSeq?: number | null; endedStreamSeq?: number | null; outcomeType?: string | null; outcomeRef?: string | null; summary?: string | null }): void {
    const sets = ['status=?', 'completed_at=?'];
    const values: Array<string | number | null> = [input.status, input.completedAt];
    if (input.startedStreamSeq !== undefined) { sets.push('started_stream_seq=?'); values.push(input.startedStreamSeq); }
    if (input.endedStreamSeq !== undefined) { sets.push('ended_stream_seq=?'); values.push(input.endedStreamSeq); }
    if (input.outcomeType !== undefined) { sets.push('outcome_type=?'); values.push(input.outcomeType); }
    if (input.outcomeRef !== undefined) { sets.push('outcome_ref=?'); values.push(input.outcomeRef); }
    if (input.summary !== undefined) { sets.push('summary=?'); values.push(input.summary); }
    values.push(input.activityId);
    this.db.prepare(`UPDATE activities SET ${sets.join(',')} WHERE id=?`).run(...values);
  }
  linkCommittedStep(activityId: string, committedStepId: string): void {
    this.db.prepare('UPDATE activities SET committed_step_id=? WHERE id=?').run(committedStepId, activityId);
  }
  listByAttempt(attemptId: string): ActivityView[] {
    return (this.db.prepare(`SELECT ${SqliteActivityRepository.ACTIVITY_COLS} FROM activities WHERE step_attempt_id=? ORDER BY started_stream_seq,id`).all(attemptId) as Array<Record<string, unknown>>).map((row) => this.mapRow(row));
  }
  listByRun(runId: string): ActivityView[] {
    return (this.db.prepare(`SELECT ${SqliteActivityRepository.ACTIVITY_COLS} FROM activities WHERE run_id=? ORDER BY started_stream_seq,id`).all(runId) as Array<Record<string, unknown>>).map((row) => this.mapRow(row));
  }
  attemptState(attemptId: string): StepAttemptStatus | undefined {
    const row = this.db.prepare('SELECT status FROM step_attempts WHERE id=?').get(attemptId) as { status: string } | undefined;
    return row?.status as StepAttemptStatus | undefined;
  }
  private mapRow(row: Record<string, unknown>): ActivityView {
    return {
      id: row.id as string,
      runId: row.run_id as string,
      stepAttemptId: row.step_attempt_id as string,
      committedStepId: row.committed_step_id as string | null,
      parentActivityId: row.parent_activity_id as string | null,
      retryOfActivityId: row.retry_of_activity_id as string | null,
      opportunityId: row.opportunity_id as string | null,
      actorId: row.actor_id as string | null,
      activityType: row.activity_type as ActivityType,
      triggerType: row.trigger_type as string,
      triggerRef: row.trigger_ref as string | null,
      status: row.status as ActivityStatus,
      outcomeType: row.outcome_type as ActivityView['outcomeType'],
      outcomeRef: row.outcome_ref as string | null,
      summary: row.summary as string | null,
      startedStreamSeq: row.started_stream_seq as number,
      endedStreamSeq: row.ended_stream_seq as number | null,
      startedAt: row.started_at as string,
      completedAt: row.completed_at as string | null,
    };
  }
}

export class SqliteTraceRepository implements TraceRepository {
  constructor(private readonly db: Sqlite) {}
  insertNode(node: TraceNodeView): void {
    this.db.prepare('INSERT INTO activity_trace_nodes(id,run_id,activity_id,parent_node_id,ordinal,revision,node_type,status,label,summary,input_ref_json,output_ref_json,metadata_json,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(node.id, node.runId, node.activityId, node.parentNodeId, node.ordinal, node.revision, node.nodeType, node.status, node.label, node.summary, node.inputRef === null || node.inputRef === undefined ? null : JSON.stringify(node.inputRef), node.outputRef === null || node.outputRef === undefined ? null : JSON.stringify(node.outputRef), JSON.stringify(node.metadata), node.startedAt, node.completedAt);
  }
  updateNode(input: { nodeId: string; revision: number; status: TraceNodeStatus; summary?: string | null; outputRef?: unknown | null; completedAt?: string | null }): void {
    const sets = ['revision=?', 'status=?'];
    const values: Array<string | number | null> = [input.revision, input.status];
    if (input.summary !== undefined) { sets.push('summary=?'); values.push(input.summary); }
    if (input.outputRef !== undefined) { sets.push('output_ref_json=?'); values.push(input.outputRef === null ? null : JSON.stringify(input.outputRef)); }
    if (input.completedAt !== undefined) { sets.push('completed_at=?'); values.push(input.completedAt); }
    values.push(input.nodeId);
    this.db.prepare(`UPDATE activity_trace_nodes SET ${sets.join(',')} WHERE id=?`).run(...values);
  }
  tree(runId: string, activityId: string): TraceNodeView[] {
    // §12.4: entity queries are scoped by run — a trace from run A is never
    // reachable through run B's URL.
    const rows = this.db.prepare(`
      WITH RECURSIVE ordered(id, depth) AS (
        SELECT id, 0 FROM activity_trace_nodes WHERE run_id=? AND activity_id=? AND parent_node_id IS NULL
        UNION ALL
        SELECT n.id, o.depth+1 FROM activity_trace_nodes n JOIN ordered o ON n.parent_node_id=o.id WHERE n.run_id=? AND n.activity_id=?
      )
      SELECT t.* FROM activity_trace_nodes t JOIN ordered o ON o.id=t.id WHERE t.run_id=? AND t.activity_id=?
      ORDER BY o.depth, t.ordinal, t.id
    `).all(runId, activityId, runId, activityId, runId, activityId) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapRow(row));
  }
  get(nodeId: string): TraceNodeView | undefined {
    const row = this.db.prepare('SELECT * FROM activity_trace_nodes WHERE id=?').get(nodeId) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }
  private mapRow(row: Record<string, unknown>): TraceNodeView {
    return {
      id: row.id as string,
      runId: row.run_id as string,
      activityId: row.activity_id as string,
      parentNodeId: row.parent_node_id as string | null,
      ordinal: row.ordinal as number,
      revision: row.revision as number,
      nodeType: row.node_type as TraceNodeType,
      status: row.status as TraceNodeStatus,
      label: row.label as string,
      summary: row.summary as string | null,
      inputRef: row.input_ref_json ? JSON.parse(row.input_ref_json as string) : null,
      outputRef: row.output_ref_json ? JSON.parse(row.output_ref_json as string) : null,
      metadata: JSON.parse(row.metadata_json as string) as Record<string, unknown>,
      startedAt: row.started_at as string | null,
      completedAt: row.completed_at as string | null,
    };
  }
}

export class SqliteStreamMomentRepository implements StreamMomentRepository {
  constructor(private readonly db: Sqlite) {
    // §13.4: pre-compile the hot pagination reads (both visibility variants).
    // Statements are keyed by SQL text; projector_name stays a bind parameter
    // so every projector reuses the same prepared statements.
    for (const publicOnly of [false, true]) {
      const filter = publicOnly ? " AND visibility IN ('public','system')" : '';
      this.stmt(`SELECT * FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter} ORDER BY first_stream_seq,id LIMIT ? OFFSET ?`);
      this.stmt(`SELECT * FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter} ORDER BY first_stream_seq DESC,id DESC LIMIT ?`);
      this.stmt(`SELECT * FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter} AND (first_stream_seq<? OR (first_stream_seq=? AND id<?)) ORDER BY first_stream_seq DESC,id DESC LIMIT ?`);
      this.stmt(`SELECT * FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter} AND (first_stream_seq>? OR (first_stream_seq=? AND id>?)) ORDER BY first_stream_seq,id LIMIT ?`);
      this.stmt(`SELECT 1 FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter} AND (first_stream_seq<? OR (first_stream_seq=? AND id<?)) ORDER BY first_stream_seq DESC,id DESC LIMIT 1`);
      this.stmt(`SELECT 1 FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter} AND (first_stream_seq>? OR (first_stream_seq=? AND id>?)) ORDER BY first_stream_seq,id LIMIT 1`);
      this.stmt(`SELECT COUNT(*) AS n FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter}`);
    }
  }
  /** §13.4: prepared-statement cache — hot page reads never re-parse SQL
   * (statements keyed by their exact SQL text). */
  private readonly stmtCache = new Map<string, Statement>();
  private stmt(sql: string): Statement {
    let statement = this.stmtCache.get(sql);
    if (!statement) { statement = this.db.prepare(sql); this.stmtCache.set(sql, statement); }
    return statement;
  }
  upsert(moment: StreamMoment, generation: number): void {
    // §10.4: compare-and-swap — only newer events may update a moment;
    // equal is idempotent, older is ignored without regressing the row.
    // The generation is an explicit write-time contract: every moment (live
    // or rebuilt) carries the projection generation it was written under, so
    // the integrity check can prove no stale-generation rows survive.
    // §9.3: generation-keyed rows — a shadow rebuild's chunk upserts land on
    // the NEXT generation's rows, never the active ones.
    this.db.prepare(`
      INSERT INTO stream_moments(id,run_id,first_stream_seq,last_stream_seq,revision,projection_version,kind,hierarchy_level,visibility,activity_id,step_attempt_id,committed_step_id,actor_id,status,title,summary,metadata_json,started_at,completed_at,projector_name,projection_generation)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id,projection_generation) DO UPDATE SET
        last_stream_seq=excluded.last_stream_seq, revision=excluded.revision, projection_version=excluded.projection_version,
        hierarchy_level=excluded.hierarchy_level, visibility=excluded.visibility, activity_id=excluded.activity_id,
        step_attempt_id=excluded.step_attempt_id, committed_step_id=excluded.committed_step_id, actor_id=excluded.actor_id,
        status=excluded.status, title=excluded.title, summary=excluded.summary, metadata_json=excluded.metadata_json,
        started_at=excluded.started_at, completed_at=excluded.completed_at, projection_generation=excluded.projection_generation
      WHERE excluded.last_stream_seq > stream_moments.last_stream_seq
    `).run(moment.id, moment.runId, moment.firstStreamSeq, moment.lastStreamSeq, moment.revision, moment.projectionVersion,
      moment.kind, moment.hierarchyLevel, moment.visibility, moment.activityId ?? null, moment.stepAttemptId ?? null,
      moment.committedStepId ?? null, moment.actorId ?? null, moment.status, moment.title, moment.summary ?? null,
      JSON.stringify(moment.metadata), moment.startedAt, moment.completedAt ?? null, 'committee-stream-v1', generation);
  }
  get(momentId: string): StreamMoment | undefined {
    // §9.3: reads filter on the ACTIVE generation — during a shadow rebuild
    // the old generation stays the readable projection until the flip.
    const row = this.db.prepare("SELECT * FROM stream_moments WHERE id=? AND projector_name='committee-stream-v1' AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name='committee-stream-v1'),0)").get(momentId) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }
  /** §9.3: internal projector lookup under the WRITE generation — the shadow
   * rebuild reads the moments it is building, not the active (old) ones, so
   * updates chain onto the rebuilt rows instead of re-creating moments. */
  getInGeneration(momentId: string, runId: string, generation: number): StreamMoment | undefined {
    const row = this.db.prepare("SELECT * FROM stream_moments WHERE id=? AND run_id=? AND projector_name='committee-stream-v1' AND projection_generation=?").get(momentId, runId, generation) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }
  listForRun(runId: string, projectorName = 'committee-stream-v1'): StreamMoment[] {
    return (this.db.prepare('SELECT * FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0) ORDER BY first_stream_seq,last_stream_seq,id').all(runId, projectorName) as Array<Record<string, unknown>>).map((row) => this.mapRow(row));
  }
  listPage(runId: string, offset: number, limit: number, publicOnly = false, projectorName = 'committee-stream-v1'): StreamMoment[] {
    const filter = publicOnly ? " AND visibility IN ('public','system')" : '';
    return (this.stmt(`SELECT * FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter} ORDER BY first_stream_seq,id LIMIT ? OFFSET ?`).all(runId, projectorName, limit, offset) as Array<Record<string, unknown>>).map((row) => this.mapRow(row));
  }
  /** §corrective S3: the tail page of the IMMUTABLE order
   * (first_stream_seq, id) — `last_stream_seq` is deliberately not part of
   * the order (it mutates when a later event updates a moment, which would
   * re-anchor loaded pages). */
  listTail(runId: string, limit: number, publicOnly = false, projectorName = 'committee-stream-v1'): StreamMoment[] {
    const filter = publicOnly ? " AND visibility IN ('public','system')" : '';
    const rows = this.stmt(`SELECT * FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter} ORDER BY first_stream_seq DESC,id DESC LIMIT ?`).all(runId, projectorName, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((row) => this.mapRow(row));
  }
  /** The page strictly OLDER than `before`, ascending (the caller prepends it
   * before the live page). §corrective S3: anchored on (first_stream_seq,
   * id) only. */
  listBefore(runId: string, before: MomentCursor, limit: number, publicOnly = false, projectorName = 'committee-stream-v1'): StreamMoment[] {
    const filter = publicOnly ? " AND visibility IN ('public','system')" : '';
    const rows = this.stmt(`SELECT * FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter} AND (first_stream_seq<? OR (first_stream_seq=? AND id<?)) ORDER BY first_stream_seq DESC,id DESC LIMIT ?`).all(runId, projectorName, before.firstStreamSeq, before.firstStreamSeq, before.id, limit) as Array<Record<string, unknown>>;
    return rows.reverse().map((row) => this.mapRow(row));
  }
  /** The page strictly NEWER than `after`, ascending. */
  listAfter(runId: string, after: MomentCursor, limit: number, publicOnly = false, projectorName = 'committee-stream-v1'): StreamMoment[] {
    const filter = publicOnly ? " AND visibility IN ('public','system')" : '';
    return (this.stmt(`SELECT * FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter} AND (first_stream_seq>? OR (first_stream_seq=? AND id>?)) ORDER BY first_stream_seq,id LIMIT ?`).all(runId, projectorName, after.firstStreamSeq, after.firstStreamSeq, after.id, limit) as Array<Record<string, unknown>>).map((row) => this.mapRow(row));
  }
  /** Whether any moment exists strictly older than `before` (the keyset
   * predicate mirrored — bounded by LIMIT 1, never a full scan). */
  hasBefore(runId: string, before: MomentCursor, publicOnly = false, projectorName = 'committee-stream-v1'): boolean {
    const filter = publicOnly ? " AND visibility IN ('public','system')" : '';
    const row = this.stmt(`SELECT 1 FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter} AND (first_stream_seq<? OR (first_stream_seq=? AND id<?)) ORDER BY first_stream_seq DESC,id DESC LIMIT 1`).get(runId, projectorName, before.firstStreamSeq, before.firstStreamSeq, before.id);
    return row !== undefined;
  }
  /** Whether any moment exists strictly newer than `after`. */
  hasAfter(runId: string, after: MomentCursor, publicOnly = false, projectorName = 'committee-stream-v1'): boolean {
    const filter = publicOnly ? " AND visibility IN ('public','system')" : '';
    const row = this.stmt(`SELECT 1 FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter} AND (first_stream_seq>? OR (first_stream_seq=? AND id>?)) ORDER BY first_stream_seq,id LIMIT 1`).get(runId, projectorName, after.firstStreamSeq, after.firstStreamSeq, after.id);
    return row !== undefined;
  }
  /** §revision 2.0 D: fetch one moment by its (run, id) under the ACTIVE
   * generation — used to materialize the anchor of a historical page. */
  momentAt(runId: string, cursor: MomentCursor, projectorName = 'committee-stream-v1'): StreamMoment | undefined {
    const row = this.db.prepare("SELECT * FROM stream_moments WHERE id=? AND run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)").get(cursor.id, runId, projectorName) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : undefined;
  }
  /** §revision 2.0 D: persisted step→moment lookup — the FIRST stream moment
   * of the committed step. The step_boundary moment sorts at the step's
   * first event, so it IS the step's first moment; the join on the step id
   * resolves the seq without scanning all moments or parsing metadata. */
  anchorForStep(runId: string, stepSeq: number, projectorName = 'committee-stream-v1'): MomentCursor | undefined {
    const row = this.db.prepare(`
      SELECT m.first_stream_seq AS firstStreamSeq, m.id AS id
      FROM stream_moments m
      JOIN resolution_steps s ON s.id = m.committed_step_id
      WHERE m.run_id=? AND m.projector_name=? AND m.projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=m.run_id AND projector_name=m.projector_name),0)
        AND m.kind='step_boundary' AND s.step_seq=?
      ORDER BY m.first_stream_seq, m.id LIMIT 1
    `).get(runId, projectorName, stepSeq) as { firstStreamSeq: number; id: string } | undefined;
    return row !== undefined ? { firstStreamSeq: row.firstStreamSeq, id: row.id } : undefined;
  }
  /** §revision 2.0 D: the historical ANCHOR page — the page whose NEWEST
   * moment is `anchor`: the `limit-1` moments immediately before it plus the
   * anchor itself. The before-set of an immutable cursor never shifts, so
   * the page is stable even while newer moments append. */
  listEndingAt(runId: string, anchor: MomentCursor, limit: number, publicOnly = false, projectorName = 'committee-stream-v1'): StreamMoment[] {
    const before = this.listBefore(runId, anchor, Math.max(0, limit - 1), publicOnly, projectorName);
    const anchorMoment = this.momentAt(runId, anchor, projectorName);
    return anchorMoment !== undefined ? [...before, anchorMoment] : before;
  }
  countForRun(runId: string, publicOnly = false, projectorName = 'committee-stream-v1'): number {
    const filter = publicOnly ? " AND visibility IN ('public','system')" : '';
    return (this.stmt(`SELECT COUNT(*) AS n FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=COALESCE((SELECT active_generation FROM stream_projection_state WHERE run_id=stream_moments.run_id AND projector_name=stream_moments.projector_name),0)${filter}`).get(runId, projectorName) as { n: number }).n;
  }
  deleteForRun(runId: string, projectorName = 'committee-stream-v1'): void {
    this.db.prepare('DELETE FROM stream_moments WHERE run_id=? AND projector_name=?').run(runId, projectorName);
  }
  getProjectionState(runId: string, projectorName: string): { projectionVersion: number; lastStreamSeq: number; projectionGeneration: number; activeGeneration: number; rebuildInProgress: boolean; rebuildOwner: string | null; rebuildLeaseExpiresAt: string | null; activeBranchId: string | null; lineageHash: string } | undefined {
    const row = this.db.prepare('SELECT projection_version,last_stream_seq,projection_generation,active_generation,rebuild_in_progress,rebuild_owner,rebuild_lease_expires_at,active_branch_id,lineage_hash FROM stream_projection_state WHERE run_id=? AND projector_name=?').get(runId, projectorName) as { projection_version: number; last_stream_seq: number; projection_generation: number; active_generation: number; rebuild_in_progress: number; rebuild_owner: string | null; rebuild_lease_expires_at: string | null; active_branch_id: string | null; lineage_hash: string } | undefined;
    return row ? { projectionVersion: row.projection_version, lastStreamSeq: row.last_stream_seq, projectionGeneration: row.projection_generation, activeGeneration: row.active_generation, rebuildInProgress: row.rebuild_in_progress === 1, rebuildOwner: row.rebuild_owner, rebuildLeaseExpiresAt: row.rebuild_lease_expires_at, activeBranchId: row.active_branch_id, lineageHash: row.lineage_hash } : undefined;
  }
  /** §10.7: transactionally claim the per-run rebuild lease AND allocate the
   * next projection generation in one statement; false if another rebuild
   * holds the lease (a competing claim never advances the generation). */
  claimRebuild(runId: string, projectorName: string, leaseMs = 60_000): string | undefined {
    this.db.prepare('INSERT INTO stream_projection_state(run_id,projector_name,projection_version,last_stream_seq,projection_generation,rebuild_in_progress,updated_at) VALUES(?,?,0,0,0,0,?) ON CONFLICT(run_id,projector_name) DO NOTHING').run(runId, projectorName, new Date().toISOString());
    const owner = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + leaseMs).toISOString();
    const claimed = this.db.prepare('UPDATE stream_projection_state SET rebuild_in_progress=1,rebuild_owner=?,rebuild_lease_expires_at=?,projection_generation=projection_generation+1,updated_at=? WHERE run_id=? AND projector_name=? AND (rebuild_in_progress=0 OR rebuild_lease_expires_at IS NULL OR rebuild_lease_expires_at<=?)').run(owner, expiresAt, now.toISOString(), runId, projectorName, now.toISOString());
    return claimed.changes > 0 ? owner : undefined;
  }
  abortRebuild(runId: string, projectorName: string, owner: string): boolean {
    const state = this.db.prepare('SELECT projection_generation FROM stream_projection_state WHERE run_id=? AND projector_name=? AND rebuild_in_progress=1 AND rebuild_owner=?').get(runId, projectorName, owner) as { projection_generation: number } | undefined;
    if (state === undefined) return false;
    this.db.prepare('DELETE FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation=?').run(runId, projectorName, state.projection_generation);
    const released = this.db.prepare('UPDATE stream_projection_state SET rebuild_in_progress=0,rebuild_owner=NULL,rebuild_lease_expires_at=NULL,updated_at=? WHERE run_id=? AND projector_name=? AND rebuild_owner=?').run(new Date().toISOString(), runId, projectorName, owner);
    return released.changes > 0;
  }
  renewRebuild(runId: string, projectorName: string, owner: string, leaseMs = 60_000): boolean {
    const now = new Date();
    const renewed = this.db.prepare('UPDATE stream_projection_state SET rebuild_lease_expires_at=?,updated_at=? WHERE run_id=? AND projector_name=? AND rebuild_in_progress=1 AND rebuild_owner=?').run(new Date(now.getTime() + leaseMs).toISOString(), now.toISOString(), runId, projectorName, owner);
    return renewed.changes > 0;
  }
  isRebuilding(runId: string, projectorName: string): boolean {
    const row = this.db.prepare('SELECT rebuild_in_progress FROM stream_projection_state WHERE run_id=? AND projector_name=?').get(runId, projectorName) as { rebuild_in_progress: number } | undefined;
    return row?.rebuild_in_progress === 1;
  }
  /** §corrective S1: monotonic/CAS state advancement — the offset only ever
   * moves FORWARD. Concurrent syncTo/applyForSse from multiple processes can
   * race a lagging writer; a regressed offset would make a later reader
   * re-apply (idempotent) events and, worse, could re-anchor a gap. */
  setProjectionState(runId: string, projectorName: string, projectionVersion: number, lastStreamSeq: number): void {
    this.db.prepare('INSERT INTO stream_projection_state(run_id,projector_name,projection_version,last_stream_seq,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(run_id,projector_name) DO UPDATE SET projection_version=excluded.projection_version,last_stream_seq=excluded.last_stream_seq,updated_at=excluded.updated_at WHERE excluded.last_stream_seq > stream_projection_state.last_stream_seq')
      .run(runId, projectorName, projectionVersion, lastStreamSeq, new Date().toISOString());
  }
  /** Unconditional offset write — REBUILD/RESET ONLY (the claim lease in
   * claimRebuild already fenced competing writers). The CAS in
   * setProjectionState would refuse the reset to 0, so the rebuild path
   * must be able to re-anchor explicitly. */
  resetProjectionState(runId: string, projectorName: string, projectionVersion: number, lastStreamSeq: number): void {
    this.db.prepare('INSERT INTO stream_projection_state(run_id,projector_name,projection_version,last_stream_seq,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(run_id,projector_name) DO UPDATE SET projection_version=excluded.projection_version,last_stream_seq=excluded.last_stream_seq,updated_at=excluded.updated_at')
      .run(runId, projectorName, projectionVersion, lastStreamSeq, new Date().toISOString());
  }

  /** §timeline-064 Task 4 (§6.4): stamp the active lineage (branch + hash)
   * on the projection state. No-op when unchanged, so ordinary syncs never
   * write. */
  setProjectionLineage(runId: string, projectorName: string, activeBranchId: string | null, lineageHash: string): void {
    this.db.prepare('UPDATE stream_projection_state SET active_branch_id=?, lineage_hash=? WHERE run_id=? AND projector_name=? AND (active_branch_id IS NOT ? OR lineage_hash IS NOT ?)')
      .run(activeBranchId, lineageHash, runId, projectorName, activeBranchId, lineageHash);
  }
  /** §9.3: the shadow-rebuild FLIP — one atomic statement makes the next
   * generation the readable one: active_generation := projection_generation
   * (already bumped by the claim), version/tail anchored, lease released.
   * Refused (false) if the lease is not held. */
  flipProjection(runId: string, projectorName: string, projectionVersion: number, lastStreamSeq: number, owner: string, activeBranchId: string | null, lineageHash: string): boolean {
    const flipped = this.db.prepare('UPDATE stream_projection_state SET active_generation=projection_generation,projection_version=?,last_stream_seq=?,active_branch_id=?,lineage_hash=?,rebuild_in_progress=0,rebuild_owner=NULL,rebuild_lease_expires_at=NULL,updated_at=? WHERE run_id=? AND projector_name=? AND rebuild_in_progress=1 AND rebuild_owner=?')
      .run(projectionVersion, lastStreamSeq, activeBranchId, lineageHash, new Date().toISOString(), runId, projectorName, owner);
    return flipped.changes > 0;
  }
  /** §9.3: bounded cleanup of superseded generations (called after the flip,
   * outside the critical transaction). Returns rows deleted. */
  deleteGenerationBefore(runId: string, projectorName: string, activeGeneration: number, limit: number): number {
    const deleted = this.db.prepare('DELETE FROM stream_moments WHERE run_id=? AND projector_name=? AND projection_generation<? LIMIT ?').run(runId, projectorName, activeGeneration, limit);
    return deleted.changes;
  }
  private mapRow(row: Record<string, unknown>): StreamMoment {
    const optionalFields = (name: string, key: string): { [k: string]: string } => {
      const value = row[name] as string | null;
      return value === null ? {} : { [key]: value };
    };
    return {
      id: row.id as string,
      runId: row.run_id as string,
      firstStreamSeq: row.first_stream_seq as number,
      lastStreamSeq: row.last_stream_seq as number,
      revision: row.revision as number,
      projectionVersion: row.projection_version as number,
      kind: row.kind as StreamMoment['kind'],
      hierarchyLevel: row.hierarchy_level as StreamMoment['hierarchyLevel'],
      visibility: row.visibility as StreamMoment['visibility'],
      ...optionalFields('activity_id', 'activityId'),
      ...optionalFields('step_attempt_id', 'stepAttemptId'),
      ...optionalFields('committed_step_id', 'committedStepId'),
      ...optionalFields('actor_id', 'actorId'),
      status: row.status as StreamMoment['status'],
      title: row.title as string,
      ...optionalFields('summary', 'summary'),
      metadata: JSON.parse(row.metadata_json as string) as Record<string, unknown>,
      startedAt: row.started_at as string,
      ...optionalFields('completed_at', 'completedAt'),
    };
  }
}

export class SqliteDocumentRepository implements DocumentRepository, DocumentOperationRepository {
  private readonly cache: StatementCache;
  constructor(private readonly db: Sqlite) { this.cache = new StatementCache(db); }
  /** §audit PERF-03: projected revision columns (rowToRevisionView reads
   * exactly these — never SELECT * / r.* on the hot revision path). */
  private static readonly REVISION_COLS = 'id,document_id,revision,parent_revision,content_json,content_hash,settlement_cycle,committed_step_id,created_at';
  private static readonly ALIASED_REVISION_COLS = 'r.id,r.document_id,r.revision,r.parent_revision,r.content_json,r.content_hash,r.settlement_cycle,r.committed_step_id,r.created_at';

  /** v2 Task 1 (§3): reserve the next durable revision number for a
   * document. The sequence row is bootstrapped from persisted revision
   * history only when absent (INSERT OR IGNORE); the reservation itself is
   * an atomic UPDATE..RETURNING — never MAX(revision)+1 inline, never
   * derived from a branch head. Both statements run in ONE transaction.
   * A reservation may be lost when the attempt fails; it is never reused. */
  reserveDocumentRevision(documentId: string): number {
    return this.db.transaction(() => {
      this.db.prepare(`INSERT OR IGNORE INTO document_revision_sequences(document_id, next_revision)
        SELECT ?, COALESCE((SELECT MAX(revision) + 1 FROM committee_document_revisions WHERE document_id=?), 0)`)
        .run(documentId, documentId);
      const row = this.db.prepare('UPDATE document_revision_sequences SET next_revision = next_revision + 1 WHERE document_id=? RETURNING next_revision - 1 AS revision')
        .get(documentId) as { revision: number } | undefined;
      if (row === undefined) throw new Error(`No document ${documentId} for revision reservation.`);
      return row.revision;
    })();
  }

  /** v2 Task 2: ONE authoritative live document-head read. Presence is
   * proven by the head row's own identity column (a LEFT JOIN yields NULL,
   * not undefined). Title/topic resolve from the head revision's immutable
   * content, so they are branch-correct without duplicating content state. */
  private headOnBranch(runId: string, branchId: string, documentId: string): DocumentBranchHeadView | undefined {
    const row = this.db.prepare(`SELECT h.run_id AS run_id, h.branch_id AS branch_id, h.document_id AS h_document_id,
        h.status AS status, h.edit_mode AS edit_mode, h.assigned_symbol AS assigned_symbol,
        h.current_revision AS current_revision, h.submitted_revision AS submitted_revision,
        h.submitted_content_hash AS submitted_content_hash, h.submitted_step_id AS submitted_step_id,
        h.reviewed_step_id AS reviewed_step_id, h.approved_step_id AS approved_step_id,
        h.rejection_code AS rejection_code, h.rejection_summary AS rejection_summary, h.updated_at AS updated_at,
        r.content_json AS content_json
      FROM committee_document_branch_heads h
      LEFT JOIN committee_document_revisions r ON r.document_id = h.document_id AND r.revision = h.current_revision
      WHERE h.run_id=? AND h.branch_id=? AND h.document_id=?`).get(runId, branchId, documentId) as Record<string, unknown> | undefined;
    if (row === undefined || row.h_document_id === null || row.h_document_id === undefined) return undefined;
    const content = JSON.parse(String(row.content_json ?? '{}')) as { title?: string; topic?: string };
    return {
      runId: String(row.run_id),
      branchId: String(row.branch_id),
      documentId: String(row.h_document_id),
      status: String(row.status) as DocumentBranchHeadView['status'],
      editMode: String(row.edit_mode) as DocumentBranchHeadView['editMode'],
      title: content.title ?? '',
      topic: content.topic ?? '',
      currentRevision: Number(row.current_revision),
      submittedRevision: row.submitted_revision === null ? null : Number(row.submitted_revision),
      submittedContentHash: row.submitted_content_hash === null ? null : String(row.submitted_content_hash),
      submittedStepId: row.submitted_step_id === null ? null : String(row.submitted_step_id),
      reviewedStepId: row.reviewed_step_id === null ? null : String(row.reviewed_step_id),
      approvedStepId: row.approved_step_id === null ? null : String(row.approved_step_id),
      rejectionCode: row.rejection_code === null ? null : String(row.rejection_code),
      rejectionSummary: row.rejection_summary === null ? null : String(row.rejection_summary),
      assignedSymbol: row.assigned_symbol === null ? null : String(row.assigned_symbol),
      updatedAt: String(row.updated_at),
    };
  }

  activeDocumentHead(runId: string, documentId: string): DocumentBranchHeadView | undefined {
    const active = this.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(runId) as { branchId: string } | undefined;
    if (active === undefined) return undefined;
    return this.headOnBranch(runId, active.branchId, documentId);
  }

  documentHeadOnBranch(runId: string, branchId: string, documentId: string): DocumentBranchHeadView | undefined {
    return this.headOnBranch(runId, branchId, documentId);
  }

  activeDocumentRoleDelegateIds(runId: string, documentId: string, role: 'sponsor' | 'signatory'): string[] {
    const rows = this.db.prepare(`SELECT r.delegate_id AS delegateId
      FROM committee_document_branch_roles r
      JOIN runs u ON u.id = r.run_id AND u.active_branch_id = r.branch_id
      WHERE r.run_id=? AND r.document_id=? AND r.role=?
      ORDER BY r.created_at, r.delegate_id`).all(runId, documentId, role) as Array<{ delegateId: string }>;
    return rows.map((row) => row.delegateId);
  }

  /** §timeline-062 (§6.5): document existence is branch-owned — a document
   * is visible iff its creation step lies on the run's visible lineage.
   * Documents created only in abandoned future never appear on the active
   * branch (their rows are preserved for audit, never deleted).
   * §timeline-064 Task 3: live semantics (status/edit_mode/head revision)
   * come from the ACTIVE branch's head row via LEFT JOIN — never from the
   * run-global mirror columns. */
  get(runId: string, documentId: string): CommitteeDocumentView | undefined {
    const lineage = visibleLineageOf(this.db, runId);
    if (lineage.length === 0) {
      const row = this.db.prepare(`SELECT d.*, s.step_seq AS created_step_seq, h.document_id AS h_document_id, h.status AS h_status, h.edit_mode AS h_edit_mode, h.current_revision AS h_current_revision, h.submitted_revision AS h_submitted_revision, h.submitted_content_hash AS h_submitted_content_hash, h.submitted_step_id AS h_submitted_step_id, h.reviewed_step_id AS h_reviewed_step_id, h.approved_step_id AS h_approved_step_id, h.rejection_code AS h_rejection_code, h.rejection_summary AS h_rejection_summary, h.assigned_symbol AS h_assigned_symbol, h.updated_at AS h_updated_at
        FROM committee_documents d LEFT JOIN resolution_steps s ON s.id = d.created_step_id LEFT JOIN committee_document_branch_heads h ON h.run_id=d.run_id AND h.document_id=d.id AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=d.run_id)
        WHERE d.run_id=? AND d.id=?`).get(runId, documentId) as Record<string, unknown> | undefined;
      return row ? rowToDocumentView(row) : undefined;
    }
    const pred = visibleLineagePredicate('s', lineage);
    const row = this.db.prepare(`SELECT d.*, s.step_seq AS created_step_seq, h.document_id AS h_document_id, h.status AS h_status, h.edit_mode AS h_edit_mode, h.current_revision AS h_current_revision, h.submitted_revision AS h_submitted_revision, h.submitted_content_hash AS h_submitted_content_hash, h.submitted_step_id AS h_submitted_step_id, h.reviewed_step_id AS h_reviewed_step_id, h.approved_step_id AS h_approved_step_id, h.rejection_code AS h_rejection_code, h.rejection_summary AS h_rejection_summary, h.assigned_symbol AS h_assigned_symbol, h.updated_at AS h_updated_at
      FROM committee_documents d JOIN resolution_steps s ON s.id = d.created_step_id LEFT JOIN committee_document_branch_heads h ON h.run_id=d.run_id AND h.document_id=d.id AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=d.run_id)
      WHERE d.run_id=? AND d.id=? AND (d.created_step_id IS NULL OR ${pred.sql})`).get(runId, documentId, ...pred.params) as Record<string, unknown> | undefined;
    return row ? rowToDocumentView(row) : undefined;
  }

  /** Branch-aware document head: the newest revision whose committing step
   * lies on the run's visible lineage — abandoned-future revisions can never
   * become the active branch's head by having the highest revision number. */
  currentRevision(runId: string, documentId: string): CommitteeDocumentRevisionView {
    if (!this.get(runId, documentId)) throw new Error(`Document ${documentId} not found in run ${runId}`);
    const lineage = visibleLineageOf(this.db, runId);
    const row = lineage.length === 0
      ? this.db.prepare(`SELECT ${SqliteDocumentRepository.REVISION_COLS} FROM committee_document_revisions WHERE document_id=? ORDER BY revision DESC LIMIT 1`).get(documentId) as Record<string, unknown> | undefined
      : (() => { const pred = visibleLineagePredicate('s', lineage); return this.db.prepare(`SELECT ${SqliteDocumentRepository.ALIASED_REVISION_COLS} FROM committee_document_revisions r JOIN resolution_steps s ON s.id = r.committed_step_id WHERE r.document_id=? AND (r.committed_step_id IS NULL OR ${pred.sql}) ORDER BY r.revision DESC LIMIT 1`).get(documentId, ...pred.params) as Record<string, unknown> | undefined; })();
    if (!row) throw new Error(`Document ${documentId} has no revision rows.`);
    return rowToRevisionView(row);
  }

  listVisible(input: DocumentVisibilityQuery): CommitteeDocumentView[] {
    const lineage = visibleLineageOf(this.db, input.runId);
    const pred = lineage.length === 0 ? null : visibleLineagePredicate('s', lineage);
    const headJoin = `LEFT JOIN committee_document_branch_heads h ON h.run_id=d.run_id AND h.document_id=d.id AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=d.run_id)`;
    const headCols = `, h.document_id AS h_document_id, h.status AS h_status, h.edit_mode AS h_edit_mode, h.current_revision AS h_current_revision, h.submitted_revision AS h_submitted_revision, h.submitted_content_hash AS h_submitted_content_hash, h.submitted_step_id AS h_submitted_step_id, h.reviewed_step_id AS h_reviewed_step_id, h.approved_step_id AS h_approved_step_id, h.rejection_code AS h_rejection_code, h.rejection_summary AS h_rejection_summary, h.assigned_symbol AS h_assigned_symbol, h.updated_at AS h_updated_at`;
    const base = pred
      ? { sql: `SELECT d.*, s.step_seq AS created_step_seq${headCols} FROM committee_documents d JOIN resolution_steps s ON s.id = d.created_step_id ${headJoin} WHERE d.run_id=? AND (d.created_step_id IS NULL OR ${pred.sql}) ORDER BY d.created_at, d.id`, params: pred.params }
      : { sql: `SELECT d.*, s.step_seq AS created_step_seq${headCols} FROM committee_documents d LEFT JOIN resolution_steps s ON s.id = d.created_step_id ${headJoin} WHERE d.run_id=? ORDER BY d.created_at, d.id`, params: [] as Array<string | number> };
    const rows = this.db.prepare(base.sql).all(input.runId, ...base.params) as Record<string, unknown>[];
    return rows.map(rowToDocumentView).filter((document) => {
      if (input.operator) return true;
      // §audit PRIV-01: committee scope = participants + operator, never a
      // public spectator; private scope = owner/creator (+ operator).
      if (document.visibilityScope === 'public') return true;
      if (document.visibilityScope === 'committee') return input.viewerDelegateId !== null;
      if (input.viewerDelegateId === null) return false;
      return document.ownerDelegateId === input.viewerDelegateId || document.createdByDelegateId === input.viewerDelegateId;
    });
  }

  /** Audit projection: every document of the run, all branches (§timeline-062
   * §6.7 — audit/history views inspect all branches; never overload the
   * active projection with hidden filtering). The legacy mirror columns are
   * the correct AUDIT read here (v2 §19 classification: audit/history). */
  listAll(runId: string): CommitteeDocumentView[] {
    const rows = this.db.prepare('SELECT d.*, s.step_seq AS created_step_seq FROM committee_documents d LEFT JOIN resolution_steps s ON s.id = d.created_step_id WHERE d.run_id=? ORDER BY d.created_at, d.id').all(runId) as Array<Record<string, unknown>>;
    return rows.map(rowToAuditDocumentView);
  }

  insertOperations(input: PendingDocumentOperationResult[]): void {
    const insert = this.db.prepare(
      'INSERT INTO committee_document_operations(id,run_id,document_id,room_id,batch_id,author_delegate_id,controller_type,base_document_revision,operation_type,target_id,expected_target_revision,operation_json,operation_hash,status,rejection_code,step_attempt_id,activity_id,invocation_id,committed_revision,committed_step_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    const timestamp = new Date().toISOString();
    for (const row of input) {
      insert.run(
        row.id, row.runId, row.documentId, row.roomId, row.batchId, row.authorDelegateId, row.controllerType,
        row.baseDocumentRevision, row.operation.type, operationTargetOf(row.operation), expectedTargetRevisionOf(row.operation),
        JSON.stringify(row.operation), row.operationHash, row.status, row.rejectionCode,
        row.stepAttemptId, row.activityId, row.invocationId, row.committedRevision, row.committedStepId,
        row.recordState, timestamp,
      );
    }
  }

  /** Deterministic batch ordinal: count of distinct batches for the run. */
  countBatches(runId: string): number {
    const row = this.db.prepare('SELECT COUNT(DISTINCT batch_id) AS n FROM committee_document_operations WHERE run_id=?').get(runId) as { n: number };
    return row.n;
  }

  /** v2 Task 8 (§10.5): batch count scoped to ONE attempt — the ordinal is
   * deterministic per attempt (replay produces the same batch id) and
   * collision-free across attempts (attempt ids are unique). */
  countBatchesForAttempt(runId: string, attemptId: string): number {
    const row = this.db.prepare('SELECT COUNT(DISTINCT batch_id) AS n FROM committee_document_operations WHERE run_id=? AND step_attempt_id=?').get(runId, attemptId) as { n: number };
    return row.n;
  }

  /** Every revision of a document, oldest first — the ACTIVE branch's
   * revision history (§timeline-062 §6.5: abandoned-future revisions are
   * excluded; the audit projection is `listAll`-style raw queries). */
  listRevisions(runId: string, documentId: string): CommitteeDocumentRevisionView[] {
    if (!this.get(runId, documentId)) throw new Error(`Document ${documentId} not found in run ${runId}`);
    const lineage = visibleLineageOf(this.db, runId);
    const rows = lineage.length === 0
      ? this.db.prepare(`SELECT ${SqliteDocumentRepository.REVISION_COLS} FROM committee_document_revisions WHERE document_id=? ORDER BY revision`).all(documentId) as Array<Record<string, unknown>>
      : (() => { const pred = visibleLineagePredicate('s', lineage); return this.db.prepare(`SELECT ${SqliteDocumentRepository.ALIASED_REVISION_COLS} FROM committee_document_revisions r JOIN resolution_steps s ON s.id = r.committed_step_id WHERE r.document_id=? AND (r.committed_step_id IS NULL OR ${pred.sql}) ORDER BY r.revision`).all(documentId, ...pred.params) as Array<Record<string, unknown>>; })();
    return rows.map(rowToRevisionView);
  }

  /** One revision by number (undefined when absent) — active branch only. */
  getRevision(runId: string, documentId: string, revision: number): CommitteeDocumentRevisionView | undefined {
    if (!this.get(runId, documentId)) throw new Error(`Document ${documentId} not found in run ${runId}`);
    const lineage = visibleLineageOf(this.db, runId);
    const row = lineage.length === 0
      ? this.db.prepare(`SELECT ${SqliteDocumentRepository.REVISION_COLS} FROM committee_document_revisions WHERE document_id=? AND revision=?`).get(documentId, revision) as Record<string, unknown> | undefined
      : (() => { const pred = visibleLineagePredicate('s', lineage); return this.db.prepare(`SELECT ${SqliteDocumentRepository.ALIASED_REVISION_COLS} FROM committee_document_revisions r JOIN resolution_steps s ON s.id = r.committed_step_id WHERE r.document_id=? AND r.revision=? AND (r.committed_step_id IS NULL OR ${pred.sql})`).get(documentId, revision, ...pred.params) as Record<string, unknown> | undefined; })();
    return row ? rowToRevisionView(row) : undefined;
  }

  /** Accepted, committed operation provenance for the read-only document
   * contribution ledger. One row remains attributable to one delegate. */
  listContributions(runId: string, documentId: string): DocumentContributionView[] {
    if (!this.get(runId, documentId)) throw new Error(`Document ${documentId} not found in run ${runId}`);
    const rows = this.db.prepare(`
      SELECT id,document_id,author_delegate_id,operation_type,target_id,committed_revision,created_at
      FROM committee_document_operations
      WHERE run_id=? AND document_id=? AND record_state='committed' AND status='committed'
      ORDER BY committed_revision,created_at,id
    `).all(runId, documentId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      operationId: String(row.id),
      documentId: String(row.document_id),
      authorDelegateId: String(row.author_delegate_id),
      operationType: String(row.operation_type),
      targetId: row.target_id === null ? null : String(row.target_id),
      committedRevision: row.committed_revision === null ? null : Number(row.committed_revision),
      createdAt: String(row.created_at),
    }));
  }

  listOpenConflicts(runId: string, documentId: string): DocumentConflict[];
  listOpenConflicts(runId: string, documentIds: string[]): DocumentConflict[];
  listOpenConflicts(runId: string, documentIdOrIds: string | string[]): DocumentConflict[] {
    // v2 Task 4 (§6.7): committee_document_conflicts are BRANCH-SENSITIVE —
    // each conflict is opened/resolved by committed steps (opened_step_id /
    // resolved_step_id). Live reads scope to the ACTIVE LINEAGE: a conflict
    // opened only in abandoned future must never raise the settlement cycle
    // or block the active branch. Legacy NULL-attributed conflicts (pre
    // branch stamping) stay globally visible as compatibility.
    // committee_document_locks: AUDIT-ONLY (export allowlist) — no live
    // mutation eligibility reads them, so no branch scoping is required.
    const lineage = visibleLineageOf(this.db, runId);
    const scopeClause = lineage.length === 0
      ? ''
      : `AND (c.opened_step_id IS NULL OR EXISTS (SELECT 1 FROM resolution_steps s WHERE s.id = c.opened_step_id AND ${visibleLineagePredicate('s', lineage).sql}))`;
    if (Array.isArray(documentIdOrIds)) {
      if (documentIdOrIds.length === 0) return [];
      const placeholders = documentIdOrIds.map(() => '?').join(',');
      const rows = this.db.prepare(`SELECT c.* FROM committee_document_conflicts c WHERE c.run_id=? AND c.document_id IN (${placeholders}) AND c.status IN ('open','awaiting_sponsor_resolution') ${scopeClause} ORDER BY c.cycle`).all(runId, ...documentIdOrIds, ...(lineage.length === 0 ? [] : visibleLineagePredicate('s', lineage).params)) as Array<Record<string, unknown>>;
      return rows.map(rowToConflict);
    }
    const rows = this.db.prepare(`SELECT c.* FROM committee_document_conflicts c WHERE c.run_id=? AND c.document_id=? AND c.status IN ('open','awaiting_sponsor_resolution') ${scopeClause} ORDER BY c.cycle`).all(runId, documentIdOrIds, ...(lineage.length === 0 ? [] : visibleLineagePredicate('s', lineage).params)) as Array<Record<string, unknown>>;
    return rows.map(rowToConflict);
  }

  hasResolvedDuplicate(documentId: string, delegateId: string, operationHash: string, baseRevision: number): boolean {
    // A resolved duplicate is a COMMITTED, ACCEPTED operation row for the
    // same (document, delegate, operation hash, base revision): record_state
    // committed (not a staged row) AND status 'committed' (the accepted
    // outcome — rejected/withdrawn rulings are authoritative but never
    // suppress a later identical proposal).
    const row = this.db.prepare("SELECT 1 FROM committee_document_operations WHERE document_id=? AND author_delegate_id=? AND operation_hash=? AND base_document_revision=? AND record_state='committed' AND status='committed' LIMIT 1").get(documentId, delegateId, operationHash, baseRevision);
    return row !== undefined;
  }

  listApprovedDraftResolutionIds(runId: string): string[] {
    // v2 Task 4 (§6.2): eligibility reads ACTIVE BRANCH HEADS, never the
    // mirror. Existence is active-lineage-valid: the creation step must lie
    // on the visible lineage (or be a legacy NULL-attributed creation).
    const lineage = visibleLineageOf(this.db, runId);
    const pred = lineage.length === 0 ? null : visibleLineagePredicate('s', lineage);
    const lineageClause = pred ? `AND (d.created_step_id IS NULL OR ${pred.sql})` : '';
    const rows = this.db.prepare(`
      SELECT d.id
      FROM committee_documents d
      JOIN committee_document_branch_heads h
        ON h.run_id = d.run_id
       AND h.document_id = d.id
       AND h.branch_id = (SELECT active_branch_id FROM runs WHERE id = d.run_id)
      LEFT JOIN resolution_steps s ON s.id = d.created_step_id
      WHERE d.run_id = ?
        AND d.document_type = 'draft_resolution'
        AND h.status = 'approved'
        AND h.edit_mode = 'frozen'
        AND h.submitted_revision IS NOT NULL
        AND h.submitted_content_hash IS NOT NULL
        AND h.approved_step_id IS NOT NULL
        ${lineageClause}
      ORDER BY d.id
    `).all(runId, ...(pred ? pred.params : [])) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  roleDelegateIds(runId: string, documentId: string, role: 'sponsor' | 'signatory'): string[] {
    // v2 Task 4 (§6.3): live role queries read ACTIVE BRANCH ROLES; the
    // legacy committee_document_roles table is a compatibility mirror and
    // an audit-only history. Global role history lives in
    // auditRoleDelegateIds.
    const rows = this.db.prepare(`
      SELECT r.delegate_id AS delegate_id
      FROM committee_document_branch_roles r
      JOIN run_delegates delegates ON delegates.id = r.delegate_id AND delegates.run_id = r.run_id
      JOIN runs u ON u.id = r.run_id AND u.active_branch_id = r.branch_id
      WHERE r.run_id = ? AND r.document_id = ? AND r.role = ?
      ORDER BY delegates.roster_position, r.delegate_id
    `).all(runId, documentId, role) as Array<{ delegate_id: string }>;
    return rows.map((row) => row.delegate_id);
  }

  /** v2 Task 4 (§6.3): AUDIT-ONLY global role history across every branch —
   * never used for live mutation eligibility. */
  auditRoleDelegateIds(runId: string, documentId: string, role: 'sponsor' | 'signatory'): string[] {
    const rows = this.db.prepare(`
      SELECT roles.delegate_id
      FROM committee_document_roles roles
      JOIN run_delegates delegates ON delegates.id = roles.delegate_id AND delegates.run_id = ?
      WHERE roles.document_id = ? AND roles.role = ?
      ORDER BY delegates.roster_position, roles.delegate_id
    `).all(runId, documentId, role) as Array<{ delegate_id: string }>;
    return rows.map((row) => row.delegate_id);
  }

  sponsorDelegateIds(runId: string, documentId: string): string[] {
    return this.roleDelegateIds(runId, documentId, 'sponsor');
  }

  /** §audit PERF-04: batched role read for a visible head list — the same
   * active-branch semantics and roster ordering as roleDelegateIds, but ONE
   * query for the whole head set instead of 2 per document. Concrete-class
   * batch helper (the DocumentRepository port is unchanged). */
  roleMapForHeadList(runId: string, documentIds: string[]): Map<string, { sponsors: string[]; signatories: string[] }> {
    const grouped = new Map<string, { sponsors: string[]; signatories: string[] }>();
    for (const id of documentIds) grouped.set(id, { sponsors: [], signatories: [] });
    if (documentIds.length === 0) return grouped;
    const placeholders = documentIds.map(() => '?').join(',');
    const rows = this.cache.stmt(`SELECT r.document_id AS documentId, r.role AS role, r.delegate_id AS delegateId
      FROM committee_document_branch_roles r
      JOIN run_delegates delegates ON delegates.id = r.delegate_id AND delegates.run_id = r.run_id
      JOIN runs u ON u.id = r.run_id AND u.active_branch_id = r.branch_id
      WHERE r.run_id = ? AND r.document_id IN (${placeholders}) AND r.role IN ('sponsor','signatory')
      ORDER BY delegates.roster_position, r.delegate_id`).all(runId, ...documentIds) as Array<{ documentId: string; role: string; delegateId: string }>;
    for (const row of rows) {
      const entry = grouped.get(row.documentId);
      if (!entry) continue;
      if (row.role === 'sponsor') entry.sponsors.push(row.delegateId);
      else if (row.role === 'signatory') entry.signatories.push(row.delegateId);
    }
    return grouped;
  }

  /** §audit PERF-04: batched approved-draft heads for the motion-intent
   * window — active-branch head revision + title content in ONE query for
   * the eligible id set (created_at order, matching the former listAll
   * scan). Falls back per document to currentRevision when the head's
   * content row is absent, exactly as the former per-document loop did.
   * Concrete-class batch helper (the DocumentRepository port is unchanged). */
  approvedDraftHeads(runId: string, documentIds: string[]): Array<{ id: string; title: string; revision: number }> {
    if (documentIds.length === 0) return [];
    const placeholders = documentIds.map(() => '?').join(',');
    const rows = this.cache.stmt(`SELECT d.id AS id, h.current_revision AS rev, r.content_json AS contentJson
      FROM committee_documents d
      JOIN committee_document_branch_heads h ON h.run_id = d.run_id AND h.document_id = d.id AND h.branch_id = (SELECT active_branch_id FROM runs WHERE id = d.run_id)
      LEFT JOIN committee_document_revisions r ON r.document_id = d.id AND r.revision = h.current_revision
      WHERE d.run_id = ? AND d.id IN (${placeholders})
      ORDER BY d.created_at, d.id`).all(runId, ...documentIds) as Array<{ id: string; rev: number; contentJson: string | null }>;
    return rows.map((row) => {
      let title = row.id;
      let revision = Number(row.rev);
      try {
        if (row.contentJson !== null) {
          const content = JSON.parse(row.contentJson) as { title?: unknown };
          if (typeof content.title === 'string' && content.title) title = content.title;
        } else {
          const head = this.currentRevision(runId, row.id);
          revision = head.revision;
          title = head.content.title || row.id;
        }
      } catch { revision = 0; }
      return { id: row.id, title, revision };
    });
  }
}

function operationTargetOf(operation: { type: string; clauseId?: string; subclauseId?: string }): string | null {
  if (operation.type === 'set_title') return 'title';
  if (operation.type === 'comment') return null;
  return operation.clauseId ?? operation.subclauseId ?? null;
}

function expectedTargetRevisionOf(operation: { type: string; expectedClauseRevision?: number; expectedSubclauseRevision?: number }): number | null {
  return operation.expectedClauseRevision ?? operation.expectedSubclauseRevision ?? null;
}

/** §timeline-064 Task 3: active-branch document reads overlay the branch
 * head onto the identity row — status/edit_mode/current_revision/… are
 * BRANCH state; the legacy committee_documents columns are a compatibility
 * mirror. */
function rowToAuditDocumentView(row: Record<string, unknown>): CommitteeDocumentView {
  // AUDIT-ONLY (v2 §19: audit/history): every branch, best-effort head
  // overlay, legacy mirror fallback — never used for live mutation/eligibility.
  const head = row.h_document_id === null || row.h_document_id === undefined ? null : row;
  const pick = <T>(hKey: string, mKey: string): T => (head ? (head[hKey] as T) : (row[mKey] as T));
  return {
    id: String(row.id),
    runId: String(row.run_id),
    documentType: String(row.document_type) as CommitteeDocumentView['documentType'],
    status: String(pick('h_status', 'status')) as CommitteeDocumentView['status'],
    editMode: String(pick('h_edit_mode', 'edit_mode')) as CommitteeDocumentView['editMode'],
    ownerDelegateId: row.owner_delegate_id === null ? null : String(row.owner_delegate_id),
    primaryRoomId: row.primary_room_id === null ? null : String(row.primary_room_id),
    currentRevision: Number(pick('h_current_revision', 'current_revision')),
    submittedRevision: pick('h_submitted_revision', 'submitted_revision') === null ? null : Number(pick('h_submitted_revision', 'submitted_revision')),
    submittedContentHash: pick('h_submitted_content_hash', 'submitted_content_hash') === null ? null : String(pick('h_submitted_content_hash', 'submitted_content_hash')),
    createdByDelegateId: String(row.created_by_delegate_id),
    createdStepSeq: Number(row.created_step_seq),
    createdAt: String(row.created_at),
    updatedAt: String(pick('h_updated_at', 'updated_at')),
    visibilityScope: String(row.visibility_scope) as CommitteeDocumentView['visibilityScope'],
    workflowKind: String(row.workflow_kind) as CommitteeDocumentView['workflowKind'],
    rejectionCode: pick('h_rejection_code', 'rejection_code') === null ? null : String(pick('h_rejection_code', 'rejection_code')),
    rejectionSummary: pick('h_rejection_summary', 'rejection_summary') === null ? null : String(pick('h_rejection_summary', 'rejection_summary')),
    assignedSymbol: pick('h_assigned_symbol', 'assigned_symbol') === null ? null : String(pick('h_assigned_symbol', 'assigned_symbol')),
    submittedStepId: pick('h_submitted_step_id', 'submitted_step_id') === null ? null : String(pick('h_submitted_step_id', 'submitted_step_id')),
    reviewedStepId: pick('h_reviewed_step_id', 'reviewed_step_id') === null ? null : String(pick('h_reviewed_step_id', 'reviewed_step_id')),
    approvedStepId: pick('h_approved_step_id', 'approved_step_id') === null ? null : String(pick('h_approved_step_id', 'approved_step_id')),
  };
}

function rowToDocumentView(row: Record<string, unknown>): CommitteeDocumentView {
  // v2 Task 4: presence is proven by the head row's OWN identity column (a
  // LEFT JOIN yields NULL, not undefined). A document with no provable
  // active-branch head is NOT served as live state — the legacy mirror
  // columns are a compatibility cache and never become the live view.
  const head = row.h_document_id === null || row.h_document_id === undefined ? null : row;
  if (head === null) throw new Error(`Document ${String(row.id)} has no branch head on the active branch; live read refused.`);
  return {
    id: String(row.id),
    runId: String(row.run_id),
    documentType: String(row.document_type) as CommitteeDocumentView['documentType'],
    status: String(head.h_status) as CommitteeDocumentView['status'],
    editMode: String(head.h_edit_mode) as CommitteeDocumentView['editMode'],
    ownerDelegateId: row.owner_delegate_id === null ? null : String(row.owner_delegate_id),
    primaryRoomId: row.primary_room_id === null ? null : String(row.primary_room_id),
    currentRevision: Number(head.h_current_revision),
    submittedRevision: head.h_submitted_revision === null ? null : Number(head.h_submitted_revision),
    submittedContentHash: head.h_submitted_content_hash === null ? null : String(head.h_submitted_content_hash),
    createdByDelegateId: String(row.created_by_delegate_id),
    createdStepSeq: Number(row.created_step_seq),
    createdAt: String(row.created_at),
    updatedAt: String(head.h_updated_at),
    visibilityScope: String(row.visibility_scope) as CommitteeDocumentView['visibilityScope'],
    workflowKind: String(row.workflow_kind) as CommitteeDocumentView['workflowKind'],
    rejectionCode: head.h_rejection_code === null ? null : String(head.h_rejection_code),
    rejectionSummary: head.h_rejection_summary === null ? null : String(head.h_rejection_summary),
    // v2 Task 4: the remaining mutable branch fields ride the head too —
    // never the mirror.
    assignedSymbol: head.h_assigned_symbol === null ? null : String(head.h_assigned_symbol),
    submittedStepId: head.h_submitted_step_id === null ? null : String(head.h_submitted_step_id),
    reviewedStepId: head.h_reviewed_step_id === null ? null : String(head.h_reviewed_step_id),
    approvedStepId: head.h_approved_step_id === null ? null : String(head.h_approved_step_id),
  };
}

function rowToRevisionView(row: Record<string, unknown>): CommitteeDocumentRevisionView {
  return {
    id: String(row.id),
    documentId: String(row.document_id),
    revision: Number(row.revision),
    parentRevision: row.parent_revision === null ? null : Number(row.parent_revision),
    content: JSON.parse(String(row.content_json)) as CommitteeDocumentRevisionView['content'],
    contentHash: String(row.content_hash),
    settlementCycle: row.settlement_cycle === null ? null : Number(row.settlement_cycle),
    committedStepId: row.committed_step_id === null ? null : String(row.committed_step_id),
    createdAt: String(row.created_at),
  };
}

function rowToConflict(row: Record<string, unknown>): DocumentConflict {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    documentId: String(row.document_id),
    targetId: String(row.target_id),
    baseDocumentRevision: Number(row.base_document_revision),
    competingOperationIds: JSON.parse(String(row.competing_operation_ids_json)) as string[],
    cycle: Number(row.cycle),
    maxCycles: Number(row.max_cycles),
    status: String(row.status) as DocumentConflict['status'],
    resolution: row.resolution_json === null ? null : (JSON.parse(String(row.resolution_json)) as DocumentConflict['resolution']),
  };
}

/** §9.4: deterministic event -> affected-moment mapping, written in the
 * same projection transaction as the moment update. Lets SSE historical
 * replay and live delivery replay resolve the exact moment an event touched
 * without re-running projector mutation logic. */
export class SqliteProjectionEffectRepository {
  constructor(private readonly db: Sqlite) {}

  upsert(runId: string, projectorName: string, projectionVersion: number, streamSeq: number, effectKind: 'none' | 'created' | 'updated', momentId: string | null): void {
    // Idempotent under re-application: the same (run, projector, version,
    // seq) deterministically produces the same effect.
    this.db.prepare('INSERT INTO stream_projection_effects(run_id,projector_name,projection_version,stream_seq,effect_kind,moment_id) VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,projector_name,projection_version,stream_seq) DO UPDATE SET effect_kind=excluded.effect_kind,moment_id=excluded.moment_id')
      .run(runId, projectorName, projectionVersion, streamSeq, effectKind, momentId);
  }

  get(runId: string, projectorName: string, projectionVersion: number, streamSeq: number): { effectKind: 'none' | 'created' | 'updated'; momentId: string | null } | undefined {
    const row = this.db.prepare('SELECT effect_kind AS k,moment_id AS m FROM stream_projection_effects WHERE run_id=? AND projector_name=? AND projection_version=? AND stream_seq=?').get(runId, projectorName, projectionVersion, streamSeq) as { k: string; m: string | null } | undefined;
    return row ? { effectKind: row.k as 'none' | 'created' | 'updated', momentId: row.m } : undefined;
  }

  listAfter(runId: string, projectorName: string, projectionVersion: number, afterStreamSeq: number, limit: number): Array<{ streamSeq: number; effectKind: 'none' | 'created' | 'updated'; momentId: string | null }> {
    return (this.db.prepare('SELECT stream_seq AS s,effect_kind AS k,moment_id AS m FROM stream_projection_effects WHERE run_id=? AND projector_name=? AND projection_version=? AND stream_seq>? ORDER BY stream_seq LIMIT ?').all(runId, projectorName, projectionVersion, afterStreamSeq, limit) as Array<{ s: number; k: string; m: string | null }>)
      .map((row) => ({ streamSeq: row.s, effectKind: row.k as 'none' | 'created' | 'updated', momentId: row.m }));
  }
}

/** Type re-export used by legacy code until it migrates (see index.ts). */
export type { TraceNodeViewType as TraceNodeView };
