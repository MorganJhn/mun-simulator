/**
 * EventRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: event-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import type { TraceEvent, Visibility } from '../../contracts/src/index.js';
import type { Statement } from 'better-sqlite3';
import type { Sqlite } from './repositories.js';
import { visibleLineageOf, visibleLineagePredicate } from './visible-lineage.js';

/** Shared trace-event row mapper (PERF-01): one JSON parse per row, used by
 * every event accessor so the specialized queries stay consistent. */
function traceEventFromRow(r: Record<string, unknown>): TraceEvent {
  return { id: r.id as string, stepId: r.step_id as string, eventSeq: r.event_seq as number, publicSeq: r.public_seq as number | null, visibility: r.visibility as Visibility, type: r.type as string, actorId: r.actor_id as string | null, content: r.content as string, payload: JSON.parse(r.payload_json as string) as Record<string, unknown>, createdAt: r.created_at as string };
}

export class EventRepository {
  /** §audit PERF-03: hot prepared-statement cache (bounded; lineage
   * predicates vary by depth). The runtimeEventsRange statement stays
   * pre-prepared as before. */
  private readonly stmts = new Map<string, Statement>();
  private stmt(sql: string): Statement {
    const cached = this.stmts.get(sql);
    if (cached) return cached;
    if (this.stmts.size > 96) this.stmts.clear();
    const fresh = this.db.prepare(sql);
    this.stmts.set(sql, fresh);
    return fresh;
  }
  constructor(
    private readonly db: Sqlite,
  ) {
    this.runtimeEventsRangeStmt = this.stmt("SELECT stream_seq,event_type,authority,visibility,channel,summary,payload_json FROM runtime_events WHERE run_id=? AND stream_seq>? AND stream_seq<=? ORDER BY stream_seq");
  }
  /** §audit PERF-03: projected event columns — the hot tail reads never
   * SELECT * (payload_json IS needed by the mapper; nothing else beyond
   * these ten columns is). */
  private static readonly EVENT_COLS = 'id,step_id,event_seq,public_seq,visibility,type,actor_id,content,payload_json,created_at';
  private static readonly ALIASED_EVENT_COLS = 'e.id,e.step_id,e.event_seq,e.public_seq,e.visibility,e.type,e.actor_id,e.content,e.payload_json,e.created_at';
  /** §13.4: prepared once — hot query runtimeEventsRange. */
  private readonly runtimeEventsRangeStmt: Statement;
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

  // §audit PERF-01: specialized event queries — the hot paths never
  // materialize the full TraceEvent[] (with JSON payload parsing) merely to
  // obtain a number, a tail slice, or ids.
  latestPublicSeq(runId: string): number {
    return (this.stmt('SELECT COALESCE(MAX(public_seq),0) n FROM trace_events WHERE run_id=? AND visibility=?').get(runId, 'public') as { n: number }).n;
  }

  /** §audit PERF-17: export transcript lines — public events without
   * payload parsing (type + content only). */
  publicEventLines(runId: string): Array<{ type: string; content: string }> {
    return this.stmt("SELECT type,content FROM trace_events WHERE run_id=? AND visibility='public' ORDER BY event_seq").all(runId) as Array<{ type: string; content: string }>;
  }

  /** §audit PERF-17: export summary counters via COUNT — never materializes
   * the full event history for four numbers. */
  eventSummary(runId: string): { noAction: number; speeches: number; listenerBatches: number; failures: number } {
    const count = (sql: string): number => (this.stmt(sql).get(runId) as { n: number }).n;
    return {
      noAction: count("SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND type LIKE '%.no_action'"),
      speeches: count("SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND type='speech.delivered'"),
      listenerBatches: count("SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND type='listener_batch.completed'"),
      failures: count("SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND (type LIKE '%failed' OR type LIKE '%rejected')"),
    };
  }

  countEvents(runId: string): number {
    return (this.stmt('SELECT COUNT(*) AS n FROM trace_events WHERE run_id=?').get(runId) as { n: number }).n;
  }

  /** Phase G (§47): verification reads — payloads of a trace event type in
   * event_seq order, without materializing TraceEvent[]. */
  traceEventPayloads(runId: string, eventType: string): string[] {
    return (this.stmt('SELECT payload_json FROM trace_events WHERE run_id=? AND type=? ORDER BY event_seq').all(runId, eventType) as Array<{ payload_json: string }>).map((row) => row.payload_json);
  }

  /** Phase G (§47): substream cycle settlements — sequence + payload for the
   * parent-cycle verifier. */
  cycleSettledRows(runId: string): Array<{ event_seq: number; payload_json: string }> {
    return this.stmt("SELECT event_seq,payload_json FROM trace_events WHERE run_id=? AND type='substream.cycle_settled' ORDER BY event_seq").all(runId) as Array<{ event_seq: number; payload_json: string }>;
  }

