/**
 * ExportRowSource — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: export-row-source.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import { createHash } from 'node:crypto';
import { EXPORT_TABLES, DOCUMENT_CHILD_TABLE_KEYS, type ExportTableKey, type ExportTableDescriptor } from './export-registry.js';
import type { Sqlite } from './repositories.js';

/** One export artifact row. `audience` is authoritative — the public
 * record API serves only rows with `audience='public'`. */
export interface ExportRow {
  id: string;
  path: string;
  contentHash: string;
  audience: 'public' | 'operator_audit' | 'delegate_private';
  authorizedDelegateId: string | null;
  snapshotStepSeq: number | null;
  createdAt: string;
}

export class ExportRowSource {
  constructor(
    private readonly db: Sqlite,
  ) {
  }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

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

  listExports(runId: string, audience?: 'public' | 'operator_audit' | 'delegate_private'): ExportRow[] { return (audience === undefined ? this.db.prepare('SELECT id,path,content_hash AS contentHash,audience,authorized_delegate_id AS authorizedDelegateId,snapshot_step_seq AS snapshotStepSeq,created_at AS createdAt FROM exports WHERE run_id=? ORDER BY path').all(runId) : this.db.prepare('SELECT id,path,content_hash AS contentHash,audience,authorized_delegate_id AS authorizedDelegateId,snapshot_step_seq AS snapshotStepSeq,created_at AS createdAt FROM exports WHERE run_id=? AND audience=? ORDER BY path').all(runId, audience)) as ExportRow[]; }
}
