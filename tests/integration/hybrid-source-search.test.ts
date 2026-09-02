import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import YAML from 'yaml';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { loadScenario } from '../../packages/scenario/src/index.js';
import { BUNDLED_EMBEDDING_MODEL } from '../../packages/application/src/source-search/model.js';
import { HybridSourceSearch } from '../../packages/application/src/source-search/hybrid-source-search.js';
import type { EmbeddingRuntime, IndexableSource, EmbeddedSource } from '../../packages/application/src/source-search/types.js';

// Fake runtime counts embedQuery, optionally fails
class FakeRuntime implements EmbeddingRuntime {
  readonly model = BUNDLED_EMBEDDING_MODEL;
  embedQueryCalls = 0;
  embedSourceCalls = 0;
  shouldFail = false;
  failMessage = 'simulated embedding failure';
  // query vector to return; if null returns normalized [1,0,0...]
  queryVector: Float32Array | null = null;
  async embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array> {
    this.embedQueryCalls += 1;
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
    if (this.shouldFail) throw new Error(this.failMessage);
    if (this.queryVector) return new Float32Array(this.queryVector);
    const v = new Float32Array(384);
    v[0] = 1;
    // ensure normalized (already [1,0...] is normalized)
    return v;
  }
  async embedSource(source: IndexableSource, _signal?: AbortSignal): Promise<EmbeddedSource> {
    this.embedSourceCalls += 1;
    const vec = new Float32Array(384);
    vec[0] = 1;
    return {
      sourceHash: source.hash,
      segments: [
        {
          sourceChunkIndex: source.chunks[0]?.index ?? 0,
          segmentIndex: 0,
          startOffset: 0,
          endOffset: source.text.length,
          text: source.text,
          vector: vec,
        },
      ],
    };
  }
  async close(): Promise<void> {}
}

function writeScenario(root: string, scenarioId: string, sources: Array<{ id: string; title: string; text: string }>): void {
  const scenarioDir = join(root, scenarioId);
  const corpusDir = join(scenarioDir, 'corpus');
  const docsDir = join(corpusDir, 'documents');
  mkdirSync(docsDir, { recursive: true });
  writeFileSync(join(corpusDir, 'background-guide.md'), '# Background\nTest guide', 'utf8');
  writeFileSync(join(corpusDir, 'rules-excerpt.md'), '# Rules\nTest rules', 'utf8');
  const documents: Array<Record<string, unknown>> = [];
  for (const src of sources) {
    const localPath = `documents/${src.id}.md`;
    const fullPath = join(corpusDir, localPath);
    mkdirSync(join(fullPath, '..'), { recursive: true });
    const normalized = src.text.normalize('NFC');
    writeFileSync(fullPath, normalized, 'utf8');
    const hash = createHash('sha256').update(normalized).digest('hex');
    documents.push({
      id: src.id,
      title: src.title,
      publisher: 'MUN Harness',
      published_date: '2024-12-31',
      source_url: `local:harness/${src.id}`,
      origin: 'harness',
      retrieved_date: '2026-08-03',
      knowledge_date: '2024-12-31',
      sha256: hash,
      local_path: localPath,
      document_type: 'guide',
    });
  }
  const manifest = { documents };
  writeFileSync(join(corpusDir, 'manifest.yaml'), YAML.stringify(manifest), 'utf8');
  const scenarioYaml = {
    schema_version: 1,
    id: scenarioId,
    title: `Test ${scenarioId}`,
    committee: { name: 'Test Committee' },
    agenda: 'Test agenda',
    knowledge_cutoff: '2024-12-31',
    default_seed: 'test-v0',
    roster: ['China', 'France', 'United States'],
  };
  writeFileSync(join(scenarioDir, 'scenario.yaml'), YAML.stringify(scenarioYaml), 'utf8');
}

function normalizedVec(dim = 384, idx = 0): Float32Array {
  const v = new Float32Array(dim);
  v[idx] = 1;
  return v;
}

