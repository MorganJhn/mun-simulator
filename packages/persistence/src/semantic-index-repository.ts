export const FLOAT32_BYTES = 4;

export function encodeVector(vector: Float32Array, dimensions: number): Buffer {
  if (vector.length !== dimensions) throw Object.assign(new Error('Embedding dimensions do not match.'), { code: 'invalid_embedding_vector' });
  for (const value of vector) if (!Number.isFinite(value)) throw Object.assign(new Error('Embedding contains a non-finite value.'), { code: 'invalid_embedding_vector' });
  const copy = new Float32Array(vector);
  return Buffer.from(copy.buffer);
}

export function decodeVector(blob: Buffer, dimensions: number): Float32Array {
  if (blob.byteLength !== dimensions * FLOAT32_BYTES) throw Object.assign(new Error('Embedding BLOB length is invalid.'), { code: 'invalid_embedding_vector' });
  const bytes = blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength);
  const vector = new Float32Array(bytes);
  let squaredNorm = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) throw Object.assign(new Error('Embedding contains a non-finite value.'), { code: 'invalid_embedding_vector' });
    squaredNorm += value * value;
  }
  if (Math.abs(Math.sqrt(squaredNorm) - 1) > 0.02) throw Object.assign(new Error('Embedding is not normalized.'), { code: 'invalid_embedding_vector' });
  return vector;
}

export interface StoredEmbeddingSegment {
  sourceChunkIndex: number;
  segmentIndex: number;
  startOffset: number;
  endOffset: number;
  inputHash: string;
  vector: Float32Array;
}

export interface RunEmbeddingRow {
  sourceId: string;
  title: string;
  chunkIndex: number;
  text: string;
  inputHash: string;
  vector: Float32Array;
}

import type { Sqlite } from './repositories.js';

export class SemanticIndexRepository {
  constructor(private readonly db: Sqlite) {}

  indexedResource(scenarioId: string, resourceId: string, modelFingerprint: string): { sourceHash: string; segmentCount: number } | undefined {
    const row = this.db.prepare('SELECT source_hash AS sourceHash, segment_count AS segmentCount FROM scenario_source_index_state WHERE scenario_id=? AND resource_id=? AND model_fingerprint=?').get(scenarioId, resourceId, modelFingerprint) as { sourceHash: string; segmentCount: number } | undefined;
    return row ?? undefined;
  }

  hasCompleteSource(sourceHash: string, modelFingerprint: string): boolean {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM source_embedding_segments WHERE model_fingerprint=? AND source_hash=?').get(modelFingerprint, sourceHash) as { c: number };
    if (row.c === 0) return false;
    // additionally ensure vectors exist for each segment's input_hash
    const missing = this.db.prepare(`
      SELECT COUNT(*) AS c FROM source_embedding_segments s
      LEFT JOIN embedding_vectors v ON v.model_fingerprint=s.model_fingerprint AND v.input_hash=s.input_hash
      WHERE s.model_fingerprint=? AND s.source_hash=? AND v.input_hash IS NULL
    `).get(modelFingerprint, sourceHash) as { c: number };
    return missing.c === 0;
  }

  vectorCount(modelFingerprint: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM embedding_vectors WHERE model_fingerprint=?').get(modelFingerprint) as { c: number };
    return row.c;
  }

