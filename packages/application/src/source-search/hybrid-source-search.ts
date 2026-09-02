import { buildLexicalQueries } from './lexical-query.js';
import { cosineTopChunks, reciprocalRankFuse } from './rank-fusion.js';
import type { HarnessDatabase } from '../../../persistence/src/index.js';
import type { EmbeddingRuntime } from './types.js';

export type SourceSearchResult = {
  results: Array<{ sourceId: string; title: string; chunkIndex: number; excerpt: string }>;
  retrievalMode: 'lexical_strict' | 'lexical_relaxed' | 'hybrid';
  semanticAvailable: boolean;
};

type RunCacheEntry = {
  vectors: Float32Array;
  metadata: Array<{
    key: string;
    sourceId: string;
    title: string;
    chunkIndex: number;
    text: string;
    excerpt: string;
    [k: string]: unknown;
  }>;
  lastUsed: number;
};

type QueryCacheEntry = {
  vector: Float32Array;
  lastUsed: number;
};

/**
 * Adaptive hybrid search:
 * - strict FTS fast path (no model)
 * - on miss: relaxed FTS + semantic exact cosine + RRF k=60 weights 1.0/0.85
 * - dedupe by chunk, top N, fail-open to relaxed lexical
 * - bounded LRU caches for query vectors (64, TTL 10m) and run vectors (4, TTL 5m)
 */