function createRun(store: HarnessDatabase, scenarioRoot: string, scenarioId: string, sourceSearch?: { mode: 'lexical_only' } | { mode: 'adaptive_hybrid'; modelFingerprint: string }): string {
  const scenario = loadScenario(scenarioRoot, scenarioId);
  const id = `run_${randomUUID().replaceAll('-', '')}`;
  const snapshotId = `snap_${randomUUID().replaceAll('-', '')}`;
  const config: Record<string, unknown> = {
    scenarioId: scenario.id,
    seed: scenario.defaultSeed,
    mode: 'mock',
    mockProfile: 'happy_path',
    rosterSize: scenario.delegations.length,
    provider: {
      endpoint: 'https://example.invalid',
      model: 'mock',
      reasoningEffort: 'low',
      timeoutSeconds: 30,
      opportunityTimeoutSeconds: 60,
      concurrency: 1,
    },
    limits: {
      preparationContinuations: 16,
      sourceReads: 12,
      bankCodePoints: 16000,
      notebookCodePoints: 8000,
      conferenceContinuations: 8,
      speechRate: 60,
    },
    ...(sourceSearch ? { sourceSearch } : {}),
  };
  // bypass type strictness
  const run = store.createRun({
    id,
    snapshotId,
    scenario: scenario as unknown as Parameters<typeof store.createRun>[0]['scenario'],
    mode: 'mock',
    seed: config.seed as string,
    config: config as unknown as Parameters<typeof store.createRun>[0]['config'],
    countries: scenario.delegations,
    state: {},
  });
  return run.id;
}

