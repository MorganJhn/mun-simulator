/**
 * ScenarioRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: scenario-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import { normalizeConferenceSchedule, normalizeDraftResolutionPolicy, type Scenario } from '../../scenario/src/index.js';
import type { Sqlite } from './repositories.js';

export type LexicalSourceRow = {
  source_id: string;
  title: string;
  chunk_index: number;
  text: string;
  rank: number;
};

export class ScenarioRepository {
  constructor(
    private readonly db: Sqlite,
  ) {
  }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

  scenario(runId:string):Scenario { const row=this.db.prepare('SELECT scenario_snapshots.content_json FROM runs JOIN scenario_snapshots ON scenario_snapshots.id=runs.scenario_snapshot_id WHERE runs.id=?').get(runId) as {content_json:string}|undefined;if(!row)throw new Error('Run scenario not found');const parsed=JSON.parse(row.content_json) as Partial<Scenario>;return {...parsed,conferenceSchedule:normalizeConferenceSchedule(parsed.conferenceSchedule),draftResolutionPolicy:normalizeDraftResolutionPolicy(parsed.draftResolutionPolicy)} as Scenario; }

  scenarioSnapshot(runId: string): { id: string; scenario_id: string; hash: string; content: unknown } { const row = this.db.prepare('SELECT scenario_snapshots.id,scenario_snapshots.scenario_id,scenario_snapshots.hash,scenario_snapshots.content_json FROM runs JOIN scenario_snapshots ON scenario_snapshots.id=runs.scenario_snapshot_id WHERE runs.id=?').get(runId) as { id: string; scenario_id: string; hash: string; content_json: string } | undefined; if (!row) throw new Error('Run not found'); return { id: row.id, scenario_id: row.scenario_id, hash: row.hash, content: JSON.parse(row.content_json) }; }

  sourceDocuments(snapshotId: string): Array<{ id: string; title: string; text: string; hash: string }> { return this.db.prepare('SELECT id,title,text,hash FROM source_documents WHERE scenario_snapshot_id=? ORDER BY id').all(snapshotId) as Array<{ id: string; title: string; text: string; hash: string }>; }

  searchSourcesLexical(runId: string, ftsQuery: string, limit: number): LexicalSourceRow[] {
  return this.db.prepare(`
    SELECT source_documents.id AS source_id,
           source_documents.title,
           source_chunks.chunk_index,
           source_chunks.text,
           bm25(source_chunks_fts, 0.0, 4.0, 1.0) AS rank
    FROM source_chunks_fts
    JOIN source_chunks ON source_chunks.id = source_chunks_fts.chunk_id
    JOIN source_documents ON source_documents.id = source_chunks.source_document_id
    JOIN runs ON runs.scenario_snapshot_id = source_documents.scenario_snapshot_id
    WHERE runs.id = ? AND source_chunks_fts MATCH ?
    ORDER BY rank ASC, source_documents.id ASC, source_chunks.chunk_index ASC
    LIMIT ?
  `).all(runId, ftsQuery, limit) as LexicalSourceRow[];
}

  searchSources(runId: string, ftsQuery: string, maxResults: number): Array<{ source_id: string; title: string; chunk_index: number; text: string; rank: number }> { return this.searchSourcesLexical(runId, ftsQuery, maxResults); }

  readSourceChunk(runId: string, sourceId: string, chunkIndex: number): { text: string; title: string } | undefined { return this.db.prepare('SELECT source_chunks.text,source_documents.title FROM source_chunks JOIN source_documents ON source_documents.id=source_chunks.source_document_id JOIN runs ON runs.scenario_snapshot_id=source_documents.scenario_snapshot_id WHERE runs.id=? AND source_documents.id LIKE ? AND source_chunks.chunk_index=?').get(runId, `%_${sourceId}`, chunkIndex) as { text: string; title: string } | undefined; }

  /** §corrective S14: scenario source documents stream in id order. */
  iterateSourceDocuments(snapshotId: string): IterableIterator<{ id: string; title: string; text: string; hash: string }> {
    return this.db.prepare('SELECT id,title,text,hash FROM source_documents WHERE scenario_snapshot_id=? ORDER BY id').iterate(snapshotId) as IterableIterator<{ id: string; title: string; text: string; hash: string }>;
  }

  insertSourceAccess(id: string, runId: string, delegateId: string, sessionId: string | null, kind: string, query: string, resultIdsJson: string, stepAttemptId: string | null, activityId: string | null, recordState: 'staged' | 'committed' | 'abandoned', createdAt: string): void { this.db.prepare('INSERT INTO source_accesses(id,run_id,delegate_id,session_id,kind,query,result_ids_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,runId,delegateId,sessionId,kind,query,resultIdsJson,stepAttemptId,activityId,recordState,createdAt); }
}