export class HybridSourceSearch {
  private readonly queryCache = new Map<string, QueryCacheEntry>();
  private readonly runCache = new Map<string, RunCacheEntry>();
  private readonly failureLog = new Map<string, number>();
  private maintenanceTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: HarnessDatabase,
    private readonly runtime: EmbeddingRuntime,
    private readonly logger: (msg: string) => void = console.warn,
  ) {
    // one unref'd maintenance timer prunes expired entries every 60s
    const timer = setInterval(() => this.pruneExpired(), 60_000);
    if (typeof (timer as unknown as { unref?: () => void }).unref === 'function') {
      (timer as unknown as { unref: () => void }).unref();
    }
    this.maintenanceTimer = timer;
  }

  async search(
    runId: string,
    query: string,
    maxResults: number,
    signal?: AbortSignal,
  ): Promise<SourceSearchResult> {
    const queries = buildLexicalQueries(query);
    if (queries.strict === '') {
      return { results: [], retrievalMode: 'lexical_relaxed', semanticAvailable: false };
    }

    // strict fast path — never loads model
    const strict = this.store.scenarios.searchSourcesLexical(runId, queries.strict, maxResults);
    if (strict.length > 0) {
      return this.toResult(strict, 'lexical_strict', this.semanticEnabled(runId));
    }

    const candidateLimit = Math.min(32, maxResults * 4);
    const relaxed = this.store.scenarios.searchSourcesLexical(runId, queries.relaxed, candidateLimit);
    const run = this.store.getRun(runId);
    const sourceSearch = (run?.config as Record<string, unknown> | undefined)?.sourceSearch as
      | { mode: 'lexical_only' }
      | { mode: 'adaptive_hybrid'; modelFingerprint: string }
      | undefined;

    if (sourceSearch?.mode !== 'adaptive_hybrid') {
      return this.toResult(relaxed.slice(0, maxResults), 'lexical_relaxed', false);
    }

    this.pruneExpired();

    try {
      const queryVector = await this.queryVector(query, sourceSearch.modelFingerprint, signal);
      const index = this.runIndex(runId, sourceSearch.modelFingerprint);
      // if no vectors available, fall back to lexical (still hybrid mode but no semantic data)
      // treat empty semantic as lexical fallback with semanticAvailable false? plan says hybrid when semantic succeeds
      // if empty vectors, cosine will be empty and fusion is lexical-only, but still hybrid mode
      // we return hybrid if we attempted semantic successfully
      const semantic = index.vectors.length === 0
        ? []
        : cosineTopChunks(queryVector, index.vectors, index.metadata as unknown as Array<{ key: string; sourceId: string; title: string; chunkIndex: number; text: string; [k: string]: unknown }>, candidateLimit, 0.25);
      const fused = reciprocalRankFuse(
        this.lexicalCandidates(relaxed),
        semantic as unknown as Array<{ key: string; sourceId: string; chunkIndex: number; [k: string]: unknown }>,
        { k: 60, lexicalWeight: 1, semanticWeight: 0.85 },
      );
      // if semantic produced candidates, hybrid; otherwise still hybrid per spec? plan says hybrid when fallback invoked
      // use hybrid mode when adaptive and strict miss (semantic path taken), even if semantic empty after threshold
      return this.toResult(fused.slice(0, maxResults), 'hybrid', true);
    } catch (error) {
      this.onSemanticFailure(error);
      return this.toResult(relaxed.slice(0, maxResults), 'lexical_relaxed', false);
    }
  }

  // test helpers — not for use in request handlers
  clearCaches(): void {
    this.queryCache.clear();
    this.runCache.clear();
  }

  close(): void {
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = undefined;
    }
    this.queryCache.clear();
    this.runCache.clear();
    this.failureLog.clear();
  }

  // --- internal ---

  private semanticEnabled(runId: string): boolean {
    const run = this.store.getRun(runId);
    const cfg = (run?.config as Record<string, unknown> | undefined)?.sourceSearch as { mode?: string } | undefined;
    return cfg?.mode === 'adaptive_hybrid';
  }

  private lexicalCandidates(
    rows: Array<{ source_id: string; title: string; chunk_index: number; text: string; rank: number }>,
  ): Array<{ key: string; sourceId: string; title: string; chunkIndex: number; excerpt: string; text: string; rank: number }> {
    return rows.map((row) => {
      const sourceId = String(row.source_id).slice(String(row.source_id).lastIndexOf('_') + 1);
      const key = `${sourceId}:${row.chunk_index}`;
      return {
        key,
        sourceId,
        title: String(row.title),
        chunkIndex: Number(row.chunk_index),
        excerpt: String(row.text).slice(0, 500),
        text: String(row.text),
        rank: Number(row.rank),
      };
    });
  }

  private async queryVector(query: string, modelFingerprint: string, signal?: AbortSignal): Promise<Float32Array> {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    const cacheKey = `${modelFingerprint}\0${normalizedQuery}`;
    const now = Date.now();
    const TTL_QUERY_MS = 10 * 60_000;

    const cached = this.queryCache.get(cacheKey);
    if (cached) {
      if (now - cached.lastUsed < TTL_QUERY_MS) {
        // update LRU timestamp
        cached.lastUsed = now;
        // move to end for LRU ordering (Map preserves insertion order)
        this.queryCache.delete(cacheKey);
        this.queryCache.set(cacheKey, cached);
        return new Float32Array(cached.vector);
      } else {
        this.queryCache.delete(cacheKey);
      }
    }

    // prune before insert
    this.pruneQueryCache(now);

    const vector = await this.runtime.embedQuery(query, signal);
    // copy for cache
    const copy = new Float32Array(vector);
    const entry: QueryCacheEntry = { vector: copy, lastUsed: now };
    this.queryCache.set(cacheKey, entry);
    // enforce max 64 LRU
    if (this.queryCache.size > 64) {
      // evict least recently used (smallest lastUsed)
      let lruKey: string | undefined;
      let lruTime = Infinity;
      for (const [k, v] of this.queryCache) {
        if (v.lastUsed < lruTime) {
          lruTime = v.lastUsed;
          lruKey = k;
        }
      }
      if (lruKey !== undefined) this.queryCache.delete(lruKey);
    }
    return new Float32Array(copy);
  }

  private runIndex(runId: string, modelFingerprint: string): RunCacheEntry {
    const key = `${runId}\0${modelFingerprint}`;
    const now = Date.now();
    const TTL_RUN_MS = 5 * 60_000;
    const cached = this.runCache.get(key);
    if (cached) {
      if (now - cached.lastUsed < TTL_RUN_MS) {
        cached.lastUsed = now;
        this.runCache.delete(key);
        this.runCache.set(key, cached);
        return cached;
      }
      this.runCache.delete(key);
    }

    this.pruneRunCache(now);

    // Build only after strict miss (caller ensures). LoadRunIndex returns per-segment rows.
    const rows = this.store.semanticIndex.loadRunIndex(runId, modelFingerprint);
    if (rows.length === 0) {
      const empty: RunCacheEntry = { vectors: new Float32Array(0), metadata: [], lastUsed: now };
      this.runCache.set(key, empty);
      if (this.runCache.size > 4) this.evictRunLRU();
      return empty;
    }

    // vectors are normalized 384 dims; use first row's vector length as dim
    const dim = rows[0]!.vector.length;
    const vectors = new Float32Array(rows.length * dim);
    const metadata: RunCacheEntry['metadata'] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const off = i * dim;
      vectors.set(row.vector, off);
      const logicalId = String(row.sourceId).includes('_')
        ? String(row.sourceId).slice(String(row.sourceId).lastIndexOf('_') + 1)
        : String(row.sourceId);
      const keyMeta = `${logicalId}:${row.chunkIndex}`;
      metadata.push({
        key: keyMeta,
        sourceId: logicalId,
        title: String(row.title),
        chunkIndex: Number(row.chunkIndex),
        text: String(row.text),
        excerpt: String(row.text).slice(0, 500),
      });
    }

    const entry: RunCacheEntry = { vectors, metadata, lastUsed: now };
    this.runCache.set(key, entry);
    if (this.runCache.size > 4) this.evictRunLRU();
    return entry;
  }

  private evictRunLRU(): void {
    let lruKey: string | undefined;
    let lruTime = Infinity;
    for (const [k, v] of this.runCache) {
      if (v.lastUsed < lruTime) {
        lruTime = v.lastUsed;
        lruKey = k;
      }
    }
    if (lruKey !== undefined) this.runCache.delete(lruKey);
  }

  private pruneQueryCache(now: number): void {
    const TTL = 10 * 60_000;
    for (const [k, v] of [...this.queryCache.entries()]) {
      if (now - v.lastUsed >= TTL) this.queryCache.delete(k);
    }
  }

  private pruneRunCache(now: number): void {
    const TTL = 5 * 60_000;
    for (const [k, v] of [...this.runCache.entries()]) {
      if (now - v.lastUsed >= TTL) this.runCache.delete(k);
    }
  }

  private pruneExpired(): void {
    const now = Date.now();
    this.pruneQueryCache(now);
    this.pruneRunCache(now);
    // prune failure log older than 1 minute
    const FAILURE_TTL = 60_000;
    for (const [sig, ts] of [...this.failureLog.entries()]) {
      if (now - ts >= FAILURE_TTL) this.failureLog.delete(sig);
    }
  }

  private toResult(
    items: Array<Record<string, unknown>>,
    retrievalMode: SourceSearchResult['retrievalMode'],
    semanticAvailable: boolean,
  ): SourceSearchResult {
    const results = items.map((item) => {
      const rec = item as Record<string, unknown>;
      if ('source_id' in rec) {
        const sourceId = String(rec.source_id as string).slice(String(rec.source_id as string).lastIndexOf('_') + 1);
        return {
          sourceId,
          title: String(rec.title as string),
          chunkIndex: Number(rec.chunk_index as number),
          excerpt: String(rec.text as string).slice(0, 500),
        };
      }
      // fused candidate
      const sourceId = (rec.sourceId as string | undefined) ?? String((rec.key as string | undefined) ?? '').split(':')[0] ?? '';
      const title = (rec.title as string | undefined) ?? '';
      const chunkIndexRaw = rec.chunkIndex as number | undefined;
      const chunkIndex = chunkIndexRaw ?? Number(String(rec.key as string).split(':')[1] ?? '0');
      const excerpt = (rec.excerpt as string | undefined) ?? String((rec.text as string | undefined) ?? '').slice(0, 500);
      return {
        sourceId: String(sourceId),
        title: String(title),
        chunkIndex: Number(chunkIndex),
        excerpt: String(excerpt).slice(0, 500),
      };
    });
    return { results, retrievalMode, semanticAvailable };
  }

  private onSemanticFailure(error: unknown): void {
    const raw = error instanceof Error ? (error.message ?? String(error)) : String(error);
    // include code if present
    const code = (error as { code?: unknown })?.code;
    const withCode = code ? `${String(code)}: ${raw}` : raw;
    const truncated = withCode.length > 200 ? withCode.slice(0, 200) : withCode;
    const signature = truncated;
    const now = Date.now();
    const last = this.failureLog.get(signature);
    if (last !== undefined && now - last < 60_000) return;
    this.failureLog.set(signature, now);
    try {
      this.logger(`[hybrid-source-search] semantic search failed: ${truncated}`);
    } catch {}
  }
}