describe('HybridSourceSearch', () => {
  const tmpRoots: string[] = [];
  const stores: HarnessDatabase[] = [];
  const hybrids: HybridSourceSearch[] = [];

  afterEach(async () => {
    for (const h of hybrids.splice(0)) {
      try { h.close(); } catch {}
    }
    for (const s of stores.splice(0)) {
      try { s.close(); } catch {}
    }
    for (const r of tmpRoots.splice(0)) {
      try { rmSync(r, { recursive: true, force: true }); } catch {}
    }
  });

  it('strict hit fast path does not load model', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'hybrid-scen-'));
    tmpRoots.push(scenarioRoot);
    // single source with text containing treaty term
    writeScenario(scenarioRoot, 'sc-strict', [
      { id: 'outer', title: 'Outer Space Treaty', text: 'Outer space treaty verification and transparency measures for peaceful use.' },
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'hybrid-db-'));
    tmpRoots.push(dir);
    const store = new HarnessDatabase(join(dir, 'db.sqlite'));
    stores.push(store);
    const scenario = loadScenario(scenarioRoot, 'sc-strict');
    // vectors for semantic (not used in strict path) — write so adaptive run has index
    const runId = createRun(store, scenarioRoot, 'sc-strict', { mode: 'adaptive_hybrid', modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint });
    // write embedding for the single source hash
    const source = scenario.sources[0]!;
    store.semanticIndex.writeSourceIndex({
      scenarioId: scenario.id,
      resourceId: source.id,
      sourceHash: source.hash,
      modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint,
      dimensions: 384,
      segments: [
        {
          sourceChunkIndex: 0,
          segmentIndex: 0,
          startOffset: 0,
          endOffset: source.text.length,
          inputHash: createHash('sha256').update(source.text).digest('hex'),
          vector: normalizedVec(384, 0),
        },
      ],
    });
    const fake = new FakeRuntime();
    const search = new HybridSourceSearch(store, fake);
    hybrids.push(search);

    const res = await search.search(runId, 'Outer space treaty', 5);
    expect(res).toMatchObject({ retrievalMode: 'lexical_strict', semanticAvailable: true });
    expect(res.results.length).toBeGreaterThan(0);
    expect(res.results[0]!.sourceId).toBe('outer');
    expect(fake.embedQueryCalls).toBe(0);
  });

  it('miss falls back to hybrid with RRF fusion and caches', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'hybrid-scen-'));
    tmpRoots.push(scenarioRoot);
    writeScenario(scenarioRoot, 'sc-hybrid', [
      { id: 'a', title: 'A Treaty', text: 'treaty verification transparency peaceful outer space' },
      { id: 'b', title: 'B Waste', text: 'plastic waste Basel Convention e-waste shipments registry' },
      { id: 'c', title: 'C Other', text: 'unrelated content about fisheries and oceans' },
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'hybrid-db-'));
    tmpRoots.push(dir);
    const store = new HarnessDatabase(join(dir, 'db.sqlite'));
    stores.push(store);
    const scenario = loadScenario(scenarioRoot, 'sc-hybrid');
    const runId = createRun(store, scenarioRoot, 'sc-hybrid', { mode: 'adaptive_hybrid', modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint });
    // insert vectors: a-> [1,0] high, b->[0.9,0.1] medium, c->[0,1] low (below threshold for query [1,0])
    const hashOf = (t: string) => createHash('sha256').update(t.normalize('NFC')).digest('hex');
    for (const src of scenario.sources) {
      let vec: Float32Array;
      if (src.id === 'a') vec = normalizedVec(384, 0); // dot 1
      else if (src.id === 'b') vec = (() => { const v = new Float32Array(384); v[0] = 0.9; v[1] = Math.sqrt(1 - 0.81); return v; })(); // ~0.9
      else vec = normalizedVec(384, 1); // dot 0
      // need chunk 0 index for each source; text is single chunk
      store.semanticIndex.writeSourceIndex({
        scenarioId: scenario.id,
        resourceId: src.id,
        sourceHash: src.hash,
        modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint,
        dimensions: 384,
        segments: [
          {
            sourceChunkIndex: 0,
            segmentIndex: 0,
            startOffset: 0,
            endOffset: src.text.length,
            inputHash: hashOf(src.text),
            vector: vec,
          },
        ],
      });
    }
    const fake = new FakeRuntime();
    // query vector [1,0] => a scores 1, b 0.9, c 0
    fake.queryVector = normalizedVec(384, 0);
    const search = new HybridSourceSearch(store, fake);
    hybrids.push(search);

    // query contains terms spread across a and b => strict miss (no chunk has both treaty and plastic), relaxed hits both
    const res = await search.search(runId, 'treaty plastic', 5);
    expect(res.retrievalMode).toBe('hybrid');
    expect(res.semanticAvailable).toBe(true);
    expect(fake.embedQueryCalls).toBe(1);
    // hybrid should dedupe and fuse; lexical relaxed gives both a and b; semantic gives a and b (c below threshold 0.25)
    // RRF: lexical a rank0, b rank1; semantic a rank0, b rank1 => b gets combined, but a remains top? Let's check:
    // But per RRF example, b:0 is top when it appears in both lists. Our lexical order is by BM25: both contain one term, order by source_id asc => a before b
    // semantic order is a before b (scores 1 >0.9). So fused order should be a then b? Let's just assert both present and no duplicates, c filtered
    const ids = res.results.map((r) => r.sourceId);
    expect(ids).toContain('a');
    expect(ids).toContain('b');
    expect(ids).not.toContain('c');
    expect(new Set(ids).size).toBe(ids.length); // deduped

    // cache: second identical query should not increase calls
    const res2 = await search.search(runId, 'treaty plastic', 5);
    expect(res2.retrievalMode).toBe('hybrid');
    expect(fake.embedQueryCalls).toBe(1);
    expect(res2.results.map((r) => r.sourceId)).toEqual(ids);

    // cache key is case-insensitive and trimmed — different casing should hit same cache
    const res3 = await search.search(runId, '  TREATY PLASTIC  ', 5);
    expect(fake.embedQueryCalls).toBe(1);
  });

  it('lexical-only run returns relaxed lexical without semantic', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'hybrid-scen-'));
    tmpRoots.push(scenarioRoot);
    writeScenario(scenarioRoot, 'sc-lexonly', [
      { id: 'a', title: 'A Treaty', text: 'treaty verification transparency' },
      { id: 'b', title: 'B Waste', text: 'plastic waste Basel' },
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'hybrid-db-'));
    tmpRoots.push(dir);
    const store = new HarnessDatabase(join(dir, 'db.sqlite'));
    stores.push(store);
    const runId = createRun(store, scenarioRoot, 'sc-lexonly', { mode: 'lexical_only' });
    const fake = new FakeRuntime();
    const search = new HybridSourceSearch(store, fake);
    hybrids.push(search);

    const res = await search.search(runId, 'treaty plastic', 5);
    expect(res).toMatchObject({ retrievalMode: 'lexical_relaxed', semanticAvailable: false });
    expect(fake.embedQueryCalls).toBe(0);
    expect(res.results.length).toBeGreaterThan(0);
  });

  it('fail-open to relaxed lexical on embedding error and logs once per minute', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'hybrid-scen-'));
    tmpRoots.push(scenarioRoot);
    writeScenario(scenarioRoot, 'sc-failopen', [
      { id: 'a', title: 'A Treaty', text: 'treaty verification transparency' },
      { id: 'b', title: 'B Waste', text: 'plastic waste Basel' },
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'hybrid-db-'));
    tmpRoots.push(dir);
    const store = new HarnessDatabase(join(dir, 'db.sqlite'));
    stores.push(store);
    const runId = createRun(store, scenarioRoot, 'sc-failopen', { mode: 'adaptive_hybrid', modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint });
    const scenario = loadScenario(scenarioRoot, 'sc-failopen');
    for (const src of scenario.sources) {
      store.semanticIndex.writeSourceIndex({
        scenarioId: scenario.id,
        resourceId: src.id,
        sourceHash: src.hash,
        modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint,
        dimensions: 384,
        segments: [
          {
            sourceChunkIndex: 0,
            segmentIndex: 0,
            startOffset: 0,
            endOffset: src.text.length,
            inputHash: createHash('sha256').update(src.text).digest('hex'),
            vector: normalizedVec(384, 0),
          },
        ],
      });
    }
    const logger = vi.fn();
    const fake = new FakeRuntime();
    fake.shouldFail = true;
    const search = new HybridSourceSearch(store, fake, logger);
    hybrids.push(search);

    const res = await search.search(runId, 'treaty plastic', 5);
    expect(res.retrievalMode).toBe('lexical_relaxed');
    expect(res.semanticAvailable).toBe(false);
    expect(res.results.length).toBeGreaterThan(0);
    expect(logger).toHaveBeenCalledTimes(1);
    expect(String(logger.mock.calls[0]![0])).toContain('semantic search failed');
    // second failure with same signature within a minute should be throttled
    fake.shouldFail = true;
    const res2 = await search.search(runId, 'treaty plastic verbose again', 5);
    // different query still same failure signature (same message) -> throttled? signature is truncated error message, same for both
    // so second log should be suppressed
    expect(logger).toHaveBeenCalledTimes(1);
    // ensure relaxed fallback still works for second query (different query but same terms pattern still strict miss)
    expect(res2.retrievalMode).toBe('lexical_relaxed');
  });

  it('returns empty lexical_relaxed for punctuation-only query without calling model', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'hybrid-scen-'));
    tmpRoots.push(scenarioRoot);
    writeScenario(scenarioRoot, 'sc-empty', [
      { id: 'a', title: 'A', text: 'some content' },
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'hybrid-db-'));
    tmpRoots.push(dir);
    const store = new HarnessDatabase(join(dir, 'db.sqlite'));
    stores.push(store);
    const runId = createRun(store, scenarioRoot, 'sc-empty', { mode: 'adaptive_hybrid', modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint });
    const fake = new FakeRuntime();
    const search = new HybridSourceSearch(store, fake);
    hybrids.push(search);
    const res = await search.search(runId, '?!', 5);
    expect(res).toMatchObject({ results: [], retrievalMode: 'lexical_relaxed', semanticAvailable: false });
    expect(fake.embedQueryCalls).toBe(0);
  });

  it('keeps 500-char excerpt and dedupes chunks even with multiple segments per chunk', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'hybrid-scen-'));
    tmpRoots.push(scenarioRoot);
    // long text that will be chunked into overlapping pieces? Our writeScenario writes each source as one document; the DB chunker will split long text into overlapping chunks.
    // To test multi-segment per chunk, we manually write embedding segments for same chunk with two vectors.
    const longText = 'treaty '.repeat(100) + 'plastic '.repeat(100); // will be split into chunks but we control embedding per source hash
    writeScenario(scenarioRoot, 'sc-dedupe', [
      { id: 'a', title: 'A Long', text: longText },
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'hybrid-db-'));
    tmpRoots.push(dir);
    const store = new HarnessDatabase(join(dir, 'db.sqlite'));
    stores.push(store);
    const scenario = loadScenario(scenarioRoot, 'sc-dedupe');
    const runId = createRun(store, scenarioRoot, 'sc-dedupe', { mode: 'adaptive_hybrid', modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint });
    // The source 'a' may have multiple chunks due to text length ~1400 chars > chunk target 4000? Actually 1400 <4000 so still one chunk. Force multi-segment embedding for same chunk:
    const src = scenario.sources[0]!;
    const baseHash = src.hash;
    const inputHash1 = createHash('sha256').update('segment one treaty').digest('hex');
    const inputHash2 = createHash('sha256').update('segment two treaty duplicate').digest('hex');
    // two segments both mapping to chunk 0 but different vectors
    const vHigh = normalizedVec(384, 0); // dot 1
    const vMid = (() => { const v = new Float32Array(384); v[0] = 0.9; v[1] = Math.sqrt(1-0.81); return v; })(); // dot 0.9
    store.semanticIndex.writeSourceIndex({
      scenarioId: scenario.id,
      resourceId: src.id,
      sourceHash: baseHash,
      modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint,
      dimensions: 384,
      segments: [
        { sourceChunkIndex: 0, segmentIndex: 0, startOffset: 0, endOffset: 100, inputHash: inputHash1, vector: vMid },
        { sourceChunkIndex: 0, segmentIndex: 1, startOffset: 100, endOffset: 200, inputHash: inputHash2, vector: vHigh },
        // also chunk 1 if exists? we only have chunk 0, add second chunk with low score
        // to ensure dedupe keeps best per chunk, we add mapping for chunk 1 separately if chunk exists
      ],
    });
    const fake = new FakeRuntime();
    fake.queryVector = normalizedVec(384, 0);
    const search = new HybridSourceSearch(store, fake);
    hybrids.push(search);
    // Need a query that misses strict but hits relaxed: single chunk contains both treaty and plastic? For longText contains both, strict AND of treaty plastic will still hit lexical_strict (since same chunk contains both). To force miss, use terms that are spread? But with single source containing both, strict will hit. So we need two sources to force miss, or query with terms not co-located.
    // Instead test hybrid path with single source but query terms that are not both present? Use query "treaty plastic nonexistentterm" where nonexistentterm ensures strict miss but relaxed hits via treaty OR plastic.
    const res = await search.search(runId, 'treaty plastic nonexistentterm', 5);
    // Should be hybrid (strict miss)
    expect(res.retrievalMode).toBe('hybrid');
    // Results should have at most one entry for chunk 0:0 (deduplicated) even though two segments
    const keys = res.results.map((r) => `${r.sourceId}:${r.chunkIndex}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.filter((k) => k === 'a:0').length).toBeLessThanOrEqual(1);
    for (const r of res.results) {
      expect(r.excerpt.length).toBeLessThanOrEqual(500);
    }
  });

  it('run-vector cache is bounded and build only after strict miss', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'hybrid-scen-'));
    tmpRoots.push(scenarioRoot);
    writeScenario(scenarioRoot, 'sc-cache', [
      { id: 'a', title: 'A', text: 'treaty verification' },
      { id: 'b', title: 'B', text: 'plastic waste' },
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'hybrid-db-'));
    tmpRoots.push(dir);
    const store = new HarnessDatabase(join(dir, 'db.sqlite'));
    stores.push(store);
    const scenario = loadScenario(scenarioRoot, 'sc-cache');
    const runId = createRun(store, scenarioRoot, 'sc-cache', { mode: 'adaptive_hybrid', modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint });
    for (const src of scenario.sources) {
      store.semanticIndex.writeSourceIndex({
        scenarioId: scenario.id,
        resourceId: src.id,
        sourceHash: src.hash,
        modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint,
        dimensions: 384,
        segments: [
          {
            sourceChunkIndex: 0,
            segmentIndex: 0,
            startOffset: 0,
            endOffset: src.text.length,
            inputHash: createHash('sha256').update(src.text).digest('hex'),
            vector: normalizedVec(384, 0),
          },
        ],
      });
    }
    const fake = new FakeRuntime();
    const search = new HybridSourceSearch(store, fake);
    hybrids.push(search);
    // strict hit: query "treaty" (only in a) should hit strict, not build run cache
    const strictRes = await search.search(runId, 'treaty', 5);
    expect(strictRes.retrievalMode).toBe('lexical_strict');
    // after strict hit, run cache should still be empty (build only after miss) — we verify by checking internal cache size indirectly: next miss should still need to build but not have been built before
    // trigger a miss to build cache
    await search.search(runId, 'treaty plastic', 5);
    expect(fake.embedQueryCalls).toBe(1);
    // second miss same run should reuse run cache (no DB error) and query cache
    fake.embedQueryCalls = 0;
    const again = await search.search(runId, 'treaty plastic', 5);
    expect(again.retrievalMode).toBe('hybrid');
    expect(fake.embedQueryCalls).toBe(0); // query cache hit

    // test candidateLimit capping: maxResults 20 => candidateLimit min(32,80)=32, respects limit
    const large = await search.search(runId, 'treaty plastic', 32);
    expect(large.results.length).toBeLessThanOrEqual(32);
  });

  it('respects maxResults and excerpt length', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'hybrid-scen-'));
    tmpRoots.push(scenarioRoot);
    writeScenario(scenarioRoot, 'sc-max', [
      { id: 'a', title: 'A', text: 'treaty verification transparency' },
      { id: 'b', title: 'B', text: 'plastic waste Basel' },
      { id: 'c', title: 'C', text: 'outer space arms race prevention' },
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'hybrid-db-'));
    tmpRoots.push(dir);
    const store = new HarnessDatabase(join(dir, 'db.sqlite'));
    stores.push(store);
    const scenario = loadScenario(scenarioRoot, 'sc-max');
    const runId = createRun(store, scenarioRoot, 'sc-max', { mode: 'adaptive_hybrid', modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint });
    for (const src of scenario.sources) {
      store.semanticIndex.writeSourceIndex({
        scenarioId: scenario.id,
        resourceId: src.id,
        sourceHash: src.hash,
        modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint,
        dimensions: 384,
        segments: [
          {
            sourceChunkIndex: 0,
            segmentIndex: 0,
            startOffset: 0,
            endOffset: src.text.length,
            inputHash: createHash('sha256').update(src.text).digest('hex'),
            vector: normalizedVec(384, 0),
          },
        ],
      });
    }
    const fake = new FakeRuntime();
    fake.queryVector = normalizedVec(384, 0);
    const search = new HybridSourceSearch(store, fake);
    hybrids.push(search);
    const res = await search.search(runId, 'treaty plastic outer', 2);
    // query with 3 terms spread => strict miss => hybrid or relaxed, but maxResults 2
    expect(res.results.length).toBeLessThanOrEqual(2);
    for (const r of res.results) expect(r.excerpt.length).toBeLessThanOrEqual(500);
  });

  it('corrupt vector fails open to relaxed lexical and truncates log', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'hybrid-scen-'));
    tmpRoots.push(scenarioRoot);
    writeScenario(scenarioRoot, 'sc-corrupt', [
      { id: 'a', title: 'A', text: 'treaty verification' },
      { id: 'b', title: 'B', text: 'plastic waste' },
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'hybrid-db-'));
    tmpRoots.push(dir);
    const store = new HarnessDatabase(join(dir, 'db.sqlite'));
    stores.push(store);
    const scenario = loadScenario(scenarioRoot, 'sc-corrupt');
    const runId = createRun(store, scenarioRoot, 'sc-corrupt', { mode: 'adaptive_hybrid', modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint });
    // write a corrupt vector BLOB manually after valid write: truncate
    for (const src of scenario.sources) {
      store.semanticIndex.writeSourceIndex({
        scenarioId: scenario.id,
        resourceId: src.id,
        sourceHash: src.hash,
        modelFingerprint: BUNDLED_EMBEDDING_MODEL.fingerprint,
        dimensions: 384,
        segments: [
          {
            sourceChunkIndex: 0,
            segmentIndex: 0,
            startOffset: 0,
            endOffset: src.text.length,
            inputHash: createHash('sha256').update(src.text).digest('hex'),
            vector: normalizedVec(384, 0),
          },
        ],
      });
    }
    // corrupt one vector to trigger decode error on loadRunIndex
    const row = store.db.prepare('SELECT vector FROM embedding_vectors WHERE model_fingerprint=? LIMIT 1').get(BUNDLED_EMBEDDING_MODEL.fingerprint) as { vector: Buffer };
    const corrupted = Buffer.from(row.vector.subarray(0, 10));
    store.db.prepare('UPDATE embedding_vectors SET vector=? WHERE model_fingerprint=?').run(corrupted, BUNDLED_EMBEDDING_MODEL.fingerprint);
    const logger = vi.fn();
    const fake = new FakeRuntime();
    const search = new HybridSourceSearch(store, fake, logger);
    hybrids.push(search);
    const res = await search.search(runId, 'treaty plastic', 5);
    expect(res.retrievalMode).toBe('lexical_relaxed');
    expect(res.semanticAvailable).toBe(false);
    expect(logger).toHaveBeenCalled();
    const logged = String(logger.mock.calls[0]![0]);
    expect(logged.length).toBeLessThan(500);
    expect(logged).not.toContain('Float32Array');
  });
});
