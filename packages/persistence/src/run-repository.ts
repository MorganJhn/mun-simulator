/**
 * RunRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: run-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import { createHash } from 'node:crypto';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { now } from './database.js';
import type { DelegateView, ProceduralPhase, RunConfig, RunStatus, RunView } from '../../contracts/src/index.js';
import type { Scenario } from '../../scenario/src/index.js';
import type { ControlRepository } from './control-repository.js';
import { CommandReservationRepository, type CommandReservationLease } from './command-reservation-repository.js';
import type { MemoryRepository } from './memory-repository.js';
import type { Sqlite } from './repositories.js';
import { visibleLineageOf, visibleLineagePredicate } from './visible-lineage.js';
import type { DocumentTemplateRepository } from './document-template-repository.js';
import type { TimelineRepository } from './timeline-repository.js';
import { IdentityRepository } from './identity-repository.js';

export class RunRepository {
  constructor(
    private readonly db: Sqlite,
    private readonly memory: MemoryRepository,
    private readonly control: ControlRepository,
    private readonly documentTemplates: DocumentTemplateRepository,
    private readonly timelines: TimelineRepository,
  ) {
    /** §9: durable identity sequences for this run's artifacts. */
    this.identities = new IdentityRepository(db);
    /** §11 Workstream H: generic command reservations (create-run lease CAS). */
    this.reservations = new CommandReservationRepository(db);
  }
  /** §9: durable identity sequences for this run's artifacts. */
  readonly identities: IdentityRepository;
  /** §11 Workstream H: generic command reservations (create-run lease CAS). */
  readonly reservations: CommandReservationRepository;
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

  /** §15.1: the ENTIRE run bootstrap commits in ONE transaction — scenario
   * snapshot, run row, stream sequence, control row, delegates + research
   * revision zero, scenario source documents + chunks + FTS rows,
   * preparation sessions, the initial procedural snapshot (step 0), and —
   * when `commandId` is given — the create-run idempotency record. No run
   * record is visible before this transaction commits.
   */
  createRun(input: { id: string; snapshotId: string; scenario: Scenario; mode: 'mock' | 'provider'; seed: string; config: RunConfig; countries: string[]; state: unknown; documentTemplateIds?: Record<string,string>; commandId?: string; lease?: CommandReservationLease }): RunView {
    const timestamp = now();
    return this.transaction(() => {
      const hash = sha256Canonical(input.scenario);
      this.db.prepare('INSERT INTO scenario_snapshots VALUES (?, ?, ?, ?, ?)').run(input.snapshotId, input.config.scenarioId, JSON.stringify(input.scenario), hash, timestamp);
      this.db.prepare('INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,created_at,updated_at,failure_json,active_branch_id,active_checkpoint_id) VALUES(?,?,?,?,?,?,0,?,?,?,?,NULL,NULL,NULL)').run(input.id, input.snapshotId, input.mode, input.seed, 'paused', 'preparation', JSON.stringify(input.config), JSON.stringify(input.state), timestamp, timestamp);
      this.timelines.createRootBranch({ runId: input.id, seed: input.seed });
      this.identities.bootstrap(input.id);
      this.documentTemplates.snapshotForRun(input.id, input.documentTemplateIds ?? {});
      this.db.prepare('INSERT OR IGNORE INTO run_stream_sequences(run_id,next_stream_seq) VALUES(?,0)').run(input.id);
      this.db.prepare('INSERT OR IGNORE INTO run_control(run_id,desired_state,execution_mode,remaining_step_budget,pause_after_step,stop_requested,control_revision,worker_owner,worker_epoch,lease_expires_at,heartbeat_at,active_attempt_id,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(input.id, 'paused', 'manual', null, 0, 0, 0, null, 0, null, null, null, timestamp);
      const addDelegate = this.db.prepare('INSERT INTO run_delegates VALUES (?, ?, ?, ?, 0)');
      const addMemory = this.db.prepare('INSERT INTO research_revisions(run_id,delegate_id,revision,content,code_points,hash,parent_revision,committed_step_seq) VALUES(?,?,?,?,?,?,NULL,NULL)');
      for (const [index, country] of input.countries.entries()) { const runHash = createHash('sha256').update(input.id).digest('hex').slice(0, 24); const id = `del_${runHash}_${String(index + 1).padStart(4, '0')}`; addDelegate.run(id, input.id, country, index + 1); addMemory.run(input.id, id, 0, '', 0, createHash('sha256').update('').digest('hex')); }
      // Scenario source documents, chunks, and FTS rows (§15.1).
      const sourceInsert = this.db.prepare('INSERT OR IGNORE INTO source_documents(id,scenario_snapshot_id,title,text,hash) VALUES(?,?,?,?,?)');
      const chunkInsert = this.db.prepare('INSERT OR IGNORE INTO source_chunks(id,source_document_id,chunk_index,text,start_offset,end_offset) VALUES(?,?,?,?,?,?)');
      const fts = this.db.prepare('INSERT INTO source_chunks_fts(chunk_id,title,text) VALUES(?,?,?)');
      for (const source of input.scenario.sources) {
        sourceInsert.run(`src_${input.snapshotId}_${source.id}`, input.snapshotId, source.title, source.text, source.hash);
        for (const chunk of source.chunks) {
          const id = `chunk_${input.snapshotId}_${source.id}_${chunk.index}`;
          chunkInsert.run(
            id,
            `src_${input.snapshotId}_${source.id}`,
            chunk.index,
            chunk.text,
            chunk.startOffset,
            chunk.endOffset,
          );
          fts.run(id, source.title, chunk.text);
        }
      }
      // Preparation sessions (§15.1).
      for (const delegate of this.delegates(input.id)) {
        // §10: preparation sessions belong to the root lineage — the root
        // branch is created earlier in this same transaction.
        const rootBranch = this.timelines.activeBranch(input.id);
        if (!rootBranch) throw new Error('The root timeline branch is unavailable during run bootstrap.');
        this.memory.addSession(input.id, delegate.id, 'preparation', 1, rootBranch.id);
      }
      // §timeline-061: the root snapshot is an immutable branch-owned row;
      // the branch head points at it until the first committed step.
      const rootBranch = this.timelines.activeBranch(input.id);
      if (!rootBranch) throw new Error('The root timeline branch is unavailable during run bootstrap.');
      this.timelines.insertRootSnapshot(input.id, rootBranch.id, JSON.stringify(input.state), sha256Canonical(input.state));
      this.timelines.upsertBranchHead(input.id, rootBranch.id, { headStepId: null, headSnapshotId: `${input.id}_snap_root` });
      const run = this.getRun(input.id)!;
      // §14.5/§15.1: the idempotency record completes in the SAME
      // transaction. §corrective F0: the completion is a CAS on the
      // holder's (token, generation) — a fenced holder must not commit a
      // second run, so a lost CAS aborts the whole create transaction.
      if (input.lease !== undefined) {
        if (!this.reservations.complete(input.lease, run)) {
          throw Object.assign(new Error('The create reservation was taken over while bootstrapping.'), { code: 'create_reservation_fenced' });
        }
      } else if (input.commandId !== undefined) {
        this.reservations.recordCompleted(input.commandId, input.id, 'create_run', run);
      }
      return run;
    });
  }

  getRun(id: string): RunView | undefined { const r = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as Record<string, unknown> | undefined; if (!r) return undefined; return { id: r.id as string, status: r.status as RunStatus, phase: r.phase as ProceduralPhase, stepSeq: r.step_seq as number, seed: r.seed as string, mode: r.mode as 'mock' | 'provider', config: JSON.parse(r.config_json as string) as RunConfig, activeBranchId: r.active_branch_id === null ? null : String(r.active_branch_id), activeCheckpointId: r.active_checkpoint_id === null ? null : String(r.active_checkpoint_id), createdAt: r.created_at as string, updatedAt: r.updated_at as string }; }

  listRuns(): RunView[] { return (this.db.prepare('SELECT id FROM runs ORDER BY created_at DESC').all() as { id: string }[]).map(({ id }) => this.getRun(id)!); }

  state(runId: string): Record<string, unknown> { const row = this.db.prepare('SELECT state_json FROM runs WHERE id=?').get(runId) as { state_json: string } | undefined; if (!row) throw new Error('Run not found'); return JSON.parse(row.state_json) as Record<string, unknown>; }

  /** §timeline-062 (§6.3): speaking counts are branch-owned — delegates()
   * reports the ACTIVE branch's cumulative row (seeded from the checkpoint
   * state at fork, so a fork never inherits abandoned-future speech).
   * Legacy runs without stats rows fall back to the roster mirror column. */
  delegates(runId: string): DelegateView[] {
    const run = this.db.prepare('SELECT active_branch_id AS branchId FROM runs WHERE id=?').get(runId) as { branchId: string | null } | undefined;
    if (!run?.branchId) return (this.db.prepare('SELECT id,country,roster_position,speaking_count FROM run_delegates WHERE run_id=? ORDER BY roster_position').all(runId) as Record<string, unknown>[]).map((row) => ({ id: row.id as string, country: row.country as string, rosterPosition: row.roster_position as number, speakingCount: row.speaking_count as number }));
    const rows = this.db.prepare(`SELECT d.id,d.country,d.roster_position,COALESCE(s.speaking_count,0) AS speaking_count
      FROM run_delegates d
      LEFT JOIN delegate_branch_stats s ON s.run_id=d.run_id AND s.branch_id=? AND s.delegate_id=d.id
      WHERE d.run_id=? ORDER BY d.roster_position`).all(run.branchId, runId) as Record<string, unknown>[];
    return rows.map((row) => ({ id: row.id as string, country: row.country as string, rosterPosition: row.roster_position as number, speakingCount: Number(row.speaking_count) }));
  }
  /** Phase 9: orchestration-facing accessors so packages/application holds no direct SQL. */
  markRunRunning(runId: string): void { this.db.prepare("UPDATE runs SET status='running',updated_at=? WHERE id=?").run(now(), runId); }

  markRunPaused(runId: string): void { this.db.prepare("UPDATE runs SET status='paused',updated_at=? WHERE id=?").run(now(), runId); }

  pauseRun(runId: string): void { this.db.prepare("UPDATE runs SET status='paused',updated_at=? WHERE id=?").run(now(), runId); }

  /** run-level failure marker (status only — the legacy runs.error text column is write-dead). */
  failRun(runId: string, _message: string): void { this.db.prepare("UPDATE runs SET status='failed',updated_at=? WHERE id=?").run(now(), runId); }

  /** §2.5: clear structured failure JSON. */
  clearRunFailure(runId: string): void { this.db.prepare("UPDATE runs SET failure_json=NULL,updated_at=? WHERE id=?").run(now(), runId); }

  updateRunConfig(runId: string, config: unknown): void {
    this.db.prepare('UPDATE runs SET config_json=? WHERE id=?').run(JSON.stringify(config), runId);
  }

  /** §audit ARCH-01: application-layer reads move behind the gateway. */
  activeRunIds(): string[] {
    return (this.db.prepare("SELECT id FROM runs WHERE status IN ('running','paused')").all() as Array<{ id: string }>).map((row) => row.id);
  }
}