  linkExistingSource(input: { scenarioId: string; resourceId: string; sourceHash: string; modelFingerprint: string }): boolean {
    if (!this.hasCompleteSource(input.sourceHash, input.modelFingerprint)) return false;
    const countRow = this.db.prepare('SELECT COUNT(*) AS c FROM source_embedding_segments WHERE model_fingerprint=? AND source_hash=?').get(input.modelFingerprint, input.sourceHash) as { c: number };
    const segmentCount = countRow.c;
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO scenario_source_index_state (scenario_id,resource_id,model_fingerprint,source_hash,segment_count,indexed_at)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(scenario_id,resource_id,model_fingerprint) DO UPDATE SET source_hash=excluded.source_hash, segment_count=excluded.segment_count, indexed_at=excluded.indexed_at
    `).run(input.scenarioId, input.resourceId, input.modelFingerprint, input.sourceHash, segmentCount, now);
    return true;
  }

  writeSourceIndex(input: {
    scenarioId: string;
    resourceId: string;
    sourceHash: string;
    modelFingerprint: string;
    dimensions: number;
    segments: StoredEmbeddingSegment[];
  }): void {
    const insertVector = this.db.prepare(`
      INSERT OR IGNORE INTO embedding_vectors (model_fingerprint,input_hash,dimensions,vector,created_at)
      VALUES (?,?,?,?,?)
    `);
    const insertSegment = this.db.prepare(`
      INSERT INTO source_embedding_segments (model_fingerprint,source_hash,source_chunk_index,segment_index,start_offset,end_offset,input_hash,created_at)
      VALUES (?,?,?,?,?,?,?,?)
    `);
    const replaceState = this.db.prepare(`
      INSERT INTO scenario_source_index_state (scenario_id,resource_id,model_fingerprint,source_hash,segment_count,indexed_at)
      VALUES (?,?,?,?,?,?)
      ON CONFLICT(scenario_id,resource_id,model_fingerprint) DO UPDATE SET source_hash=excluded.source_hash, segment_count=excluded.segment_count, indexed_at=excluded.indexed_at
    `);

    const txn = this.db.transaction(() => {
      // validate vectors first (before mutating)
      for (const seg of input.segments) {
        // will throw if invalid
        encodeVector(seg.vector, input.dimensions);
      }
      // check existing vectors dimensions reuse
      for (const seg of input.segments) {
        const existing = this.db.prepare('SELECT dimensions FROM embedding_vectors WHERE model_fingerprint=? AND input_hash=?').get(input.modelFingerprint, seg.inputHash) as { dimensions: number } | undefined;
        if (existing && existing.dimensions !== input.dimensions) {
          throw Object.assign(new Error('Embedding dimensions do not match existing.'), { code: 'invalid_embedding_vector' });
        }
      }
      const now = new Date().toISOString();
      // delete existing mappings for this sourceHash/model to replace atomically
      this.db.prepare('DELETE FROM source_embedding_segments WHERE model_fingerprint=? AND source_hash=?').run(input.modelFingerprint, input.sourceHash);
      // insert vectors and segments
      for (const seg of input.segments) {
        const blob = encodeVector(seg.vector, input.dimensions);
        insertVector.run(input.modelFingerprint, seg.inputHash, input.dimensions, blob, now);
        insertSegment.run(input.modelFingerprint, input.sourceHash, seg.sourceChunkIndex, seg.segmentIndex, seg.startOffset, seg.endOffset, seg.inputHash, now);
      }
      replaceState.run(input.scenarioId, input.resourceId, input.modelFingerprint, input.sourceHash, input.segments.length, now);
    });
    txn();
  }

  loadRunIndex(runId: string, modelFingerprint: string): RunEmbeddingRow[] {
    const rows = this.db.prepare(`
      SELECT source_documents.id AS sourceId,
             source_documents.title AS title,
             source_chunks.chunk_index AS chunkIndex,
             source_chunks.text AS text,
             source_embedding_segments.input_hash AS inputHash,
             embedding_vectors.vector AS vector,
             embedding_vectors.dimensions AS dimensions
      FROM runs
      JOIN source_documents ON source_documents.scenario_snapshot_id = runs.scenario_snapshot_id
      JOIN source_chunks ON source_chunks.source_document_id = source_documents.id
      JOIN source_embedding_segments ON source_embedding_segments.model_fingerprint = ? AND source_embedding_segments.source_hash = source_documents.hash AND source_embedding_segments.source_chunk_index = source_chunks.chunk_index
      JOIN embedding_vectors ON embedding_vectors.model_fingerprint = source_embedding_segments.model_fingerprint AND embedding_vectors.input_hash = source_embedding_segments.input_hash
      WHERE runs.id = ?
      ORDER BY source_documents.id ASC, source_chunks.chunk_index ASC, source_embedding_segments.segment_index ASC
    `).all(modelFingerprint, runId) as Array<{ sourceId: string; title: string; chunkIndex: number; text: string; inputHash: string; vector: Buffer; dimensions: number }>;

    return rows.map((r) => {
      const vec = decodeVector(r.vector as unknown as Buffer, r.dimensions);
      return { sourceId: r.sourceId, title: r.title, chunkIndex: r.chunkIndex, text: r.text, inputHash: r.inputHash, vector: vec };
    });
  }
}
