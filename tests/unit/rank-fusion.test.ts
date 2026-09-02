import { describe, expect, it } from 'vitest';
import { cosineTopChunks, reciprocalRankFuse } from '../../packages/application/src/source-search/rank-fusion.js';

describe('source ranking', () => {
  it('exact-scans normalized vectors and keeps the best segment per chunk', () => {
    const query = new Float32Array([1, 0]);
    const vectors = new Float32Array([1, 0, 0.9, 0.1, 0, 1]);
    const metadata = [
      { key: 'a:0', sourceId: 'a', title: 'A', chunkIndex: 0, text: 'first' },
      { key: 'a:0', sourceId: 'a', title: 'A', chunkIndex: 0, text: 'duplicate segment' },
      { key: 'b:0', sourceId: 'b', title: 'B', chunkIndex: 0, text: 'other' },
    ];
    expect(cosineTopChunks(query, vectors, metadata, 2, 0.25)).toEqual([
      expect.objectContaining({ key: 'a:0' }),
    ]);
  });

  it('uses stable weighted RRF and deduplicates chunks', () => {
    const fused = reciprocalRankFuse(
      [{ key: 'a:0' }, { key: 'b:0' }],
      [{ key: 'b:0' }, { key: 'c:0' }],
      { k: 60, lexicalWeight: 1, semanticWeight: 0.85 },
    );
    expect(fused.map((item) => item.key)).toEqual(['b:0', 'a:0', 'c:0']);
  });

  it('filters by threshold and respects limit', () => {
    const query = new Float32Array([1, 0]);
    // 4 vectors: dota 1, 0.3, 0.2, 0
    const vectors = new Float32Array([1, 0, 0.3, 0.95, 0.2, 0.97, 0, 1]);
    const metadata = [
      { key: 'a:0', sourceId: 'a', title: 'A', chunkIndex: 0, text: 't0' },
      { key: 'b:0', sourceId: 'b', title: 'B', chunkIndex: 0, text: 't1' },
      { key: 'c:0', sourceId: 'c', title: 'C', chunkIndex: 0, text: 't2' },
      { key: 'd:0', sourceId: 'd', title: 'D', chunkIndex: 0, text: 't3' },
    ];
    const res = cosineTopChunks(query, vectors, metadata, 10, 0.25);
    // 0.2 and 0 are below 0.25, so only a:0 (1) and b:0 (0.3) pass
    expect(res.map((r) => r.key)).toEqual(['a:0', 'b:0']);
    const limited = cosineTopChunks(query, vectors, metadata, 1, 0.25);
    expect(limited).toHaveLength(1);
    expect(limited[0]!.key).toBe('a:0');
  });

  it('throws on vectors length mismatch', () => {
    const query = new Float32Array([1, 0, 0]);
    const vectors = new Float32Array([1, 0]); // 1*3 expected 3
    const metadata = [{ key: 'a:0', sourceId: 'a', title: 'A', chunkIndex: 0, text: 't' }];
    expect(() => cosineTopChunks(query, vectors, metadata as unknown as Array<{ key: string; sourceId: string; title: string; chunkIndex: number; text: string }>, 10, 0.25)).toThrow();
  });

  it('sorts semantic ties by sourceId then chunkIndex', () => {
    const query = new Float32Array([1, 0]);
    // two vectors both dot=1 for c:1 and b:0 and a:0 => same score
    const vectors = new Float32Array([1, 0, 1, 0, 1, 0]);
    const metadata = [
      { key: 'c:1', sourceId: 'c', title: 'C', chunkIndex: 1, text: 't' },
      { key: 'a:0', sourceId: 'a', title: 'A', chunkIndex: 0, text: 't' },
      { key: 'b:0', sourceId: 'b', title: 'B', chunkIndex: 0, text: 't' },
    ];
    const res = cosineTopChunks(query, vectors, metadata, 10, 0.25);
    expect(res.map((r) => r.key)).toEqual(['a:0', 'b:0', 'c:1']);
  });
});
