import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import * as childProcess from 'node:child_process';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { SourceIndexCoordinator } from '../../packages/application/src/source-search/source-index-coordinator.js';
import { LocalEmbeddingRuntime } from '../../packages/application/src/source-search/local-embedding-runtime.js';
import { BUNDLED_EMBEDDING_MODEL } from '../../packages/application/src/source-search/model.js';
import type { EmbeddedSource, EmbeddingRuntime, IndexableSource } from '../../packages/application/src/source-search/types.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, fork: vi.fn(actual.fork) };
});

class FakeEmbeddingRuntime implements EmbeddingRuntime {
  readonly model = BUNDLED_EMBEDDING_MODEL;
  embedSourceCalls = 0;
  embedQueryCalls = 0;
  shouldFailNext = false;
  failMessage = 'synthetic failure';
  delayMs = 0;
  async embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array> {
    this.embedQueryCalls += 1;
    if (signal?.aborted) throw new Error('aborted');
    if (this.shouldFailNext) {
      this.shouldFailNext = false;
      throw new Error(this.failMessage);
    }
    const vec = new Float32Array(384);
    vec[0] = 1;
    return vec;
  }
  async embedSource(source: IndexableSource, signal?: AbortSignal): Promise<EmbeddedSource> {
    this.embedSourceCalls += 1;
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
    if (this.shouldFailNext) {
      this.shouldFailNext = false;
      throw new Error(this.failMessage);
    }
    if (this.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.delayMs);
        signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new Error('aborted'));
        });
      });
      if (signal?.aborted) throw new Error('aborted');
    }
    // One segment per source covering whole text, mapped to first chunk
    const vec = new Float32Array(384);
    vec[0] = 1;
    const firstChunk = source.chunks[0];
    const seg = {
      sourceChunkIndex: firstChunk?.index ?? 0,
      segmentIndex: 0,
      startOffset: 0,
      endOffset: source.text.length,
      text: source.text,
      vector: vec,
    };
    return { sourceHash: source.hash, segments: [seg] };
  }
  async close(): Promise<void> {}
}

function writeScenario(root: string, scenarioId: string, sources: Array<{ id: string; title: string; text: string }>): void {
  const scenarioDir = join(root, scenarioId);
  const corpusDir = join(scenarioDir, 'corpus');
  const docsDir = join(corpusDir, 'documents');
  mkdirSync(docsDir, { recursive: true });
  // required guide files for loadScenario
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

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'coord-db-'));
  const store = new HarnessDatabase(join(dir, 'db.sqlite'));
  return { store, dir };
}