  /** Public events strictly after a public sequence, bounded — ACTIVE
   * lineage only (§timeline-062 §6.7: the prompt-facing event tail never
   * shows events committed on abandoned future branches). */
  publicEventsAfter(runId: string, publicSeq: number, limit: number): TraceEvent[] {
    const lineage = visibleLineageOf(this.db, runId);
    const rows = lineage.length === 0
      ? this.stmt(`SELECT ${EventRepository.EVENT_COLS} FROM trace_events WHERE run_id=? AND visibility=? AND public_seq>? ORDER BY public_seq LIMIT ?`).all(runId, 'public', publicSeq, Math.max(1, Math.min(limit, 2000))) as Record<string, unknown>[]
      : (() => { const pred = visibleLineagePredicate('s', lineage); return this.stmt(`SELECT ${EventRepository.ALIASED_EVENT_COLS} FROM trace_events e JOIN resolution_steps s ON s.id=e.step_id WHERE e.run_id=? AND e.visibility=? AND e.public_seq>? AND (e.step_id IS NULL OR ${pred.sql}) ORDER BY e.public_seq LIMIT ?`).all(runId, 'public', publicSeq, ...pred.params, Math.max(1, Math.min(limit, 2000))) as Record<string, unknown>[]; })();
    return rows.map(traceEventFromRow);
  }

  /** The latest public events (ascending), bounded — ACTIVE lineage only. */
  latestPublicEvents(runId: string, limit: number): TraceEvent[] {
    const lineage = visibleLineageOf(this.db, runId);
    const rows = lineage.length === 0
      ? this.stmt(`SELECT ${EventRepository.EVENT_COLS} FROM trace_events WHERE run_id=? AND visibility=? ORDER BY public_seq DESC LIMIT ?`).all(runId, 'public', Math.max(1, Math.min(limit, 2000))) as Record<string, unknown>[]
      : (() => { const pred = visibleLineagePredicate('s', lineage); return this.stmt(`SELECT ${EventRepository.ALIASED_EVENT_COLS} FROM trace_events e JOIN resolution_steps s ON s.id=e.step_id WHERE e.run_id=? AND e.visibility=? AND (e.step_id IS NULL OR ${pred.sql}) ORDER BY e.public_seq DESC LIMIT ?`).all(runId, 'public', ...pred.params, Math.max(1, Math.min(limit, 2000))) as Record<string, unknown>[]; })();
    return rows.reverse().map(traceEventFromRow);
  }

  /** Public events committed ON a specific branch (branch audit read;
   * events are visible to prompts only through the active lineage, but
   * audit inspects every branch). */
  publicEventsOnBranch(runId: string, branchId: string, limit: number): TraceEvent[] {
    const rows = this.stmt(`SELECT ${EventRepository.ALIASED_EVENT_COLS} FROM trace_events e JOIN resolution_steps s ON s.id=e.step_id WHERE e.run_id=? AND e.visibility=? AND s.branch_id=? ORDER BY e.public_seq DESC LIMIT ?`).all(runId, 'public', branchId, Math.max(1, Math.min(limit, 2000))) as Record<string, unknown>[];
    return rows.reverse().map(traceEventFromRow);
  }

  /** Public event ids through a public sequence (reference completeness —
   * ids only, never JSON payload parsing). */
  publicEventIdsThrough(runId: string, sequence: number): string[] {
    const rows = this.stmt('SELECT id FROM trace_events WHERE run_id=? AND visibility=? AND public_seq<=? ORDER BY public_seq').all(runId, 'public', sequence) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  events(runId: string, visibility?: Visibility): TraceEvent[] { const rows = (visibility ? this.stmt(`SELECT ${EventRepository.EVENT_COLS} FROM trace_events WHERE run_id=? AND visibility=? ORDER BY event_seq`).all(runId, visibility) : this.stmt(`SELECT ${EventRepository.EVENT_COLS} FROM trace_events WHERE run_id=? ORDER BY event_seq`).all(runId)) as Record<string, unknown>[]; return rows.map(traceEventFromRow); }

  /** §corrective S14 (§16.6): transcript lines stream — the full public
   * event history is never materialized as one array or string. */
  iteratePublicEventLines(runId: string): IterableIterator<{ type: string; content: string }> {
    // Fresh prepare: cached statements must not back lazy iterators (a
    // second iterate() on the same Statement would reset the first).
    return this.db.prepare("SELECT type,content FROM trace_events WHERE run_id=? AND visibility='public' ORDER BY event_seq").iterate(runId) as IterableIterator<{ type: string; content: string }>;
  }

  runtimeEventsRange(runId: string, afterStreamSeq: number, upToStreamSeq: number): unknown[] { return this.runtimeEventsRangeStmt.all(runId, afterStreamSeq, upToStreamSeq); }
}
