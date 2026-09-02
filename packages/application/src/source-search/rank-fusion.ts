export type RankedCandidate = {
  key: string;
  sourceId: string;
  title: string;
  chunkIndex: number;
  text: string;
  excerpt?: string;
  score?: number;
  [k: string]: unknown;
};

/**
 * Exact cosine scan over normalized vectors.
 * - vectors.length must equal metadata.length * query.length
 * - discards segments below threshold
 * - deduplicates by key, keeping highest dot per chunk
 * - sorts descending score, ties by sourceId then chunkIndex
 */
export function cosineTopChunks(
  query: Float32Array,
  vectors: Float32Array,
  metadata: Array<{
    key: string;
    sourceId: string;
    title: string;
    chunkIndex: number;
    text: string;
    excerpt?: string;
    [k: string]: unknown;
  }>,
  limit: number,
  threshold: number,
): RankedCandidate[] {
  if (vectors.length !== metadata.length * query.length) {
    throw Object.assign(new Error('vectors length mismatch'), { code: 'invalid_vectors' });
  }
  const dim = query.length;
  if (dim === 0 || metadata.length === 0 || limit <= 0) return [];
  const best = new Map<string, RankedCandidate & { score: number }>();
  for (let i = 0; i < metadata.length; i += 1) {
    const meta = metadata[i]!;
    const off = i * dim;
    let dot = 0;
    for (let j = 0; j < dim; j += 1) {
      dot += (query[j] ?? 0) * (vectors[off + j] ?? 0);
    }
    if (dot < threshold) continue;
    const existing = best.get(meta.key);
    if (!existing || dot > (existing.score ?? -Infinity)) {
      const excerpt = (meta.excerpt as string | undefined) ?? meta.text.slice(0, 500);
      const candidate: RankedCandidate & { score: number } = {
        ...meta,
        excerpt,
        score: dot,
      };
      best.set(meta.key, candidate);
    }
  }
  const entries = [...best.values()];
  entries.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const cmp = String(a.sourceId).localeCompare(String(b.sourceId));
    if (cmp !== 0) return cmp;
    return Number(a.chunkIndex) - Number(b.chunkIndex);
  });
  return entries.slice(0, limit);
}

/**
 * Weighted Reciprocal Rank Fusion.
 * lexicalContribution = lexicalWeight/(k+rank+1)
 * semanticContribution = semanticWeight/(k+rank+1)
 * Merges by key, sorts descending total score, ties by sourceId/chunkIndex.
 */
export function reciprocalRankFuse(
  lexical: Array<{ key: string; sourceId?: string; chunkIndex?: number; [k: string]: unknown }>,
  semantic: Array<{ key: string; sourceId?: string; chunkIndex?: number; [k: string]: unknown }>,
  options: { k: number; lexicalWeight: number; semanticWeight: number },
): Array<{ key: string; sourceId: string; chunkIndex: number; [k: string]: unknown }> {
  const { k, lexicalWeight, semanticWeight } = options;
  const scores = new Map<string, { candidate: Record<string, unknown>; score: number }>();
  const add = (items: Array<{ key: string; [k: string]: unknown }>, weight: number) => {
    for (let rank = 0; rank < items.length; rank += 1) {
      const item = items[rank]! as Record<string, unknown> & { key: string };
      const contribution = weight / (k + rank + 1);
      const existing = scores.get(item.key);
      if (existing) {
        existing.score += contribution;
      } else {
        // clone to avoid mutating caller
        scores.set(item.key, { candidate: { ...item }, score: contribution });
      }
    }
  };
  add(lexical as Array<{ key: string; [k: string]: unknown }>, lexicalWeight);
  add(semantic as Array<{ key: string; [k: string]: unknown }>, semanticWeight);
  const entries = [...scores.values()];
  entries.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aId = (a.candidate.sourceId as string | undefined) ?? String((a.candidate.key as string | undefined) ?? '').split(':')[0] ?? '';
    const bId = (b.candidate.sourceId as string | undefined) ?? String((b.candidate.key as string | undefined) ?? '').split(':')[0] ?? '';
    const cmp = String(aId).localeCompare(String(bId));
    if (cmp !== 0) return cmp;
    const aChunkRaw = a.candidate.chunkIndex as number | undefined;
    const bChunkRaw = b.candidate.chunkIndex as number | undefined;
    const aChunk = aChunkRaw ?? Number(String(a.candidate.key as string).split(':')[1] ?? '0');
    const bChunk = bChunkRaw ?? Number(String(b.candidate.key as string).split(':')[1] ?? '0');
    return Number(aChunk) - Number(bChunk);
  });
  return entries.map((e) => e.candidate as { key: string; sourceId: string; chunkIndex: number; [k: string]: unknown });
}