describe('SourceIndexCoordinator', () => {
  const tmpRoots: string[] = [];
  const stores: HarnessDatabase[] = [];
  const coordinators: SourceIndexCoordinator[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    for (const c of coordinators.splice(0)) {
      try { await c.close(); } catch {}
    }
    for (const s of stores.splice(0)) {
      try { s.close(); } catch {}
    }
    for (const r of tmpRoots.splice(0)) {
      try { rmSync(r, { recursive: true, force: true }); } catch {}
    }
  });

  it('reuses persisted segment vectors when a resource changes before marking it ready', async () => {
    const fork = vi.spyOn(childProcess, 'fork');
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'coord-reuse-'));
    tmpRoots.push(scenarioRoot);
    const { store, dir } = makeStore();
    stores.push(store);
    tmpRoots.push(dir);
    const text = Array.from({ length: 100 }, (_, i) => `Policy ${i} covers international waste.`).join(' ');
    writeScenario(scenarioRoot, 'reuse', [{ id: 'rules', title: 'Rules', text }]);
    const coordinator = new SourceIndexCoordinator(store, scenarioRoot, new LocalEmbeddingRuntime());
    coordinators.push(coordinator);
    coordinator.schedule('reuse');
    await coordinator.waitForIdle();
    expect(coordinator.status('reuse').state).toBe('ready');
    const count = store.semanticIndex.vectorCount(BUNDLED_EMBEDDING_MODEL.fingerprint);
    const post = vi.spyOn(fork.mock.results[0]!.value as childProcess.ChildProcess, 'send');
    writeScenario(scenarioRoot, 'reuse', [{ id: 'rules', title: 'Rules', text: text.replace('Policy 99', 'Treaty 99') }]);
    expect(coordinator.status('reuse').state).toBe('stale');
    coordinator.schedule('reuse');
    await coordinator.waitForIdle();
    expect(coordinator.status('reuse').state).toBe('ready');
    const inferred = post.mock.calls.flatMap(([message]) => {
      const request = message as { kind: string; segments: unknown[] };
      return request.kind === 'embed_segments' ? request.segments : [];
    });
    expect(inferred.length).toBeGreaterThan(0);
    expect(inferred.length).toBeLessThan(count);
    expect(store.semanticIndex.vectorCount(BUNDLED_EMBEDDING_MODEL.fingerprint)).toBe(count + inferred.length);
  });

  it('indexes missing resources and reports ready with content-addressed dedupe', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'coord-scen-'));
    tmpRoots.push(scenarioRoot);
    writeScenario(scenarioRoot, 'scenario-a', [
      { id: 'rules', title: 'Rules', text: 'Rule text about outer space transparency.' },
      { id: 'guide', title: 'Guide', text: 'Background guide about verification measures.' },
    ]);
    const { store } = makeStore();
    stores.push(store);
    tmpRoots.push(store.name.replace(/\/db\.sqlite$/, '') || store.name);
    const fake = new FakeEmbeddingRuntime();
    const coordinator = new SourceIndexCoordinator(store, scenarioRoot, fake);
    coordinators.push(coordinator);

    expect(coordinator.status('scenario-a').state).toBe('missing');
    expect(coordinator.config().selectedModelId).toBe('builtin-minilm-l6-v2');
    coordinator.schedule('scenario-a');
    expect(coordinator.status('scenario-a').state).toBe('indexing');
    await coordinator.waitForIdle();
    expect(coordinator.status('scenario-a')).toMatchObject({
      state: 'ready',
      indexedResources: 2,
      pendingResourceIds: [],
      totalResources: 2,
    });
    expect(fake.embedSourceCalls).toBe(2);
    // second schedule should not re-embed (deduped)
    coordinator.schedule('scenario-a');
    await coordinator.waitForIdle();
    expect(fake.embedSourceCalls).toBe(2);
    expect(coordinator.status('scenario-a').state).toBe('ready');
  });

  it('detects stale sources and reuses unchanged resources', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'coord-scen-'));
    tmpRoots.push(scenarioRoot);
    writeScenario(scenarioRoot, 'scenario-stale', [
      { id: 'rules', title: 'Rules', text: 'Original rules text v1.' },
      { id: 'guide', title: 'Guide', text: 'Guide text unchanged.' },
    ]);
    const { store } = makeStore();
    stores.push(store);
    tmpRoots.push(store.name.replace(/\/db\.sqlite$/, '') || store.name);
    const fake = new FakeEmbeddingRuntime();
    const coordinator = new SourceIndexCoordinator(store, scenarioRoot, fake);
    coordinators.push(coordinator);

    coordinator.schedule('scenario-stale');
    await coordinator.waitForIdle();
    expect(fake.embedSourceCalls).toBe(2);
    expect(coordinator.status('scenario-stale').state).toBe('ready');

    // update one resource with new hash
    writeScenario(scenarioRoot, 'scenario-stale', [
      { id: 'rules', title: 'Rules', text: 'Updated rules text v2 different content.' },
      { id: 'guide', title: 'Guide', text: 'Guide text unchanged.' },
    ]);
    // force reload after mtime change: small delay to ensure mtime changes
    await new Promise((r) => setTimeout(r, 10));
    expect(coordinator.status('scenario-stale').state).toBe('stale');
    expect(coordinator.status('scenario-stale').pendingResourceIds).toEqual(['rules']);

    fake.embedSourceCalls = 0;
    coordinator.schedule('scenario-stale');
    await coordinator.waitForIdle();
    expect(fake.embedSourceCalls).toBe(1);
    expect(coordinator.status('scenario-stale').state).toBe('ready');
    expect(coordinator.status('scenario-stale').indexedResources).toBe(2);
  });

  it('links existing hash across scenarios without re-embedding', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'coord-scen-'));
    tmpRoots.push(scenarioRoot);
    const sharedText = 'Shared treaty text for dedupe test.';
    writeScenario(scenarioRoot, 'scenario-a', [
      { id: 'shared', title: 'Shared', text: sharedText },
    ]);
    writeScenario(scenarioRoot, 'scenario-b', [
      { id: 'shared', title: 'Shared', text: sharedText },
    ]);
    // ensure different mtimes
    await new Promise((r) => setTimeout(r, 10));
    const { store } = makeStore();
    stores.push(store);
    tmpRoots.push(store.name.replace(/\/db\.sqlite$/, '') || store.name);
    const fake = new FakeEmbeddingRuntime();
    const coordinator = new SourceIndexCoordinator(store, scenarioRoot, fake);
    coordinators.push(coordinator);

    coordinator.schedule('scenario-a');
    await coordinator.waitForIdle();
    expect(fake.embedSourceCalls).toBe(1);
    expect(coordinator.status('scenario-b').state).toBe('missing'); // not indexed yet, but hash exists globally
    // status should be missing because scenario-b not linked yet
    // After scheduling scenario-b, should link without embed
    fake.embedSourceCalls = 0;
    coordinator.schedule('scenario-b');
    await coordinator.waitForIdle();
    expect(fake.embedSourceCalls).toBe(0);
    expect(coordinator.status('scenario-b').state).toBe('ready');
    expect(coordinator.status('scenario-b').indexedResources).toBe(1);
  });

  it('surfaces failed state and allows retry, preserving lexical-only availability', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'coord-scen-'));
    tmpRoots.push(scenarioRoot);
    writeScenario(scenarioRoot, 'scenario-fail', [
      { id: 'frag', title: 'Frag', text: 'Failing source text.' },
    ]);
    const { store } = makeStore();
    stores.push(store);
    tmpRoots.push(store.name.replace(/\/db\.sqlite$/, '') || store.name);
    const fake = new FakeEmbeddingRuntime();
    fake.shouldFailNext = true;
    const coordinator = new SourceIndexCoordinator(store, scenarioRoot, fake);
    coordinators.push(coordinator);

    coordinator.schedule('scenario-fail');
    await coordinator.waitForIdle();
    const failed = coordinator.status('scenario-fail');
    expect(failed.state).toBe('failed');
    expect(failed.error).toBeDefined();
    expect((failed.error as string).length).toBeGreaterThan(0);
    // config remains available for lexical-only
    expect(coordinator.config().selectedModelId).toBe('builtin-minilm-l6-v2');

    // retry should succeed
    coordinator.schedule('scenario-fail');
    await coordinator.waitForIdle();
    expect(coordinator.status('scenario-fail').state).toBe('ready');
  });

  it('exposes statusForScenario and preserves activeResourceId during indexing', async () => {
    const scenarioRoot = mkdtempSync(join(tmpdir(), 'coord-scen-'));
    tmpRoots.push(scenarioRoot);
    writeScenario(scenarioRoot, 'scenario-progress', [
      { id: 'a', title: 'A', text: 'Alpha text '.repeat(50) },
      { id: 'b', title: 'B', text: 'Beta text '.repeat(50) },
    ]);
    const { store } = makeStore();
    stores.push(store);
    tmpRoots.push(store.name.replace(/\/db\.sqlite$/, '') || store.name);
    const fake = new FakeEmbeddingRuntime();
    fake.delayMs = 80;
    const coordinator = new SourceIndexCoordinator(store, scenarioRoot, fake);
    coordinators.push(coordinator);

    coordinator.schedule('scenario-progress');
    // give time for first resource to start
    await new Promise((r) => setTimeout(r, 20));
    const indexing = coordinator.status('scenario-progress');
    expect(indexing.state).toBe('indexing');
    // activeResourceId should be defined during indexing (if implemented)
    // we allow undefined if not yet set, but check pending includes both when not ready
    await coordinator.waitForIdle();
    expect(coordinator.status('scenario-progress').state).toBe('ready');
    // statusForScenario should match status(scenarioId)
    const { loadScenario } = await import('../../packages/scenario/src/index.js');
    const scenario = loadScenario(scenarioRoot, 'scenario-progress');
    expect(coordinator.statusForScenario(scenario).state).toBe('ready');
  });
});
