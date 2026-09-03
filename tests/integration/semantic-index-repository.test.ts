import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import {
  encodeVector,
  decodeVector,
  FLOAT32_BYTES,
} from '../../packages/persistence/src/semantic-index-repository.js';

function makeStore() {
  const root = mkdtempSync(join(tmpdir(), 'mun-semantic-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  return { store, root };
}

function normalizedVector(dim = 384): Float32Array {
  const v = new Float32Array(dim);
  v[0] = 1;
  return v;
}

function otherVector(dim = 384): Float32Array {
  const v = new Float32Array(dim);
  v[1] = 1;
  return v;
}

describe('semantic-index-repository', () => {
  it('persists and reuses content-addressed vectors', () => {
    const { store } = makeStore();
    const repo = store.semanticIndex;
    const vector = normalizedVector(384);
    repo.writeSourceIndex({
      scenarioId: 'scenario-a',
      resourceId: 'rules',
      sourceHash: 'hash-a',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [
        {
          sourceChunkIndex: 0,
          segmentIndex: 0,
          startOffset: 0,
          endOffset: 12,
          inputHash: 'input-a',
          vector,
        },
      ],
    });
    expect(repo.indexedResource('scenario-a', 'rules', 'model-a')).toMatchObject({
      sourceHash: 'hash-a',
      segmentCount: 1,
    });
    expect(repo.hasCompleteSource('hash-a', 'model-a')).toBe(true);
    expect(repo.vectorCount('model-a')).toBe(1);

    // reuse under different scenario — vector deduped
    repo.writeSourceIndex({
      scenarioId: 'scenario-b',
      resourceId: 'rules',
      sourceHash: 'hash-a',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [
        {
          sourceChunkIndex: 0,
          segmentIndex: 0,
          startOffset: 0,
          endOffset: 12,
          inputHash: 'input-a',
          vector,
        },
      ],
    });
    expect(repo.vectorCount('model-a')).toBe(1);
    expect(repo.indexedResource('scenario-b', 'rules', 'model-a')).toMatchObject({
      sourceHash: 'hash-a',
      segmentCount: 1,
    });
    store.close();
  });

  it('tracks stale detection via scenario_source_index_state', () => {
    const { store } = makeStore();
    const repo = store.semanticIndex;
    const v1 = normalizedVector();
    repo.writeSourceIndex({
      scenarioId: 'scenario-s',
      resourceId: 'res-1',
      sourceHash: 'hash-v1',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [
        { sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'in-v1', vector: v1 },
      ],
    });
    expect(repo.indexedResource('scenario-s', 'res-1', 'model-a')?.sourceHash).toBe('hash-v1');
    expect(repo.hasCompleteSource('hash-v1', 'model-a')).toBe(true);

    // update same logical resource to new hash - stale case (old still complete)
    const v2 = otherVector();
    repo.writeSourceIndex({
      scenarioId: 'scenario-s',
      resourceId: 'res-1',
      sourceHash: 'hash-v2',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [
        { sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'in-v2', vector: v2 },
      ],
    });
    expect(repo.indexedResource('scenario-s', 'res-1', 'model-a')?.sourceHash).toBe('hash-v2');
    expect(repo.hasCompleteSource('hash-v2', 'model-a')).toBe(true);
    // old hash still has its vector (GC out of scope)
    expect(repo.hasCompleteSource('hash-v1', 'model-a')).toBe(true);
    expect(repo.vectorCount('model-a')).toBe(2);
    store.close();
  });

  it('does not relink a source after one of its recorded segments is lost', () => {
    const { store } = makeStore();
    const repo = store.semanticIndex;
    repo.writeSourceIndex({
      scenarioId: 'scenario-a',
      resourceId: 'rules',
      sourceHash: 'hash-a',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [
        { sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'input-a-0', vector: normalizedVector() },
        { sourceChunkIndex: 1, segmentIndex: 0, startOffset: 6, endOffset: 11, inputHash: 'input-a-1', vector: otherVector() },
      ],
    });
    repo.writeSourceIndex({
      scenarioId: 'scenario-b',
      resourceId: 'rules',
      sourceHash: 'hash-target',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [{ sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'input-target', vector: normalizedVector() }],
    });

    store.db.prepare('DELETE FROM source_embedding_segments WHERE model_fingerprint=? AND source_hash=? AND source_chunk_index=? AND segment_index=?')
      .run('model-a', 'hash-a', 1, 0);

    expect(repo.hasCompleteSource('hash-a', 'model-a')).toBe(false);
    expect(repo.linkExistingSource({
      scenarioId: 'scenario-b',
      resourceId: 'rules',
      sourceHash: 'hash-a',
      modelFingerprint: 'model-a',
    })).toBe(false);
    expect(repo.indexedResource('scenario-b', 'rules', 'model-a')).toMatchObject({
      sourceHash: 'hash-target',
      segmentCount: 1,
    });
    store.close();
  });

  it('treats a recorded zero-segment source as complete', () => {
    const { store } = makeStore();
    const repo = store.semanticIndex;
    repo.writeSourceIndex({
      scenarioId: 'scenario-a',
      resourceId: 'empty-rules',
      sourceHash: 'empty-hash',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [],
    });

    expect(repo.hasCompleteSource('empty-hash', 'model-a')).toBe(true);
    expect(repo.linkExistingSource({
      scenarioId: 'scenario-b',
      resourceId: 'empty-rules',
      sourceHash: 'empty-hash',
      modelFingerprint: 'model-a',
    })).toBe(true);
    expect(repo.indexedResource('scenario-b', 'empty-rules', 'model-a')).toMatchObject({
      sourceHash: 'empty-hash',
      segmentCount: 0,
    });
    store.close();
  });

  it('linkExistingSource reuses existing hash without re-embedding', () => {
    const { store } = makeStore();
    const repo = store.semanticIndex;
    const v = normalizedVector();
    repo.writeSourceIndex({
      scenarioId: 'scenario-a',
      resourceId: 'rules',
      sourceHash: 'hash-a',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [
        { sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 12, inputHash: 'input-a', vector: v },
      ],
    });
    // new scenario wants same hash — should link without creating new vectors
    const linked = repo.linkExistingSource({
      scenarioId: 'scenario-b',
      resourceId: 'rules',
      sourceHash: 'hash-a',
      modelFingerprint: 'model-a',
    });
    expect(linked).toBe(true);
    expect(repo.indexedResource('scenario-b', 'rules', 'model-a')).toMatchObject({
      sourceHash: 'hash-a',
      segmentCount: 1,
    });
    expect(repo.vectorCount('model-a')).toBe(1);

    const missing = repo.linkExistingSource({
      scenarioId: 'scenario-c',
      resourceId: 'rules',
      sourceHash: 'hash-missing',
      modelFingerprint: 'model-a',
    });
    expect(missing).toBe(false);
    expect(repo.indexedResource('scenario-c', 'rules', 'model-a')).toBeUndefined();
    store.close();
  });

  it('loads only model-scoped normalized 384-dimensional vectors by input hash', () => {
    const { store } = makeStore();
    const repo = store.semanticIndex;
    repo.writeSourceIndex({
      scenarioId: 'scenario-a',
      resourceId: 'rules',
      sourceHash: 'hash-a',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [{ sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'input-a', vector: normalizedVector() }],
    });
    repo.writeSourceIndex({
      scenarioId: 'scenario-b',
      resourceId: 'rules',
      sourceHash: 'hash-b',
      modelFingerprint: 'model-b',
      dimensions: 384,
      segments: [{ sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'input-a', vector: otherVector() }],
    });

    const vectors = repo.loadVectorsByInputHash('model-a', ['input-a', 'missing-input', 'input-a']);
    expect(vectors.size).toBe(1);
    expect(vectors.get('input-a')).toHaveLength(384);
    expect(vectors.get('input-a')?.[0]).toBeCloseTo(1, 5);
    store.close();
  });

  it('rejects a vector lookup whose stored dimensions are not 384', () => {
    const { store } = makeStore();
    const repo = store.semanticIndex;
    repo.writeSourceIndex({
      scenarioId: 'scenario-a',
      resourceId: 'rules',
      sourceHash: 'hash-a',
      modelFingerprint: 'model-a',
      dimensions: 256,
      segments: [{ sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'input-a', vector: normalizedVector(256) }],
    });

    expect(() => repo.loadVectorsByInputHash('model-a', ['input-a'])).toThrow();
    try {
      repo.loadVectorsByInputHash('model-a', ['input-a']);
    } catch (e: unknown) {
      expect((e as { code?: string }).code).toBe('invalid_embedding_vector');
    }
    store.close();
  });

  it('rejects a vector lookup whose 384-dimensional BLOB is corrupt', () => {
    const { store } = makeStore();
    const repo = store.semanticIndex;
    repo.writeSourceIndex({
      scenarioId: 'scenario-a',
      resourceId: 'rules',
      sourceHash: 'hash-a',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [{ sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'input-a', vector: normalizedVector() }],
    });
    store.db.prepare('UPDATE embedding_vectors SET vector=? WHERE model_fingerprint=? AND input_hash=?')
      .run(Buffer.alloc(10), 'model-a', 'input-a');

    expect(() => repo.loadVectorsByInputHash('model-a', ['input-a'])).toThrow();
    try {
      repo.loadVectorsByInputHash('model-a', ['input-a']);
    } catch (e: unknown) {
      expect((e as { code?: string }).code).toBe('invalid_embedding_vector');
    }
    store.close();
  });

  it('validates vectors: length, finite, norm, blob length', () => {
    // encode validation
    expect(() => encodeVector(new Float32Array(3), 384)).toThrow();
    expect(() => {
      try {
        encodeVector(new Float32Array(3), 384);
      } catch (e: unknown) {
        expect((e as { code?: string }).code).toBe('invalid_embedding_vector');
        throw e;
      }
    }).toThrow();
    const badFinite = new Float32Array(384);
    badFinite[0] = 1;
    badFinite[1] = Number.NaN;
    expect(() => encodeVector(badFinite, 384)).toThrow();
    try {
      encodeVector(badFinite, 384);
    } catch (e: unknown) {
      expect((e as { code?: string }).code).toBe('invalid_embedding_vector');
    }

    const ok = normalizedVector(384);
    const buf = encodeVector(ok, 384);
    expect(buf.byteLength).toBe(384 * FLOAT32_BYTES);

    // decode validation: truncated blob
    const truncated = buf.subarray(0, buf.byteLength - 4);
    expect(() => decodeVector(truncated as unknown as Buffer, 384)).toThrow();
    try {
      decodeVector(truncated as unknown as Buffer, 384);
    } catch (e: unknown) {
      expect((e as { code?: string }).code).toBe('invalid_embedding_vector');
    }

    // decode non-normalized
    const zeros = Buffer.alloc(384 * 4);
    expect(() => decodeVector(zeros as unknown as Buffer, 384)).toThrow();
    // finite check via corrupt bytes producing NaN? Use encode with Infinity then corrupt?
    // Instead, test that a valid blob decodes correctly
    const decoded = decodeVector(buf as unknown as Buffer, 384);
    expect(decoded[0]).toBeCloseTo(1, 5);
    expect(decoded.length).toBe(384);
  });

  it('loadRunIndex is scoped to run snapshot and ordered deterministically', async () => {
    const { store } = makeStore();
    const repo = store.semanticIndex;
    // Insert minimal scenario_snapshots and runs and source documents manually to avoid HarnessApplication complexity.
    const now = new Date().toISOString();
    const snapId = 'snap-1';
    const runId = 'run-1';
    store.db.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run(snapId, 'sc-a', '{}', 'hash-snap', now);
    store.db.prepare('INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(runId, snapId, 'mock', 'seed1', 'paused', 'preparation', 0, '{}', '{}', null, now, now);
    const srcId = `src_${snapId}_rules`;
    store.db.prepare('INSERT INTO source_documents(id,scenario_snapshot_id,title,text,hash) VALUES(?,?,?,?,?)').run(srcId, snapId, 'Title A', 'hello world chunk text', 'hash-a');
    store.db.prepare('INSERT INTO source_chunks(id,source_document_id,chunk_index,text,start_offset,end_offset) VALUES(?,?,?,?,?,?)').run(`chunk_${snapId}_rules_0`, srcId, 0, 'hello world', 0, 11);
    store.db.prepare('INSERT INTO source_chunks(id,source_document_id,chunk_index,text,start_offset,end_offset) VALUES(?,?,?,?,?,?)').run(`chunk_${snapId}_rules_1`, srcId, 1, 'second chunk', 12, 24);

    // second snapshot/run with different hash
    const snapId2 = 'snap-2';
    const runId2 = 'run-2';
    store.db.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run(snapId2, 'sc-a', '{}', 'hash-snap2', now);
    store.db.prepare('INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(runId2, snapId2, 'mock', 'seed2', 'paused', 'preparation', 0, '{}', '{}', null, now, now);
    const srcId2 = `src_${snapId2}_rules`;
    store.db.prepare('INSERT INTO source_documents(id,scenario_snapshot_id,title,text,hash) VALUES(?,?,?,?,?)').run(srcId2, snapId2, 'Title B', 'other doc', 'hash-b');
    store.db.prepare('INSERT INTO source_chunks(id,source_document_id,chunk_index,text,start_offset,end_offset) VALUES(?,?,?,?,?,?)').run(`chunk_${snapId2}_rules_0`, srcId2, 0, 'other', 0, 5);

    const vA1 = normalizedVector();
    const vA2 = otherVector();
    const vB = normalizedVector();
    // hash-a with 2 segments on two chunks, hash-b with 1 segment
    repo.writeSourceIndex({
      scenarioId: 'sc-a',
      resourceId: 'rules',
      sourceHash: 'hash-a',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [
        { sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 11, inputHash: 'in-a-0', vector: vA1 },
        { sourceChunkIndex: 1, segmentIndex: 0, startOffset: 12, endOffset: 24, inputHash: 'in-a-1', vector: vA2 },
      ],
    });
    repo.writeSourceIndex({
      scenarioId: 'sc-a',
      resourceId: 'rules',
      sourceHash: 'hash-b',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [{ sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'in-b-0', vector: vB }],
    });

    const rowsRun1 = repo.loadRunIndex(runId, 'model-a');
    expect(rowsRun1).toHaveLength(2);
    expect(rowsRun1[0]?.sourceId).toBe(srcId);
    expect(rowsRun1[0]?.chunkIndex).toBe(0);
    expect(rowsRun1[0]?.inputHash).toBe('in-a-0');
    expect(rowsRun1[1]?.chunkIndex).toBe(1);
    expect(rowsRun1[0]?.vector[0]).toBeCloseTo(1, 5);

    const rowsRun2 = repo.loadRunIndex(runId2, 'model-a');
    expect(rowsRun2).toHaveLength(1);
    expect(rowsRun2[0]?.inputHash).toBe('in-b-0');

    // wrong fingerprint yields empty
    expect(repo.loadRunIndex(runId, 'other-model')).toHaveLength(0);
    store.close();
  });

  it('throws invalid_embedding_vector when vector BLOB is corrupt', () => {
    const { store } = makeStore();
    const repo = store.semanticIndex;
    const snapId = 'snap-c';
    const runId = 'run-c';
    const now = new Date().toISOString();
    store.db.prepare('INSERT INTO scenario_snapshots(id,scenario_id,content_json,hash,created_at) VALUES(?,?,?,?,?)').run(snapId, 'sc', '{}', 'h', now);
    store.db.prepare('INSERT INTO runs(id,scenario_snapshot_id,mode,seed,status,phase,step_seq,config_json,state_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(runId, snapId, 'mock', 'seed', 'paused', 'preparation', 0, '{}', '{}', null, now, now);
    store.db.prepare('INSERT INTO source_documents(id,scenario_snapshot_id,title,text,hash) VALUES(?,?,?,?,?)').run(`src_${snapId}_r`, snapId, 'T', 'hello', 'hash-a');
    store.db.prepare('INSERT INTO source_chunks(id,source_document_id,chunk_index,text,start_offset,end_offset) VALUES(?,?,?,?,?,?)').run(`chunk_${snapId}_r_0`, `src_${snapId}_r`, 0, 'hello', 0, 5);
    const v = normalizedVector();
    repo.writeSourceIndex({
      scenarioId: 'sc',
      resourceId: 'r',
      sourceHash: 'hash-a',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [{ sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'in-a', vector: v }],
    });
    // corrupt the vector BLOB (truncate)
    const row = store.db.prepare('SELECT vector FROM embedding_vectors WHERE model_fingerprint=? AND input_hash=?').get('model-a', 'in-a') as { vector: Buffer };
    const corrupted = Buffer.from(row.vector.subarray(0, 10));
    store.db.prepare('UPDATE embedding_vectors SET vector=? WHERE model_fingerprint=? AND input_hash=?').run(corrupted, 'model-a', 'in-a');
    expect(() => repo.loadRunIndex(runId, 'model-a')).toThrow();
    try {
      repo.loadRunIndex(runId, 'model-a');
    } catch (e: unknown) {
      expect((e as { code?: string }).code).toBe('invalid_embedding_vector');
    }
    store.close();
  });

  it('atomic write: failed vector does not leave partial state', () => {
    const { store } = makeStore();
    const repo = store.semanticIndex;
    const bad = new Float32Array(384);
    bad[0] = 1;
    bad[1] = Number.POSITIVE_INFINITY;
    expect(() =>
      repo.writeSourceIndex({
        scenarioId: 'sc',
        resourceId: 'r',
        sourceHash: 'hash-bad',
        modelFingerprint: 'model-a',
        dimensions: 384,
        segments: [
          { sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'in-bad', vector: bad },
        ],
      }),
    ).toThrow();
    expect(repo.indexedResource('sc', 'r', 'model-a')).toBeUndefined();
    expect(repo.vectorCount('model-a')).toBe(0);
    expect(repo.hasCompleteSource('hash-bad', 'model-a')).toBe(false);
    store.close();
  });

  it('rejects mismatched dimensions on vector reuse', () => {
    const { store } = makeStore();
    const repo = store.semanticIndex;
    const v384 = normalizedVector(384);
    repo.writeSourceIndex({
      scenarioId: 's1',
      resourceId: 'r',
      sourceHash: 'hash-x',
      modelFingerprint: 'model-a',
      dimensions: 384,
      segments: [{ sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'in-x', vector: v384 }],
    });
    const v256 = normalizedVector(256);
    expect(() =>
      repo.writeSourceIndex({
        scenarioId: 's2',
        resourceId: 'r',
        sourceHash: 'hash-y',
        modelFingerprint: 'model-a',
        dimensions: 256,
        segments: [{ sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'in-x', vector: v256 }],
      }),
    ).toThrow();
    try {
      repo.writeSourceIndex({
        scenarioId: 's2',
        resourceId: 'r',
        sourceHash: 'hash-y',
        modelFingerprint: 'model-a',
        dimensions: 256,
        segments: [{ sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 5, inputHash: 'in-x', vector: v256 }],
      });
    } catch (e: unknown) {
      expect((e as { code?: string }).code).toBe('invalid_embedding_vector');
    }
    // original state unchanged
    expect(repo.vectorCount('model-a')).toBe(1);
    expect(repo.indexedResource('s2', 'r', 'model-a')).toBeUndefined();
    store.close();
  });

  it('decode validates norm within 0.02', () => {
    const dim = 384;
    const v = new Float32Array(dim);
    // all zeros -> norm 0
    const bufZero = encodeVector(normalizedVector(dim), dim); // we need zeros? encode requires finite but zero vector is normalized? No, encode not check norm, decode does.
    // Create zero vector buffer manually: zeros
    const zeroBuf = Buffer.alloc(dim * 4);
    expect(() => decodeVector(zeroBuf as unknown as Buffer, dim)).toThrow();
    // Create vector with norm 2 (not normalized)
    const big = new Float32Array(dim);
    big[0] = 2;
    const bigBuf = encodeVector(big, dim); // encode passes (finite, correct length) but decode should reject norm
    expect(() => decodeVector(bigBuf as unknown as Buffer, dim)).toThrow();
  });
});
