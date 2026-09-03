# Adaptive Hybrid Source Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make local scenario-resource search reliably useful by adding ranked FTS fallback and on-demand semantic retrieval backed by a bundled, local, low-load embedding model.

**Architecture:** `SourceIndexCoordinator` content-addresses scenario resources and schedules one `LocalEmbeddingWorker`; `SemanticIndexRepository` deduplicates vectors by model/input hash; `HybridSourceSearch` returns strict FTS hits immediately and invokes relaxed FTS plus semantic RRF only on a strict miss. Run configuration pins adaptive-hybrid versus lexical-only behavior.

**Tech Stack:** TypeScript, Node.js 22 worker threads, `@huggingface/transformers@3.8.1`, quantized ONNX MiniLM, better-sqlite3/FTS5, Fastify, React 19, TanStack Query, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-09-02-adaptive-hybrid-source-search-design.md`

## Global Constraints

- Keep the embedding choice locked to bundled `Xenova/all-MiniLM-L6-v2`; do not implement arbitrary local models, inference providers, provider discovery, or model-type detection.
- Display locally hosted models and inference providers only as disabled **Coming soon** settings options.
- Set `env.allowRemoteModels = false`; tests must prove that model execution succeeds with network access unavailable.
- Never load the model at process startup, for status checks, in lexical-only runs, or when strict FTS returns a hit.
- Run all model/tokenizer work in one worker thread. Keep document batches sequential and bounded at 8 segments.
- Deduplicate by content and model fingerprint, not run snapshot ID.
- Preserve every resource in lexical search, even when semantic coverage is incomplete.
- Pin search mode and model fingerprint in `RunConfig`; never change a running run’s retrieval behavior in response to later indexing.
- Preserve source access audit records and existing source-read accounting.
- Fail open from semantic retrieval to relaxed lexical retrieval. A model/index failure must not fail a scenario save or a lexical-only run.
- Do not add an ANN index, vector SQLite extension, reranker, retrieval LLM, provider credential, or startup-wide indexing sweep.
- Follow repository style and touch only files listed below or files that become mechanically necessary (imports, exports, lockfile).
- Use tests first for each behavior change. Observe the focused test fail before implementation and pass afterward.

---

## Target File Structure

### New files

- `packages/contracts/src/source-search.ts` — public settings/status/search-mode contracts and TypeBox schemas.
- `migrations/078_adaptive_hybrid_source_search.sql` — FTS rebuild and content-addressed semantic tables.
- `packages/persistence/src/semantic-index-repository.ts` — semantic vector/mapping/state persistence.
- `packages/application/src/source-search/model.ts` — fixed model metadata and fingerprint.
- `packages/application/src/source-search/types.ts` — internal runtime/index/search interfaces.
- `packages/application/src/source-search/lexical-query.ts` — safe strict/relaxed FTS query construction.
- `packages/application/src/source-search/rank-fusion.ts` — exact cosine ranking, RRF, and chunk dedupe.
- `packages/application/src/source-search/local-embedding-worker.mjs` — local tokenizer/model worker entry.
- `packages/application/src/source-search/local-embedding-runtime.ts` — typed worker lifecycle and request queue.
- `packages/application/src/source-search/source-index-coordinator.ts` — coverage, jobs, progress, and automatic indexing.
- `packages/application/src/source-search/hybrid-source-search.ts` — adaptive retrieval orchestration and bounded caches.
- `scripts/fetch-bundled-embedding-model.mjs` — reproducible pinned model fetch/checksum verifier.
- `assets/embedding-models/Xenova/all-MiniLM-L6-v2/manifest.json` — source revision and file checksums.
- `assets/embedding-models/Xenova/all-MiniLM-L6-v2/NOTICE.md` — provenance/license notice.
- `assets/embedding-models/Xenova/all-MiniLM-L6-v2/LICENSE` — Apache-2.0 license text.
- `apps/web/src/api/source-index-queries.ts` — config/status query and index mutation.
- `apps/web/src/components/SourceIndexPreflightDialog.tsx` — three-way run-start decision.
- `tests/unit/source-search-contract.test.ts`
- `tests/unit/lexical-query.test.ts`
- `tests/unit/rank-fusion.test.ts`
- `tests/unit/bundled-embedding-assets.test.ts`
- `tests/integration/semantic-index-repository.test.ts`
- `tests/integration/local-embedding-runtime.test.ts`
- `tests/integration/source-index-coordinator.test.ts`
- `tests/integration/hybrid-source-search.test.ts`
- `tests/integration/source-index-api.test.ts`
- `tests/e2e/source-index-preflight.spec.ts`

### Modified files

- `package.json`, `pnpm-lock.yaml`
- `packages/contracts/src/index.ts`, `packages/contracts/src/run.ts`
- `packages/scenario/src/index.ts`
- `packages/persistence/src/database.ts`, `packages/persistence/src/index.ts`, `packages/persistence/src/run-repository.ts`, `packages/persistence/src/scenario-repository.ts`
- `packages/application/src/index.ts`, `packages/application/src/run-lifecycle.ts`, `packages/application/src/simulation-engine.ts`, `packages/application/src/activity-executor.ts`, `packages/application/src/tool-executor.ts`
- `packages/application/src/execution/provider-invocation.ts`, `packages/application/src/execution/tool-loop.ts`
- `apps/api/src/routes/admin.ts`
- `apps/web/src/api/query-keys.ts`, `apps/web/src/api/runs-queries.ts`, `apps/web/src/types.ts`
- `apps/web/src/App.tsx`, `apps/web/src/components/CreateRunSheet.tsx`, `apps/web/src/components/SettingsPage.tsx`
- `apps/web/src/styles/runs.css`, `apps/web/src/styles/settings.css`
- Existing tests that call `searchSources`/`executeReadOnlyTool` synchronously.

---

## Task 1: Establish Baseline and Add Public Contracts

**Files:**

- Create: `tests/unit/source-search-contract.test.ts`
- Create: `packages/contracts/src/source-search.ts`
- Modify: `packages/contracts/src/index.ts`
- Modify: `packages/contracts/src/run.ts`
- Modify: `packages/application/src/run-lifecycle.ts`
- Modify: `apps/web/src/api/runs-queries.ts`

**Consumes:** Existing `CreateRunSchema`, `RunConfigSchema`, `RunConfigResponseSchema`.

**Produces:**

```ts
export type SourceSearchRunConfig =
  | { mode: 'lexical_only' }
  | { mode: 'adaptive_hybrid'; modelFingerprint: string };

export type SourceIndexState = 'ready' | 'missing' | 'stale' | 'indexing' | 'failed';
export type SourceIndexStatus = {
  scenarioId: string;
  model: EmbeddingModelSummary;
  state: SourceIndexState;
  totalResources: number;
  indexedResources: number;
  pendingResourceIds: string[];
  activeResourceId?: string;
  error?: string;
};
```

- [ ] **Step 1: Record the clean baseline.**

Run:

```bash
git status --short
corepack pnpm typecheck
corepack pnpm vitest run tests/integration/delegate-tools.test.ts tests/integration/api-response-schemas.test.ts
```

Expected: clean worktree before this plan’s changes and all commands pass. If the worktree is not clean, preserve unrelated user changes and record them before proceeding.

- [ ] **Step 2: Write the contract tests first.**

```ts
// tests/unit/source-search-contract.test.ts
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import {
  CreateRunSchema,
  SourceIndexStatusSchema,
  SourceSearchConfigViewSchema,
} from '../../packages/contracts/src/index.js';

describe('source-search contracts', () => {
  it('accepts explicit immutable run search modes', () => {
    expect(Value.Check(CreateRunSchema, {
      scenarioId: 'smoke-paros',
      sourceSearch: { mode: 'lexical_only' },
    })).toBe(true);
    expect(Value.Check(CreateRunSchema, {
      scenarioId: 'smoke-paros',
      sourceSearch: {
        mode: 'adaptive_hybrid',
        modelFingerprint: 'local:model@revision:q8:mean:l2:segment-v1',
      },
    })).toBe(true);
  });

  it('rejects provider and arbitrary-local embedding choices', () => {
    expect(Value.Check(CreateRunSchema, {
      scenarioId: 'smoke-paros',
      sourceSearch: { mode: 'provider' },
    })).toBe(false);
  });

  it('validates source-index and fixed settings views', () => {
    expect(Value.Check(SourceIndexStatusSchema, {
      scenarioId: 'smoke-paros',
      model: { id: 'builtin-minilm-l6-v2', label: 'MiniLM-L6-v2 (bundled)', fingerprint: 'fp', dimensions: 384 },
      state: 'missing',
      totalResources: 2,
      indexedResources: 1,
      pendingResourceIds: ['rules'],
    })).toBe(true);
    expect(Value.Check(SourceSearchConfigViewSchema, {
      selectedModelId: 'builtin-minilm-l6-v2',
      choices: [
        { id: 'builtin-minilm-l6-v2', label: 'MiniLM-L6-v2 (bundled)', availability: 'available', selected: true },
        { id: 'local-model', label: 'Locally hosted model', availability: 'coming_soon', selected: false },
        { id: 'inference-provider', label: 'Inference provider', availability: 'coming_soon', selected: false },
      ],
    })).toBe(true);
  });
});
```

- [ ] **Step 3: Run the new test and confirm it fails because the contracts do not exist.**

Run:

```bash
corepack pnpm vitest run tests/unit/source-search-contract.test.ts
```

Expected: FAIL on missing source-search exports.

- [ ] **Step 4: Add the source-search contracts.**

Implement `packages/contracts/src/source-search.ts` with these exact wire shapes:

```ts
import { Type, type Static } from '@sinclair/typebox';

export const SourceSearchRunConfigSchema = Type.Union([
  Type.Object({ mode: Type.Literal('lexical_only') }, { additionalProperties: false }),
  Type.Object({
    mode: Type.Literal('adaptive_hybrid'),
    modelFingerprint: Type.String({ minLength: 1, maxLength: 256 }),
  }, { additionalProperties: false }),
]);
export type SourceSearchRunConfig = Static<typeof SourceSearchRunConfigSchema>;

export const EmbeddingModelSummarySchema = Type.Object({
  id: Type.String(),
  label: Type.String(),
  fingerprint: Type.String(),
  dimensions: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });
export type EmbeddingModelSummary = Static<typeof EmbeddingModelSummarySchema>;

export const SourceIndexStateSchema = Type.Union([
  Type.Literal('ready'),
  Type.Literal('missing'),
  Type.Literal('stale'),
  Type.Literal('indexing'),
  Type.Literal('failed'),
]);
export type SourceIndexState = Static<typeof SourceIndexStateSchema>;

export const SourceIndexStatusSchema = Type.Object({
  scenarioId: Type.String(),
  model: EmbeddingModelSummarySchema,
  state: SourceIndexStateSchema,
  totalResources: Type.Integer({ minimum: 0 }),
  indexedResources: Type.Integer({ minimum: 0 }),
  pendingResourceIds: Type.Array(Type.String()),
  activeResourceId: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
}, { additionalProperties: false });
export type SourceIndexStatus = Static<typeof SourceIndexStatusSchema>;

export const SourceSearchConfigViewSchema = Type.Object({
  selectedModelId: Type.Literal('builtin-minilm-l6-v2'),
  choices: Type.Array(Type.Object({
    id: Type.String(),
    label: Type.String(),
    availability: Type.Union([Type.Literal('available'), Type.Literal('coming_soon')]),
    selected: Type.Boolean(),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
export type SourceSearchConfigView = Static<typeof SourceSearchConfigViewSchema>;
```

Export the file from `packages/contracts/src/index.ts`.

- [ ] **Step 5: Extend create-run, persisted run, and wire-response schemas.**

Add `sourceSearch: Type.Optional(SourceSearchRunConfigSchema)` to `CreateRunSchema`, `RunConfigSchema`, and `RunConfigResponseSchema`. Add `sourceSearch?: SourceSearchRunConfig` to `RunConfig` and `RunConfigResponse`, and copy it in `toRunConfigResponse`:

```ts
...(config.sourceSearch === undefined ? {} : { sourceSearch: config.sourceSearch }),
```

Add the same optional field to application and web `CreateRunInput` types:

```ts
sourceSearch?: SourceSearchRunConfig;
```

Do not change the default behavior yet.

- [ ] **Step 6: Run focused tests and typecheck.**

Run:

```bash
corepack pnpm vitest run tests/unit/source-search-contract.test.ts tests/integration/api-response-schemas.test.ts
corepack pnpm typecheck
```

Expected: PASS.

- [ ] **Step 7: Commit the contract slice.**

```bash
git add packages/contracts/src/source-search.ts packages/contracts/src/index.ts packages/contracts/src/run.ts packages/application/src/run-lifecycle.ts apps/web/src/api/runs-queries.ts tests/unit/source-search-contract.test.ts
git commit -m "feat(search): add source index and run mode contracts"
```

---

## Task 2: Add Ranked FTS and Correct Source Chunk Offsets

**Files:**

- Create: `migrations/078_adaptive_hybrid_source_search.sql`
- Create: `tests/unit/lexical-query.test.ts`
- Modify: `packages/persistence/src/database.ts`
- Modify: `packages/persistence/src/run-repository.ts`
- Modify: `packages/persistence/src/scenario-repository.ts`
- Modify: `packages/persistence/src/index.ts`
- Modify: `packages/scenario/src/index.ts`
- Modify: `tests/integration/migrations.test.ts`

**Consumes:** Validated `ScenarioSource.chunks`, SQLite FTS5.

**Produces:**

```ts
export type LexicalSourceRow = {
  source_id: string;
  title: string;
  chunk_index: number;
  text: string;
  rank: number;
};

searchSourcesLexical(runId: string, ftsQuery: string, limit: number): LexicalSourceRow[];
```

- [ ] **Step 1: Add migration assertions first.**

Extend `tests/integration/migrations.test.ts` with a migration-78 case that opens a pre-78 database, migrates it, and asserts all of the following:

```ts
expect(store.schemaVersion()).toBe(78);
expect(tableNames).toEqual(expect.arrayContaining([
  'embedding_vectors',
  'source_embedding_segments',
  'scenario_source_index_state',
]));
expect(ftsColumns).toEqual(['chunk_id', 'title', 'text']);
```

Also add `tests/unit/lexical-query.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { buildLexicalQueries } from '../../packages/application/src/source-search/lexical-query.js';

describe('buildLexicalQueries', () => {
  it('deduplicates terms, drops stop words, and emits strict and relaxed prefix queries', () => {
    expect(buildLexicalQueries('What are the PAROS rules for plastic plastic waste?')).toEqual({
      terms: ['paros', 'rules', 'plastic', 'waste'],
      strict: '"paros"* AND "rules"* AND "plastic"* AND "waste"*',
      relaxed: '"paros"* OR "rules"* OR "plastic"* OR "waste"*',
    });
  });

  it('falls back to sanitized original tokens when every token is a stop word', () => {
    expect(buildLexicalQueries('what is it')).toMatchObject({ terms: ['what', 'is', 'it'] });
  });

  it('returns empty expressions for punctuation only', () => {
    expect(buildLexicalQueries('?!')).toEqual({ terms: [], strict: '', relaxed: '' });
  });
});
```

- [ ] **Step 2: Run the tests and confirm the expected failures.**

```bash
corepack pnpm vitest run tests/unit/lexical-query.test.ts
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/migrations.test.ts
```

- [ ] **Step 3: Create migration 078.**

Use this schema exactly:

```sql
DROP TABLE source_chunks_fts;
CREATE VIRTUAL TABLE source_chunks_fts USING fts5(
  chunk_id UNINDEXED,
  title,
  text,
  tokenize='porter unicode61'
);
INSERT INTO source_chunks_fts(chunk_id, title, text)
SELECT source_chunks.id, source_documents.title, source_chunks.text
FROM source_chunks
JOIN source_documents ON source_documents.id = source_chunks.source_document_id;

CREATE TABLE embedding_vectors (
  model_fingerprint TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  dimensions INTEGER NOT NULL CHECK (dimensions > 0),
  vector BLOB NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (model_fingerprint, input_hash)
);

CREATE TABLE source_embedding_segments (
  model_fingerprint TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  source_chunk_index INTEGER NOT NULL,
  segment_index INTEGER NOT NULL,
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  input_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (model_fingerprint, source_hash, source_chunk_index, segment_index),
  FOREIGN KEY (model_fingerprint, input_hash)
    REFERENCES embedding_vectors(model_fingerprint, input_hash)
);

CREATE INDEX idx_source_embedding_segments_hash
ON source_embedding_segments(model_fingerprint, source_hash, source_chunk_index);

CREATE TABLE scenario_source_index_state (
  scenario_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  model_fingerprint TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  segment_count INTEGER NOT NULL CHECK (segment_count >= 0),
  indexed_at TEXT NOT NULL,
  PRIMARY KEY (scenario_id, resource_id, model_fingerprint)
);

CREATE INDEX idx_scenario_source_index_hash
ON scenario_source_index_state(model_fingerprint, source_hash);
```

Register `78: '078_adaptive_hybrid_source_search.sql'` in `SqliteDatabaseKernel.migrationFiles`.

- [ ] **Step 4: Preserve real source chunk offsets.**

Change `ScenarioSource.chunks` to `SourceChunk[]`. In `RunRepository.createRun`, replace the accumulated offset logic and write FTS title:

```ts
const fts = this.db.prepare('INSERT INTO source_chunks_fts(chunk_id,title,text) VALUES(?,?,?)');
for (const source of input.scenario.sources) {
  sourceInsert.run(`src_${input.snapshotId}_${source.id}`, input.snapshotId, source.title, source.text, source.hash);
  for (const chunk of source.chunks) {
    const id = `chunk_${input.snapshotId}_${source.id}_${chunk.index}`;
    chunkInsert.run(
      id,
      `src_${input.snapshotId}_${source.id}`,
      chunk.index,
      chunk.text,
      chunk.startOffset,
      chunk.endOffset,
    );
    fts.run(id, source.title, chunk.text);
  }
}
```

Add a regression assertion to an existing scenario/run integration test:

```ts
const rows = store.db.prepare(
  'SELECT chunk_index,start_offset,end_offset,text FROM source_chunks ORDER BY chunk_index',
).all() as Array<{ chunk_index: number; start_offset: number; end_offset: number; text: string }>;
for (const row of rows) {
  expect(source.text.slice(row.start_offset, row.end_offset)).toBe(row.text);
}
```

- [ ] **Step 5: Add safe lexical query construction.**

Create `packages/application/src/source-search/lexical-query.ts`:

```ts
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how',
  'in', 'into', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to',
  'was', 'what', 'when', 'where', 'which', 'who', 'why', 'with',
]);

export type LexicalQueries = { terms: string[]; strict: string; relaxed: string };

export function buildLexicalQueries(query: string): LexicalQueries {
  const raw = query.toLocaleLowerCase().match(/[\p{L}\p{N}]+(?:[_-][\p{L}\p{N}]+)*/gu) ?? [];
  const unique = [...new Set(raw)];
  const contentTerms = unique.filter((term) => !STOP_WORDS.has(term));
  const terms = contentTerms.length > 0 ? contentTerms : unique;
  const quoted = terms.map((term) => `"${term}"*`);
  return {
    terms,
    strict: quoted.join(' AND '),
    relaxed: quoted.join(' OR '),
  };
}
```

Because tokens are produced by a restrictive Unicode regex, do not add a second ad-hoc escaping layer.

- [ ] **Step 6: Rank lexical results by BM25.**

Replace the persistence method with:

```ts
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
```

Expose the same name through `HarnessDatabase`. Do not keep a second unranked search implementation.

- [ ] **Step 7: Run focused tests and typecheck.**

```bash
corepack pnpm vitest run tests/unit/lexical-query.test.ts
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/migrations.test.ts tests/integration/delegate-tools.test.ts
corepack pnpm typecheck
```

Expected: PASS. Update existing direct `store.searchSources` test calls to the new method name only where compilation requires it.

- [ ] **Step 8: Commit the lexical/migration slice.**

```bash
git add migrations/078_adaptive_hybrid_source_search.sql packages/persistence/src/database.ts packages/persistence/src/run-repository.ts packages/persistence/src/scenario-repository.ts packages/persistence/src/index.ts packages/scenario/src/index.ts packages/application/src/source-search/lexical-query.ts tests/unit/lexical-query.test.ts tests/integration/migrations.test.ts
git commit -m "feat(search): rank source FTS and add semantic schema"
```

---

## Task 3: Implement Content-Addressed Semantic Persistence

**Files:**

- Create: `packages/persistence/src/semantic-index-repository.ts`
- Create: `tests/integration/semantic-index-repository.test.ts`
- Modify: `packages/persistence/src/index.ts`

**Consumes:** Migration-78 tables and immutable run snapshot source hashes.

**Produces:**

```ts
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

writeSourceIndex(input: {
  scenarioId: string;
  resourceId: string;
  sourceHash: string;
  modelFingerprint: string;
  dimensions: number;
  segments: StoredEmbeddingSegment[];
}): void;
```

- [ ] **Step 1: Write repository tests first.**

The test must cover atomic writes, content reuse, stale detection metadata, vector validation, and run-snapshot filtering:

```ts
const vector = Float32Array.from({ length: 384 }, (_, index) => index === 0 ? 1 : 0);
repo.writeSourceIndex({
  scenarioId: 'scenario-a',
  resourceId: 'rules',
  sourceHash: 'hash-a',
  modelFingerprint: 'model-a',
  dimensions: 384,
  segments: [{
    sourceChunkIndex: 0,
    segmentIndex: 0,
    startOffset: 0,
    endOffset: 12,
    inputHash: 'input-a',
    vector,
  }],
});

expect(repo.indexedResource('scenario-a', 'rules', 'model-a')).toMatchObject({
  sourceHash: 'hash-a',
  segmentCount: 1,
});
expect(repo.hasCompleteSource('hash-a', 'model-a')).toBe(true);
expect(repo.vectorCount('model-a')).toBe(1);
```

Write the same source again under `scenario-b`; assert `vectorCount('model-a')` remains 1. Corrupt a copied vector BLOB and assert `loadRunIndex` throws `invalid_embedding_vector` rather than constructing an invalid typed array.

- [ ] **Step 2: Run the repository test and confirm it fails.**

```bash
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/semantic-index-repository.test.ts
```

- [ ] **Step 3: Implement explicit float32 serialization helpers.**

```ts
const FLOAT32_BYTES = 4;

function encodeVector(vector: Float32Array, dimensions: number): Buffer {
  if (vector.length !== dimensions) throw Object.assign(new Error('Embedding dimensions do not match.'), { code: 'invalid_embedding_vector' });
  for (const value of vector) if (!Number.isFinite(value)) throw Object.assign(new Error('Embedding contains a non-finite value.'), { code: 'invalid_embedding_vector' });
  const copy = new Float32Array(vector);
  return Buffer.from(copy.buffer);
}

function decodeVector(blob: Buffer, dimensions: number): Float32Array {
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
```

This application runs on supported little-endian Node platforms; add a one-time module assertion if the implementer introduces a platform-independent encoder.

- [ ] **Step 4: Implement repository transactions and queries.**

`writeSourceIndex` must use one transaction per resource:

```ts
const insertVector = this.db.prepare(`
  INSERT OR IGNORE INTO embedding_vectors
    (model_fingerprint,input_hash,dimensions,vector,created_at)
  VALUES (?,?,?,?,?)
`);
const insertSegment = this.db.prepare(`
  INSERT INTO source_embedding_segments
    (model_fingerprint,source_hash,source_chunk_index,segment_index,start_offset,end_offset,input_hash,created_at)
  VALUES (?,?,?,?,?,?,?,?)
`);
const replaceState = this.db.prepare(`
  INSERT INTO scenario_source_index_state
    (scenario_id,resource_id,model_fingerprint,source_hash,segment_count,indexed_at)
  VALUES (?,?,?,?,?,?)
  ON CONFLICT(scenario_id,resource_id,model_fingerprint) DO UPDATE SET
    source_hash=excluded.source_hash,
    segment_count=excluded.segment_count,
    indexed_at=excluded.indexed_at
`);
```

Inside the transaction, delete and replace segment mappings only for the exact `(modelFingerprint, sourceHash)`, insert vectors with `OR IGNORE`, insert mappings, then update state. Validate that an existing vector row has the same dimensions before reusing it.

Implement these repository methods:

```ts
indexedResource(scenarioId: string, resourceId: string, modelFingerprint: string):
  | { sourceHash: string; segmentCount: number }
  | undefined;
hasCompleteSource(sourceHash: string, modelFingerprint: string): boolean;
linkExistingSource(input: {
  scenarioId: string;
  resourceId: string;
  sourceHash: string;
  modelFingerprint: string;
}): boolean;
loadRunIndex(runId: string, modelFingerprint: string): RunEmbeddingRow[];
vectorCount(modelFingerprint: string): number;
```

`linkExistingSource` inserts/updates only the scenario state row and returns false unless complete segment/vector rows already exist.

`loadRunIndex` must join `runs → source_documents → source_chunks → source_embedding_segments → embedding_vectors`, constrained by run ID and model fingerprint. Order by source document ID, chunk index, and segment index for deterministic caches.

- [ ] **Step 5: Wire the repository into `HarnessDatabase`.**

```ts
readonly semanticIndex: SemanticIndexRepository;

// constructor
this.semanticIndex = new SemanticIndexRepository(db);
```

Prefer callers using `store.semanticIndex`; do not add a wide set of compatibility facade methods for a brand-new subsystem.

- [ ] **Step 6: Run tests.**

```bash
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/semantic-index-repository.test.ts tests/integration/migrations.test.ts
corepack pnpm typecheck
```

- [ ] **Step 7: Commit semantic persistence.**

```bash
git add packages/persistence/src/semantic-index-repository.ts packages/persistence/src/index.ts tests/integration/semantic-index-repository.test.ts
git commit -m "feat(search): persist content-addressed embeddings"
```

---

## Task 4: Vendor and Verify the Fixed Embedding Model

**Files:**

- Create: `scripts/fetch-bundled-embedding-model.mjs`
- Create: `assets/embedding-models/Xenova/all-MiniLM-L6-v2/manifest.json`
- Create: `assets/embedding-models/Xenova/all-MiniLM-L6-v2/NOTICE.md`
- Create: `assets/embedding-models/Xenova/all-MiniLM-L6-v2/LICENSE`
- Create/download: the six pinned model/tokenizer artifacts listed below
- Create: `tests/unit/bundled-embedding-assets.test.ts`
- Modify: `package.json`
- Modify: `pnpm-lock.yaml`

**Consumes:** Hugging Face revision `751bff37182d3f1213fa05d7196b954e230abad9`.

**Produces:** A network-independent local model tree and reproducible verifier.

- [ ] **Step 1: Add the asset integrity test first.**

```ts
// tests/unit/bundled-embedding-assets.test.ts
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(process.cwd(), 'assets/embedding-models/Xenova/all-MiniLM-L6-v2');
const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8')) as {
  revision: string;
  files: Array<{ path: string; bytes: number; sha256: string }>;
};

describe('bundled embedding model', () => {
  it('contains only checksum-pinned local artifacts', () => {
    expect(manifest.revision).toBe('751bff37182d3f1213fa05d7196b954e230abad9');
    for (const file of manifest.files) {
      const bytes = readFileSync(resolve(root, file.path));
      expect(bytes.byteLength, file.path).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex'), file.path).toBe(file.sha256);
    }
  });
});
```

- [ ] **Step 2: Create the pinned manifest.**

Use these exact upstream hashes and sizes:

```json
{
  "model": "Xenova/all-MiniLM-L6-v2",
  "revision": "751bff37182d3f1213fa05d7196b954e230abad9",
  "license": "Apache-2.0",
  "files": [
    { "path": "config.json", "bytes": 650, "sha256": "7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7" },
    { "path": "special_tokens_map.json", "bytes": 125, "sha256": "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3" },
    { "path": "tokenizer.json", "bytes": 711661, "sha256": "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0" },
    { "path": "tokenizer_config.json", "bytes": 366, "sha256": "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3" },
    { "path": "vocab.txt", "bytes": 231508, "sha256": "07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3" },
    { "path": "onnx/model_quantized.onnx", "bytes": 22972370, "sha256": "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1" }
  ]
}
```

- [ ] **Step 3: Implement a reproducible fetch script.**

The script must read the manifest, download each file from the pinned `resolve/<revision>/<path>` URL into a temporary sibling file, verify byte count and SHA-256, then rename atomically. Existing valid files are skipped. A checksum failure deletes only the temporary file and exits non-zero.

Core constants and verification must be:

```js
const model = 'Xenova/all-MiniLM-L6-v2';
const base = `https://huggingface.co/${model}/resolve/${manifest.revision}`;

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertArtifact(file, bytes) {
  if (bytes.byteLength !== file.bytes) throw new Error(`Size mismatch for ${file.path}`);
  if (digest(bytes) !== file.sha256) throw new Error(`SHA-256 mismatch for ${file.path}`);
}
```

Add package scripts:

```json
"embedding:model:fetch": "node scripts/fetch-bundled-embedding-model.mjs",
"embedding:model:verify": "vitest run tests/unit/bundled-embedding-assets.test.ts"
```

- [ ] **Step 4: Add provenance and licensing.**

`NOTICE.md` must state the upstream model ID, pinned revision, base-model attribution, Apache-2.0 license, the Transformers.js conversion relationship, and the exact fetch script used. Add the full Apache License 2.0 text as `LICENSE`. Do not claim the application authored the model weights.

- [ ] **Step 5: Fetch and verify the assets.**

```bash
corepack pnpm embedding:model:fetch
corepack pnpm embedding:model:verify
```

Expected: the quantized ONNX file is exactly 22,972,370 bytes and all six hashes pass. Commit the artifacts directly; Git LFS is unnecessary because the largest file is below GitHub’s 100 MB file limit.

- [ ] **Step 6: Add the pinned runtime dependency.**

```bash
corepack pnpm add --save-exact @huggingface/transformers@3.8.1
```

Do not add a second ONNX runtime package directly; use the version owned by Transformers.js.

- [ ] **Step 7: Run dependency and asset checks.**

```bash
corepack pnpm embedding:model:verify
corepack pnpm typecheck
```

- [ ] **Step 8: Commit the model bundle.**

```bash
git add package.json pnpm-lock.yaml scripts/fetch-bundled-embedding-model.mjs assets/embedding-models tests/unit/bundled-embedding-assets.test.ts
git commit -m "feat(search): bundle the local MiniLM embedding model"
```

---

## Task 5: Build the Single-Worker Local Embedding Runtime

**Files:**

- Create: `packages/application/src/source-search/model.ts`
- Create: `packages/application/src/source-search/types.ts`
- Create: `packages/application/src/source-search/local-embedding-worker.mjs`
- Create: `packages/application/src/source-search/local-embedding-runtime.ts`
- Create: `tests/integration/local-embedding-runtime.test.ts`

**Consumes:** Bundled model assets and `@huggingface/transformers@3.8.1`.

**Produces:**

```ts
export interface EmbeddingRuntime {
  readonly model: EmbeddingModelSummary;
  embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array>;
  embedSource(source: IndexableSource, signal?: AbortSignal): Promise<EmbeddedSource>;
  close(): Promise<void>;
}

export type IndexableSource = {
  id: string;
  hash: string;
  text: string;
  chunks: Array<{ index: number; startOffset: number; endOffset: number }>;
};

export type EmbeddedSource = {
  sourceHash: string;
  segments: Array<{
    sourceChunkIndex: number;
    segmentIndex: number;
    startOffset: number;
    endOffset: number;
    text: string;
    vector: Float32Array;
  }>;
};
```

- [ ] **Step 1: Define the fixed model metadata.**

```ts
// packages/application/src/source-search/model.ts
export const BUNDLED_EMBEDDING_MODEL = {
  id: 'builtin-minilm-l6-v2',
  label: 'MiniLM-L6-v2 (bundled)',
  repository: 'Xenova/all-MiniLM-L6-v2',
  revision: '751bff37182d3f1213fa05d7196b954e230abad9',
  fingerprint: 'local:Xenova/all-MiniLM-L6-v2@751bff37182d3f1213fa05d7196b954e230abad9:q8:mean:l2:segment-v1',
  dimensions: 384,
  targetTokens: 224,
  overlapTokens: 32,
  batchSize: 8,
} as const;
```

The string literal is the single source of truth. Do not reconstruct the fingerprint in multiple files.

- [ ] **Step 2: Write the real-runtime smoke test first.**

```ts
// tests/integration/local-embedding-runtime.test.ts
import { afterEach, describe, expect, it } from 'vitest';
import { LocalEmbeddingRuntime } from '../../packages/application/src/source-search/local-embedding-runtime.js';

describe('LocalEmbeddingRuntime', () => {
  const runtimes: LocalEmbeddingRuntime[] = [];
  afterEach(async () => Promise.all(runtimes.splice(0).map((runtime) => runtime.close())));

  it('embeds locally into normalized 384-dimensional vectors', async () => {
    const runtime = new LocalEmbeddingRuntime({ idleTimeoutMs: 1_000 });
    runtimes.push(runtime);
    const related = await runtime.embedQuery('plastic waste crosses national borders');
    const paraphrase = await runtime.embedQuery('international movement of discarded polymers');
    const unrelated = await runtime.embedQuery('medieval orchestral instruments');
    const dot = (a: Float32Array, b: Float32Array) => a.reduce((sum, value, index) => sum + value * b[index]!, 0);
    const norm = Math.sqrt(related.reduce((sum, value) => sum + value * value, 0));
    expect(related).toHaveLength(384);
    expect(norm).toBeCloseTo(1, 4);
    expect(dot(related, paraphrase)).toBeGreaterThan(dot(related, unrelated));
  }, 30_000);

  it('segments long text at token-safe boundaries and maps every segment to a source chunk', async () => {
    const runtime = new LocalEmbeddingRuntime({ idleTimeoutMs: 1_000 });
    runtimes.push(runtime);
    const text = Array.from({ length: 900 }, (_, index) => `Sentence ${index} discusses policy and implementation.`).join(' ');
    const embedded = await runtime.embedSource({
      id: 'long-source',
      hash: 'long-hash',
      text,
      chunks: [{ index: 0, startOffset: 0, endOffset: text.length }],
    });
    expect(embedded.segments.length).toBeGreaterThan(1);
    expect(embedded.segments.every((segment) => segment.sourceChunkIndex === 0)).toBe(true);
    expect(embedded.segments.every((segment) => segment.vector.length === 384)).toBe(true);
  }, 30_000);
});
```

Run it once before implementation and confirm failure:

```bash
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/local-embedding-runtime.test.ts
```

- [ ] **Step 3: Implement the worker protocol and local-only initialization.**

Use a plain `.mjs` worker entry so Node can start it directly without depending on the parent process’s TypeScript loader.

```js
// local-embedding-worker.mjs — initialization excerpt
import { parentPort, workerData } from 'node:worker_threads';
import { AutoTokenizer, env, pipeline } from '@huggingface/transformers';

env.allowLocalModels = true;
env.allowRemoteModels = false;
env.localModelPath = workerData.modelsRoot;
env.useFSCache = false;

let tokenizerPromise;
let extractorPromise;
const tokenizer = () => tokenizerPromise ??= AutoTokenizer.from_pretrained(workerData.repository, { local_files_only: true });
const extractor = () => extractorPromise ??= pipeline(
  'feature-extraction',
  workerData.repository,
  { dtype: 'q8', local_files_only: true },
);
```

Accepted messages must be discriminated and carry a request ID:

```js
// parent -> worker
{ id, kind: 'embed_query', text }
{ id, kind: 'embed_source', source }
{ id, kind: 'cancel' }

// worker -> parent
{ id, ok: true, kind: 'query', vector }
{ id, ok: true, kind: 'source', sourceHash, segments }
{ id, ok: false, error: 'bounded message' }
```

Transfer vector `ArrayBuffer`s with `postMessage(response, transferList)`; do not JSON-serialize float arrays.

The worker owns two queues: pending queries and source jobs. Coalesce up to eight pending queries into one extractor call. A source job advances one eight-segment batch at a time; after each batch, service pending queries before continuing the source job. Only one extractor call may execute at once. This gives interactive preparation searches priority without adding a second worker.

- [ ] **Step 4: Implement tokenizer-counted segmentation in the worker.**

Use actual tokenizer counts, not a fixed characters-per-token estimate:

```js
async function tokenCount(text) {
  const encoded = await (await tokenizer())(text, {
    add_special_tokens: false,
    truncation: false,
  });
  return encoded.input_ids.size;
}

async function largestTokenSafeEnd(text, start, targetTokens) {
  let low = start + 1;
  let high = text.length;
  let best = low;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (await tokenCount(text.slice(start, middle)) <= targetTokens) {
      best = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}
```

After finding a safe end, prefer the final whitespace boundary within the last 20% of the candidate and re-check the token count. Find the next start by binary-searching backward from the end until the trailing slice is no more than 32 tokens. Guarantee forward progress for empty/whitespace/pathological input.

Map a segment to the source chunk containing its midpoint:

```js
function containingChunk(chunks, startOffset, endOffset) {
  const midpoint = startOffset + Math.floor((endOffset - startOffset) / 2);
  return chunks.find((chunk) => chunk.startOffset <= midpoint && midpoint < chunk.endOffset)
    ?? chunks.find((chunk) => chunk.startOffset <= startOffset && startOffset < chunk.endOffset)
    ?? chunks[chunks.length - 1];
}
```

Embed source segments eight at a time:

```js
const output = await (await extractor())(batchTexts, { pooling: 'mean', normalize: true });
for (let row = 0; row < batchTexts.length; row += 1) {
  const start = row * workerData.dimensions;
  vectors.push(new Float32Array(output.data.slice(start, start + workerData.dimensions)));
}
```

- [ ] **Step 5: Implement the typed parent runtime.**

`LocalEmbeddingRuntime` owns exactly zero or one worker, a pending-request map, and one unref’d idle timer. It may post concurrent requests so the worker can coalesce and prioritize them; the worker queue is the single serialization point for model execution.

```ts
export class LocalEmbeddingRuntime implements EmbeddingRuntime {
  readonly model = BUNDLED_EMBEDDING_MODEL;
  private worker: Worker | undefined;
  private readonly pending = new Map<string, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(private readonly options: { idleTimeoutMs?: number } = {}) {}

  embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array> {
    return this.enqueue<Float32Array>({ kind: 'embed_query', text }, signal);
  }

  embedSource(source: IndexableSource, signal?: AbortSignal): Promise<EmbeddedSource> {
    return this.enqueue<EmbeddedSource>({ kind: 'embed_source', source }, signal);
  }

  async close(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const worker = this.worker;
    this.worker = undefined;
    if (worker) await worker.terminate();
  }
}
```

Worker construction must use:

```ts
const modelsRoot = fileURLToPath(new URL('../../../../assets/embedding-models/', import.meta.url));
this.worker = new Worker(new URL('./local-embedding-worker.mjs', import.meta.url), {
  resourceLimits: { maxOldGenerationSizeMb: 256 },
  workerData: {
    modelsRoot,
    repository: BUNDLED_EMBEDDING_MODEL.repository,
    dimensions: BUNDLED_EMBEDDING_MODEL.dimensions,
    targetTokens: BUNDLED_EMBEDDING_MODEL.targetTokens,
    overlapTokens: BUNDLED_EMBEDDING_MODEL.overlapTokens,
    batchSize: BUNDLED_EMBEDDING_MODEL.batchSize,
  },
});
```

Reset the 120-second idle timer only after a request settles. On worker `error` or unexpected `exit`, reject all pending requests, clear the worker reference, and allow the next request to create a new worker. Bound error messages to 300 characters.

- [ ] **Step 6: Add cancellation checks.**

If a signal is already aborted, reject before queueing. If it aborts after posting, send `{ id, kind: 'cancel' }`, reject that caller, and ignore a later response. The worker may finish the current extractor call, but must check the cancelled-ID set before starting another source batch. Remove every abort listener on settlement.

- [ ] **Step 7: Run runtime, asset, and type checks.**

```bash
corepack pnpm vitest run tests/unit/bundled-embedding-assets.test.ts
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/local-embedding-runtime.test.ts
corepack pnpm typecheck
corepack pnpm lint
```

Expected: PASS; no external model download appears in test output or cache directories.

- [ ] **Step 8: Commit the worker runtime.**

```bash
git add packages/application/src/source-search/model.ts packages/application/src/source-search/types.ts packages/application/src/source-search/local-embedding-worker.mjs packages/application/src/source-search/local-embedding-runtime.ts tests/integration/local-embedding-runtime.test.ts
git commit -m "feat(search): run local embeddings in a bounded worker"
```

---

## Task 6: Implement the Source Index Coordinator

**Files:**

- Create: `packages/application/src/source-search/source-index-coordinator.ts`
- Create: `tests/integration/source-index-coordinator.test.ts`

**Consumes:** `EmbeddingRuntime`, `SemanticIndexRepository`, `loadScenario`.

**Produces:**

```ts
export interface SourceIndexService {
  readonly model: EmbeddingModelSummary;
  config(): SourceSearchConfigView;
  status(scenarioId: string): SourceIndexStatus;
  statusForScenario(scenario: Scenario): SourceIndexStatus;
  schedule(scenarioId: string): SourceIndexStatus;
  close(): Promise<void>;
}
```

- [ ] **Step 1: Write coordinator tests with a fake runtime first.**

Create a fake runtime that counts `embedSource` calls and returns deterministic normalized vectors. Cover:

```ts
expect(coordinator.status('smoke-paros').state).toBe('missing');
coordinator.schedule('smoke-paros');
expect(coordinator.status('smoke-paros').state).toBe('indexing');
await coordinator.waitForIdle();
expect(coordinator.status('smoke-paros')).toMatchObject({
  state: 'ready',
  indexedResources: 2,
  pendingResourceIds: [],
});
expect(fake.embedSourceCalls).toBe(2);
```

Then schedule the same scenario again and assert the count stays 2. Save/update one fixture resource with a new hash and assert status is `stale`, one additional call occurs, and unchanged resources are not re-embedded. Construct two scenarios containing the same source hash and assert the second is linked without a model call.

Also reject `embedSource` once and assert status becomes `failed`, `schedule` can retry, and lexical-only behavior remains possible.

- [ ] **Step 2: Run the test and confirm failure.**

```bash
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/source-index-coordinator.test.ts
```

- [ ] **Step 3: Implement durable coverage calculation.**

Expose only the locked choices:

```ts
readonly model = this.runtime.model;

config(): SourceSearchConfigView {
  return {
    selectedModelId: 'builtin-minilm-l6-v2',
    choices: [
      { id: 'builtin-minilm-l6-v2', label: 'MiniLM-L6-v2 (bundled)', availability: 'available', selected: true },
      { id: 'local-model', label: 'Locally hosted model', availability: 'coming_soon', selected: false },
      { id: 'inference-provider', label: 'Inference provider', availability: 'coming_soon', selected: false },
    ],
  };
}
```

For each current source:

```ts
const indexed = this.store.semanticIndex.indexedResource(
  scenario.id,
  source.id,
  this.runtime.model.fingerprint,
);
if (!indexed) missing.push(source.id);
else if (indexed.sourceHash !== source.hash) stale.push(source.id);
else if (!this.store.semanticIndex.hasCompleteSource(source.hash, this.runtime.model.fingerprint)) missing.push(source.id);
else indexedCount += 1;
```

Precedence for the returned state is `indexing`, `failed`, `stale`, `missing`, `ready`. Only include `error` for `failed`, and expose a bounded generic message without filesystem paths or stack traces.

- [ ] **Step 4: Implement one process-wide FIFO job chain.**

```ts
private readonly jobs = new Map<string, {
  activeResourceId?: string;
  controller: AbortController;
  error?: string;
  rerunRequested: boolean;
  promise: Promise<void>;
}>();
private queue: Promise<void> = Promise.resolve();

schedule(scenarioId: string): SourceIndexStatus {
  const existing = this.jobs.get(scenarioId);
  if (existing && existing.error === undefined) {
    existing.rerunRequested = true;
    return this.status(scenarioId);
  }
  if (existing?.error !== undefined) this.jobs.delete(scenarioId);
  const job: { activeResourceId?: string; controller: AbortController; error?: string; rerunRequested: boolean; promise: Promise<void> } = {
    controller: new AbortController(),
    rerunRequested: false,
    promise: Promise.resolve(),
  };
  this.jobs.set(scenarioId, job);
  const work = this.queue.then(async () => {
    do {
      job.rerunRequested = false;
      await this.indexScenario(scenarioId, job);
    } while (job.rerunRequested);
  });
  const settled = work.then(
    () => {
      if (this.jobs.get(scenarioId) === job) this.jobs.delete(scenarioId);
    },
    (error: unknown) => {
      job.error = this.safeError(error);
    },
  );
  job.promise = settled;
  this.queue = settled;
  return this.status(scenarioId);
}
```

Do not start a worker from `status()` or `config()`.

`status(scenarioId)` loads the current validated scenario and delegates to `statusForScenario(scenario)`. `RunLifecycleService` must call `statusForScenario` with the exact `Scenario` object it will snapshot, avoiding a second load and a check/create race. A schedule call received while the scenario is already indexing sets `rerunRequested`; the job reloads the scenario after its current pass so a save during indexing is not lost.

- [ ] **Step 5: Reuse hashes before inference and write atomically per source.**

For each incomplete current source:

```ts
if (this.store.semanticIndex.linkExistingSource({
  scenarioId: scenario.id,
  resourceId: source.id,
  sourceHash: source.hash,
  modelFingerprint: this.runtime.model.fingerprint,
})) continue;

const embedded = await this.runtime.embedSource({
  id: source.id,
  hash: source.hash,
  text: source.text,
  chunks: source.chunks.map(({ index, startOffset, endOffset }) => ({ index, startOffset, endOffset })),
}, job.controller.signal);

this.store.semanticIndex.writeSourceIndex({
  scenarioId: scenario.id,
  resourceId: source.id,
  sourceHash: source.hash,
  modelFingerprint: this.runtime.model.fingerprint,
  dimensions: this.runtime.model.dimensions,
  segments: embedded.segments.map((segment) => ({
    sourceChunkIndex: segment.sourceChunkIndex,
    segmentIndex: segment.segmentIndex,
    startOffset: segment.startOffset,
    endOffset: segment.endOffset,
    inputHash: createHash('sha256').update(segment.text.normalize('NFC')).digest('hex'),
    vector: segment.vector,
  })),
});
```

Yield with `await new Promise<void>((resolve) => setImmediate(resolve))` between source documents. Do not sleep or parallelize resources.

Check `job.controller.signal.aborted` before loading the next scenario/resource and before every write. `close()` aborts every live job, awaits the always-settled queue, clears the job map, and then closes the runtime.

- [ ] **Step 6: Add test-only idle waiting without exposing it over HTTP.**

```ts
async waitForIdle(): Promise<void> {
  await this.queue;
}
```

This method may remain public for deterministic application tests, but it must not be called in a request handler.

- [ ] **Step 7: Run focused tests.**

```bash
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/source-index-coordinator.test.ts tests/integration/semantic-index-repository.test.ts
corepack pnpm typecheck
```

- [ ] **Step 8: Commit the coordinator.**

```bash
git add packages/application/src/source-search/source-index-coordinator.ts tests/integration/source-index-coordinator.test.ts
git commit -m "feat(search): coordinate incremental source indexing"
```

---

## Task 7: Implement Adaptive Hybrid Ranking and Bounded Caches

**Files:**

- Create: `packages/application/src/source-search/rank-fusion.ts`
- Create: `packages/application/src/source-search/hybrid-source-search.ts`
- Create: `tests/unit/rank-fusion.test.ts`
- Create: `tests/integration/hybrid-source-search.test.ts`

**Consumes:** Ranked lexical rows, query embeddings, `loadRunIndex` rows, persisted run search mode.

**Produces:**

```ts
export type SourceSearchResult = {
  results: Array<{ sourceId: string; title: string; chunkIndex: number; excerpt: string }>;
  retrievalMode: 'lexical_strict' | 'lexical_relaxed' | 'hybrid';
  semanticAvailable: boolean;
};

search(runId: string, query: string, maxResults: number, signal?: AbortSignal): Promise<SourceSearchResult>;
```

- [ ] **Step 1: Write pure ranking tests first.**

```ts
// tests/unit/rank-fusion.test.ts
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
});
```

- [ ] **Step 2: Write integration behavior tests first.**

Use a fake embedding runtime and real SQLite repository. Cover these calls independently:

```ts
await expect(search.search(runId, 'exact treaty term', 5)).resolves.toMatchObject({
  retrievalMode: 'lexical_strict',
  semanticAvailable: true,
});
expect(fake.embedQueryCalls).toBe(0);

await expect(search.search(runId, 'verbose terms spread across passages', 5)).resolves.toMatchObject({
  retrievalMode: 'hybrid',
});
expect(fake.embedQueryCalls).toBe(1);

await expect(search.search(lexicalOnlyRunId, 'verbose terms spread across passages', 5)).resolves.toMatchObject({
  retrievalMode: 'lexical_relaxed',
  semanticAvailable: false,
});
```

Also make `embedQuery` reject and assert relaxed lexical results are returned, not an exception.

- [ ] **Step 3: Run both test files and confirm failure.**

```bash
corepack pnpm vitest run tests/unit/rank-fusion.test.ts
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/hybrid-source-search.test.ts
```

- [ ] **Step 4: Implement exact cosine scan and RRF.**

Use dot product because repository vectors and query vectors are normalized. Assert `vectors.length === metadata.length * query.length`. For each segment above the `0.25` threshold, retain only the highest score for its chunk key. Sort semantic ties by source ID and chunk index.

RRF score:

```ts
const lexicalContribution = lexicalWeight / (k + rank + 1);
const semanticContribution = semanticWeight / (k + rank + 1);
```

Merge the full candidate objects by `key`, sort descending total score, then stable tie-break by `sourceId` and `chunkIndex`.

- [ ] **Step 5: Implement the adaptive search control flow.**

```ts
const queries = buildLexicalQueries(query);
if (queries.strict === '') {
  return { results: [], retrievalMode: 'lexical_relaxed', semanticAvailable: false };
}

const strict = this.store.scenarios.searchSourcesLexical(runId, queries.strict, maxResults);
if (strict.length > 0) {
  return this.toResult(strict, 'lexical_strict', this.semanticEnabled(runId));
}

const candidateLimit = Math.min(32, maxResults * 4);
const relaxed = this.store.scenarios.searchSourcesLexical(runId, queries.relaxed, candidateLimit);
const run = this.store.getRun(runId);
const sourceSearch = run?.config.sourceSearch;
if (sourceSearch?.mode !== 'adaptive_hybrid') {
  return this.toResult(relaxed.slice(0, maxResults), 'lexical_relaxed', false);
}

try {
  const queryVector = await this.queryVector(query, sourceSearch.modelFingerprint, signal);
  const index = this.runIndex(runId, sourceSearch.modelFingerprint);
  const semantic = cosineTopChunks(queryVector, index.vectors, index.metadata, candidateLimit, 0.25);
  const fused = reciprocalRankFuse(
    this.lexicalCandidates(relaxed),
    semantic,
    { k: 60, lexicalWeight: 1, semanticWeight: 0.85 },
  );
  return this.toResult(fused.slice(0, maxResults), 'hybrid', true);
} catch (error) {
  this.onSemanticFailure(error);
  return this.toResult(relaxed.slice(0, maxResults), 'lexical_relaxed', false);
}
```

`toResult` must keep the existing 500-character excerpt and existing logical source-ID conversion so `read_source` remains compatible.

- [ ] **Step 6: Add bounded caches.**

Query cache:

- Key: `${modelFingerprint}\0${query.trim().toLocaleLowerCase()}`.
- Value: copied `Float32Array`, last-used timestamp.
- Maximum 64 entries; TTL 10 minutes; evict least recently used.

Run-vector cache:

- Key: `${runId}\0${modelFingerprint}`.
- Value: one contiguous `Float32Array`, parallel metadata array, last-used timestamp.
- Maximum 4 entries; idle TTL 5 minutes; evict least recently used.
- Build only after strict lexical miss.

Use one unref’d maintenance timer or perform pruning on cache access. Do not create a timer per entry.

- [ ] **Step 7: Bound semantic failure logging.**

Accept an injected logger callback defaulting to `console.warn`. Log one line per failure signature per minute; include the error code/message truncated to 200 characters, never vector content or source text.

- [ ] **Step 8: Run focused and regression tests.**

```bash
corepack pnpm vitest run tests/unit/lexical-query.test.ts tests/unit/rank-fusion.test.ts
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/hybrid-source-search.test.ts tests/integration/delegate-tools.test.ts
corepack pnpm typecheck
```

- [ ] **Step 9: Commit hybrid search.**

```bash
git add packages/application/src/source-search/rank-fusion.ts packages/application/src/source-search/hybrid-source-search.ts tests/unit/rank-fusion.test.ts tests/integration/hybrid-source-search.test.ts
git commit -m "feat(search): add adaptive lexical and semantic ranking"
```

---

## Task 8: Carry the Async Search Boundary Through Tool Execution

**Files:**

- Modify: `packages/application/src/tool-executor.ts`
- Modify: `packages/application/src/execution/provider-invocation.ts`
- Modify: `packages/application/src/execution/tool-loop.ts`
- Modify: `packages/application/src/activity-executor.ts`
- Modify: `packages/application/src/simulation-engine.ts`
- Modify: `packages/application/src/run-lifecycle.ts`
- Modify: existing tests that directly invoke these methods

**Consumes:** One application-owned `HybridSourceSearch` instance.

**Produces:** An awaited `Promise<ToolResult>` read-tool path with synchronous tools wrapped naturally by `async` functions.

- [ ] **Step 1: Update a direct delegate-tool test first.**

In `tests/integration/delegate-tools.test.ts`, inject a fake source-search service and change the search assertion to await it:

```ts
const sourceSearch = {
  search: vi.fn(async () => ({
    results: [{ sourceId: 'outer', title: 'Outer Space Treaty', chunkIndex: 0, excerpt: 'Outer' }],
    retrievalMode: 'lexical_strict' as const,
    semanticAvailable: false,
  })),
};
const own = new DelegateToolExecutor(store, run.id, delegate.id, undefined, undefined, sourceSearch);
await expect(own.searchSources({ query: 'Outer', maxResults: 3 })).resolves.toMatchObject({ ok: true });
```

Run the test and confirm the constructor/signature mismatch fails.

- [ ] **Step 2: Make only source search asynchronous at the leaf.**

Add a narrow dependency interface rather than importing the concrete class:

```ts
type SourceSearcher = Pick<HybridSourceSearch, 'search'>;

constructor(
  private readonly store: HarnessDatabase,
  private readonly runId: string,
  private readonly delegateId: string,
  private readonly links?: { attemptId?: string; activityId?: string },
  private readonly pendingWrites?: Array<{ kind: 'research' | 'notebook'; content: string; codePoints: number }>,
  private readonly sourceSearch?: SourceSearcher,
) {}

async searchSources(input: { query: string; maxResults: number }): Promise<ToolResult> {
  const data = this.sourceSearch
    ? await this.sourceSearch.search(this.runId, input.query, input.maxResults)
    : { results: [], retrievalMode: 'lexical_relaxed' as const, semanticAvailable: false };
  this.access('search', input.query, data.results.map((item) => item.sourceId));
  return { ok: true, data };
}
```

Do not leave the old FTS query construction in `DelegateToolExecutor`; it now belongs exclusively to `HybridSourceSearch`.

- [ ] **Step 3: Propagate Promise return types and add the missing await.**

Change these signatures:

```ts
// ProviderInvocationService
async executeReadOnlyTool(
  run: RunView,
  delegate: DelegateView,
  call: ToolCallInput,
  links?: ActivityLinks,
  stagedWrites?: Array<{ kind: 'research' | 'notebook'; content: string; codePoints: number }>,
): Promise<ToolResult>

// ActivityExecutor
executeReadOnlyTool(
  run: RunView,
  delegate: DelegateView,
  call: ToolCallInput,
  links?: ActivityLinks,
): Promise<ToolResult>
```

In `ToolLoopService`:

```ts
const toolResult = await this.provider.executeReadOnlyTool(
  run,
  delegate,
  call as ToolCallInput,
  links,
  ctx?.staged ? ctx.staged.memoryWritesFor(delegate.id) : memoryWrites,
);
```

The `ProviderInvocationService` switch should return synchronous tool values from the async method and use this exact search arm:

```ts
case 'search_sources':
  return tools.searchSources({
    query: String(call.arguments.query),
    maxResults: Number(call.arguments.max_results),
  });
```

- [ ] **Step 4: Inject source search through engine construction.**

Add an optional `sourceSearch?: HybridSourceSearch` parameter through:

```text
RunLifecycleOptions
  -> RunLifecycleService.engineFor
  -> SimulationEngine constructor
  -> ActivityExecutor constructor
  -> ProviderInvocationService constructor
  -> DelegateToolExecutor constructor
```

Keep it optional so isolated unit tests and custom `engineFactory` call sites remain source-compatible. The real `HarnessApplication` will supply it in Task 9.

- [ ] **Step 5: Preserve auditing and read budgets.**

Assert after an awaited search that:

```ts
expect(store.db.prepare(
  "SELECT kind,query,result_ids_json FROM source_accesses WHERE run_id=? AND delegate_id=? ORDER BY created_at DESC LIMIT 1",
).get(run.id, delegate.id)).toMatchObject({
  kind: 'search',
  query: 'Outer',
});
```

Do not move or remove `outcome.sourceReads += 1` and `outcome.conferenceReads += 1` in the tool loop.

- [ ] **Step 6: Update synchronous test callers mechanically.**

Search first:

```bash
rg -n "searchSources\(|executeReadOnlyTool\(" tests packages/application/src
```

Add `await` only where the changed method is invoked. Do not refactor unrelated test setup.

- [ ] **Step 7: Run the execution regression set.**

```bash
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/delegate-tools.test.ts tests/integration/extension-read-tool-execution.test.ts
corepack pnpm vitest run tests/unit/tool-loop-retry.test.ts tests/unit/tool-protocol.test.ts
corepack pnpm typecheck
```

- [ ] **Step 8: Commit async tool wiring.**

```bash
git add packages/application/src/tool-executor.ts packages/application/src/execution/provider-invocation.ts packages/application/src/execution/tool-loop.ts packages/application/src/activity-executor.ts packages/application/src/simulation-engine.ts packages/application/src/run-lifecycle.ts tests
git commit -m "refactor(search): await local semantic source search"
```

---

## Task 9: Compose Services and Pin Search Behavior at Run Creation

**Files:**

- Modify: `packages/application/src/index.ts`
- Modify: `packages/application/src/run-lifecycle.ts`
- Modify: `packages/application/src/simulation-engine.ts`
- Modify: `packages/contracts/src/run.ts`
- Modify: `apps/api/src/server.ts`
- Modify: `apps/api/src/routes/runs.ts`
- Modify: `tests/integration/run-preflight.test.ts`

**Consumes:** `LocalEmbeddingRuntime`, `SourceIndexCoordinator`, `HybridSourceSearch`, `SourceSearchRunConfig`.

**Produces:** One app-owned search subsystem and immutable, validated run search configuration.

- [ ] **Step 1: Add run-preflight tests first.**

Use a fake `EmbeddingRuntime` through a new `HarnessApplication` option. Add these cases to `tests/integration/run-preflight.test.ts`:

```ts
it('defaults omitted sourceSearch to lexical_only for API and CLI compatibility', async () => {
  const run = await app.createRun({ scenarioId: 'smoke-paros' });
  expect(run.config.sourceSearch).toEqual({ mode: 'lexical_only' });
});

it('rejects adaptive hybrid until every current source is indexed', async () => {
  await expect(app.createRun({
    scenarioId: 'smoke-paros',
    sourceSearch: {
      mode: 'adaptive_hybrid',
      modelFingerprint: fakeRuntime.model.fingerprint,
    },
  })).rejects.toMatchObject({ code: 'semantic_index_incomplete' });
});

it('persists the exact ready fingerprint for an adaptive run', async () => {
  app.scheduleSourceIndex('smoke-paros');
  await app.sourceIndex.waitForIdle();
  const run = await app.createRun({
    scenarioId: 'smoke-paros',
    sourceSearch: {
      mode: 'adaptive_hybrid',
      modelFingerprint: fakeRuntime.model.fingerprint,
    },
  });
  expect(run.config.sourceSearch).toEqual({
    mode: 'adaptive_hybrid',
    modelFingerprint: fakeRuntime.model.fingerprint,
  });
});
```

Also send a different fingerprint and expect `semantic_model_mismatch`.

- [ ] **Step 2: Run the test and confirm failures.**

```bash
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/run-preflight.test.ts
```

- [ ] **Step 3: Extend application options for testable dependency injection.**

Replace the inline options type with a named interface:

```ts
export interface HarnessApplicationOptions {
  engineFactory?: (config: RunConfig) => SimulationEngine;
  pollIntervalMs?: number;
  extensions?: HarnessExtensionRegistry;
  embeddingRuntime?: EmbeddingRuntime;
}
```

Add application-owned fields:

```ts
readonly embeddingRuntime: EmbeddingRuntime;
readonly sourceIndex: SourceIndexCoordinator;
readonly sourceSearch: HybridSourceSearch;
```

Construct them before `RunLifecycleService`:

```ts
this.embeddingRuntime = options?.embeddingRuntime ?? new LocalEmbeddingRuntime();
this.sourceIndex = new SourceIndexCoordinator(store, scenarioRoot, this.embeddingRuntime);
this.sourceSearch = new HybridSourceSearch(store, this.embeddingRuntime);
```

Pass `sourceIndex` and `sourceSearch` into `RunLifecycleService` options. Do not create these services per run or per delegate.

- [ ] **Step 4: Validate and normalize run search configuration.**

Add a small private method in `RunLifecycleService`:

```ts
private sourceSearchConfig(input: CreateRunInput, scenario: Scenario): SourceSearchRunConfig {
  const requested = input.sourceSearch ?? { mode: 'lexical_only' as const };
  if (requested.mode === 'lexical_only') return requested;
  if (requested.modelFingerprint !== this.sourceIndex.model.fingerprint) {
    throw new ConflictError('The requested embedding model does not match the active bundled model.', 'semantic_model_mismatch');
  }
  const status = this.sourceIndex.statusForScenario(scenario);
  if (status.state !== 'ready') {
    throw new ConflictError('The scenario source index is not ready. Index it first or start with lexical-only search.', 'semantic_index_incomplete');
  }
  return requested;
}
```

Call it after loading/validating the scenario and add the result to the persisted `RunConfig`:

```ts
const sourceSearch = this.sourceSearchConfig(input, scenario);
```

Insert the shorthand property `sourceSearch` immediately after `rosterSize` in the existing `RunConfig` object. Do not reorder or rewrite the other run configuration fields.

- [ ] **Step 5: Pass the shared search service to every default engine.**

For all three default `new SimulationEngine` call sites in `engineFor`, pass `this.sourceSearch`. Do not affect `engineFactory`; custom factories remain responsible for their own test behavior.

- [ ] **Step 6: Close resources in the correct order.**

Change `HarnessApplication.close()` to async:

```ts
async close(): Promise<void> {
  this.pollingPublisher.stop();
  await this.sourceIndex.close();
  this.sourceSearch.close();
}
```

Register the application teardown with Fastify:

```ts
server.addHook('onClose', async () => {
  await app.close();
});
```

Update tests to `await app.close()` where they call it directly. Find every call with `rg -n "app\.close\(\)" tests apps`. Make coordinator/runtime close idempotent because a test may explicitly close the application before closing its server. `SourceIndexCoordinator.close()` must abort queued work, await the settled queue, and then await `embeddingRuntime.close()`. Ensure the database remains open throughout this sequence.

In the create-run route, add `409: ErrorResponseSchema` to the response schema and include `sourceSearch?: SourceSearchRunConfig` in its body type so `semantic_index_incomplete` and `semantic_model_mismatch` are declared wire outcomes.

- [ ] **Step 7: Run run-creation and shutdown tests.**

```bash
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/run-preflight.test.ts tests/integration/api.test.ts tests/integration/mock-run.test.ts
corepack pnpm typecheck
```

- [ ] **Step 8: Commit composition and run pinning.**

```bash
git add packages/application/src/index.ts packages/application/src/run-lifecycle.ts packages/application/src/simulation-engine.ts packages/contracts/src/run.ts tests/integration/run-preflight.test.ts tests/integration/api.test.ts
git commit -m "feat(search): pin adaptive search mode per run"
```

---

## Task 10: Expose Index Status and Schedule Automatic Background Work

**Files:**

- Create: `tests/integration/source-index-api.test.ts`
- Modify: `packages/application/src/index.ts`
- Modify: `apps/api/src/routes/admin.ts`
- Modify: `tests/integration/api-response-schemas.test.ts`
- Modify: `tests/integration/route-security-matrix.test.ts`

**Consumes:** `SourceIndexCoordinator` application facade.

**Produces:**

```text
GET  /api/v1/source-search/config
GET  /api/v1/scenarios/:scenarioId/source-index
POST /api/v1/scenarios/:scenarioId/source-index
```

- [ ] **Step 1: Write API tests first.**

Build the server with a fake embedding runtime and assert:

```ts
const config = await server.inject({
  method: 'GET',
  url: '/api/v1/source-search/config',
  headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
});
expect(config.statusCode).toBe(200);
expect(config.json()).toMatchObject({
  selectedModelId: 'builtin-minilm-l6-v2',
  choices: [
    { id: 'builtin-minilm-l6-v2', availability: 'available', selected: true },
    { id: 'local-model', availability: 'coming_soon', selected: false },
    { id: 'inference-provider', availability: 'coming_soon', selected: false },
  ],
});

const before = await server.inject({
  method: 'GET',
  url: '/api/v1/scenarios/smoke-paros/source-index',
  headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
});
expect(before.json()).toMatchObject({ state: 'missing' });

const scheduled = await server.inject({
  method: 'POST',
  url: '/api/v1/scenarios/smoke-paros/source-index',
  headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
});
expect(scheduled.statusCode).toBe(202);
expect(scheduled.json()).toMatchObject({ state: 'indexing' });
```

Wait through the application test seam, GET again, and expect `ready`. Add 403 tests with no operator token and a 404 test for an unknown scenario.

- [ ] **Step 2: Add application facade methods.**

```ts
sourceSearchConfig(): SourceSearchConfigView {
  return this.sourceIndex.config();
}

sourceIndexStatus(scenarioId: string): SourceIndexStatus {
  return this.sourceIndex.status(scenarioId);
}

scheduleSourceIndex(scenarioId: string): SourceIndexStatus {
  return this.sourceIndex.schedule(scenarioId);
}
```

These methods validate/load the scenario through the coordinator and map missing scenarios through the existing `NotFoundError`/HTTP error path.

- [ ] **Step 3: Register typed operator-only routes.**

```ts
server.get('/api/v1/source-search/config', {
  config: { securityClass: 'operator' },
  schema: { response: { 200: SourceSearchConfigViewSchema, 403: ErrorResponseSchema } },
}, async () => app.sourceSearchConfig());

server.get('/api/v1/scenarios/:scenarioId/source-index', {
  config: { securityClass: 'operator' },
  schema: { response: { 200: SourceIndexStatusSchema, 403: ErrorResponseSchema, 404: ErrorResponseSchema } },
}, async (request) => app.sourceIndexStatus((request.params as { scenarioId: string }).scenarioId));

server.post('/api/v1/scenarios/:scenarioId/source-index', {
  config: { securityClass: 'operator' },
  schema: { response: { 202: SourceIndexStatusSchema, 403: ErrorResponseSchema, 404: ErrorResponseSchema } },
}, async (request, reply) => reply.code(202).send(
  app.scheduleSourceIndex((request.params as { scenarioId: string }).scenarioId),
));
```

Use the route module’s existing error mapping wrapper where raw thrown application errors are not already handled globally.

- [ ] **Step 4: Trigger background work after successful scenario saves.**

Update the application facade, not `DiagnosticsQueryService`, so persistence remains synchronous and save success remains independent:

```ts
saveScenarioDraft(input: ScenarioEditorDraft, mode: 'create' | 'update'): ScenarioEditorDraft {
  const saved = this.diagnostics.saveScenarioDraft(input, mode);
  this.sourceIndex.schedule(saved.id);
  return saved;
}
```

`schedule` itself must retain/catch job rejection and store a failed job state. The facade must never create an unhandled Promise and must not await indexing.

- [ ] **Step 5: Test save/index isolation.**

In `source-index-api.test.ts`, configure the fake runtime to reject. Save a valid scenario and assert the response still succeeds, then poll status and assert `failed`. This is the required proof that a model problem cannot break scenario editing.

- [ ] **Step 6: Run API tests.**

```bash
corepack pnpm vitest run -c vitest.integration.config.ts tests/integration/source-index-api.test.ts tests/integration/api.test.ts
corepack pnpm vitest run tests/unit/source-search-contract.test.ts
corepack pnpm typecheck
```

- [ ] **Step 7: Commit API and background scheduling.**

```bash
git add packages/application/src/index.ts apps/api/src/routes/admin.ts tests/integration/source-index-api.test.ts
git commit -m "feat(search): expose source index preflight API"
```

---

## Task 11: Add the Run-Start Index Preflight Experience

**Files:**

- Create: `apps/web/src/api/source-index-queries.ts`
- Create: `apps/web/src/components/SourceIndexPreflightDialog.tsx`
- Create: `tests/e2e/source-index-preflight.spec.ts`
- Modify: `apps/web/src/api/query-keys.ts`
- Modify: `apps/web/src/types.ts`
- Modify: `apps/web/src/lib.ts`
- Modify: `apps/web/src/components/CreateRunSheet.tsx`
- Modify: `apps/web/src/App.tsx`
- Modify: `apps/web/src/styles/runs.css`

**Consumes:** Source-index API and `CreateRunInput.sourceSearch`.

**Produces:** Explicit adaptive/index/wait, lexical-only, and cancel paths.

- [ ] **Step 1: Add web types and centralized query keys.**

Re-export the canonical wire types from `apps/web/src/types.ts`:

```ts
export type {
  SourceIndexStatus,
  SourceSearchConfigView,
  SourceSearchRunConfig,
} from '../../../packages/contracts/src/index.js';
```

Add keys only in `query-keys.ts`:

```ts
sourceSearchConfig: ['source-search', 'config'] as const,
sourceIndex: (scenarioId: string) => ['source-search', 'scenario', scenarioId] as const,
```

- [ ] **Step 2: Implement the query/mutation hook.**

```ts
// apps/web/src/api/source-index-queries.ts
export function useSourceIndexStatus(scenarioId: string, enabled: boolean) {
  return useQuery({
    queryKey: runKeys.sourceIndex(scenarioId),
    queryFn: () => apiRequest<SourceIndexStatus>(`/api/v1/scenarios/${scenarioId}/source-index`),
    enabled: enabled && scenarioId.length > 0,
    refetchInterval: (query) => query.state.data?.state === 'indexing' ? 500 : false,
  });
}

export function useScheduleSourceIndex() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (scenarioId: string) => apiRequest<SourceIndexStatus>(
      `/api/v1/scenarios/${scenarioId}/source-index`,
      { method: 'POST' },
    ),
    onSuccess: (status) => queryClient.setQueryData(runKeys.sourceIndex(status.scenarioId), status),
  });
}
```

If the local `apiRequest` wrapper requires a JSON body for POST, use `{}`; do not invent an index-job payload.

- [ ] **Step 3: Write the three-action dialog component.**

Use the existing `Dialog` primitive because `AlertDialog` supports only confirm/cancel.

```tsx
export type SourceIndexPreflightDialogProps = {
  open: boolean;
  status?: SourceIndexStatus;
  waiting: boolean;
  error?: string;
  onIndexAndStart: () => void;
  onLexicalOnly: () => void;
  onCancel: () => void;
};

export function SourceIndexPreflightDialog(props: SourceIndexPreflightDialogProps) {
  const indexed = props.status?.indexedResources ?? 0;
  const total = props.status?.totalResources ?? 0;
  const indexing = props.status?.state === 'indexing';
  return (
    <Dialog open={props.open} onClose={props.onCancel} label="Prepare source search" width={500}>
      <div className="source-index-dialog">
        <h2>Prepare source search</h2>
        <p>{props.waiting || indexing ? `Indexing resources ${indexed} of ${total}…` : 'Some scenario resources do not have current semantic embeddings.'}</p>
        {props.error ? <p role="alert" className="source-index-dialog__error">{props.error}</p> : null}
        <div className="source-index-dialog__actions">
          <button type="button" className="btn" onClick={props.onCancel}>Cancel</button>
          <button type="button" className="btn" onClick={props.onLexicalOnly}>Start with lexical search only</button>
          <button type="button" className="btn btn--primary" onClick={props.onIndexAndStart} disabled={props.waiting}>
            {props.waiting ? 'Waiting…' : indexing ? 'Wait and start' : 'Index resources and start'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
```

When already indexing, the primary action should be labelled “Wait and start” and set the waiting intent without resubmitting if the mutation is already pending.

- [ ] **Step 4: Integrate status into the review step.**

Enable the status query only while the sheet is open and on `review`. Render a small status row:

```tsx
<StatusIndicator
  tone={sourceIndex.data?.state === 'ready' ? 'success' : sourceIndex.data?.state === 'failed' ? 'danger' : 'warning'}
  label={sourceIndex.data?.state === 'ready'
    ? 'Semantic search ready'
    : sourceIndex.data?.state === 'indexing'
      ? `Indexing ${sourceIndex.data.indexedResources}/${sourceIndex.data.totalResources}`
      : 'Semantic index needs attention'}
/>
```

Do not block review-page rendering while status loads.

- [ ] **Step 5: Make start behavior explicit and race-safe.**

Extend the existing `onCreate` override type with:

```ts
sourceSearch: SourceSearchRunConfig;
```

The start handler must follow this state machine:

```ts
if (sourceIndex.data?.state === 'ready') {
  submitCreate({
    mode: 'adaptive_hybrid',
    modelFingerprint: sourceIndex.data.model.fingerprint,
  });
  return;
}
setPreflightOpen(true);
```

For “Index resources and start”:

```ts
setStartWhenReady(true);
if (sourceIndex.data?.state !== 'indexing') scheduleIndex.mutate(scenarioId);
```

Use an effect guarded by `startWhenReady`:

```ts
useEffect(() => {
  if (!startWhenReady || sourceIndex.data?.state !== 'ready') return;
  setStartWhenReady(false);
  setPreflightOpen(false);
  submitCreate({
    mode: 'adaptive_hybrid',
    modelFingerprint: sourceIndex.data.model.fingerprint,
  });
}, [sourceIndex.data, startWhenReady]);
```

Extract `submitCreate` with `useCallback` or include every captured dependency so React Hooks lint passes and duplicate submissions cannot occur.

If the scheduling mutation rejects or polled status becomes `failed`, clear `startWhenReady`, keep the dialog open, and show the bounded server error so the operator can retry or choose lexical-only.

For lexical-only:

```ts
setStartWhenReady(false);
setPreflightOpen(false);
submitCreate({ mode: 'lexical_only' });
```

Clear preflight/waiting state when the sheet closes or scenario ID changes.

- [ ] **Step 6: Send the selected mode from `App.create`.**

```ts
if (overrides?.sourceSearch) body.sourceSearch = overrides.sourceSearch;
```

Preserve structured API error codes in `apps/web/src/lib.ts` by replacing the current non-OK branch with:

```ts
if (!response.ok) {
  const raw = await response.text();
  let message = raw || `Request failed with status ${response.status}.`;
  let code: string | undefined;
  try {
    const parsed = JSON.parse(raw) as { error?: { code?: string; message?: string } };
    message = parsed.error?.message ?? message;
    code = parsed.error?.code;
  } catch {
    // The server can return plain text before the JSON error handler starts.
  }
  throw Object.assign(
    new Error(message),
    { status: response.status },
    code === undefined ? {} : { code },
  );
}
```

Throw an `Error & { status: number; code?: string }` with `status: response.status` and the parsed code. Existing callers continue to read `.message` unchanged.

If adaptive creation returns `semantic_index_incomplete` because status changed between poll and POST, keep the sheet open, invalidate `runKeys.sourceIndex(scenarioId)`, and show the preflight dialog again. Do not silently retry lexical-only.

- [ ] **Step 7: Style the dialog and status using existing tokens.**

Add only scoped `source-index-*` classes to `runs.css`. Reuse `.btn`, existing spacing variables, existing status colors, and the modal primitive. Do not add gradients, a new palette, or bespoke global dialog styles.

- [ ] **Step 8: Write Playwright coverage.**

The e2e must cover:

1. Missing status → Start opens “Prepare source search”.
2. Cancel closes it and creates no run.
3. Lexical-only creates a run whose detail response contains `{ sourceSearch: { mode: 'lexical_only' } }`.
4. Index-and-start shows progress and then creates an adaptive run with a fingerprint.
5. Changing the selected scenario clears the previous scenario’s preflight intent.

Use the e2e server’s deterministic/fake embedding seam. If the seam does not yet accept `EmbeddingRuntime`, extend its application options in the smallest possible change; do not make every browser test load the real ONNX model.

- [ ] **Step 9: Run web and e2e checks.**

```bash
corepack pnpm typecheck
corepack pnpm lint
corepack pnpm playwright test tests/e2e/source-index-preflight.spec.ts
```

- [ ] **Step 10: Commit the preflight UI.**

```bash
git add apps/web/src/api/source-index-queries.ts apps/web/src/api/query-keys.ts apps/web/src/types.ts apps/web/src/lib.ts apps/web/src/components/SourceIndexPreflightDialog.tsx apps/web/src/components/CreateRunSheet.tsx apps/web/src/App.tsx apps/web/src/styles/runs.css tests/e2e/source-index-preflight.spec.ts
git commit -m "feat(search): add run-start embedding preflight"
```

---

## Task 12: Add the Locked Embedding Settings Section

**Files:**

- Modify: `apps/web/src/api/source-index-queries.ts`
- Modify: `apps/web/src/components/SettingsPage.tsx`
- Modify: `apps/web/src/styles/settings.css`
- Modify: `tests/e2e/settings.spec.ts`

**Consumes:** `GET /api/v1/source-search/config`.

**Produces:** Read-only bundled selection plus two disabled Coming soon choices.

- [ ] **Step 1: Add the config query.**

```ts
export function useSourceSearchConfig() {
  return useQuery({
    queryKey: runKeys.sourceSearchConfig,
    queryFn: () => apiRequest<SourceSearchConfigView>('/api/v1/source-search/config'),
    staleTime: Infinity,
  });
}
```

The response is compile-time configuration, so it should not poll or refetch on focus.

- [ ] **Step 2: Add a Settings e2e assertion first.**

```ts
await page.getByRole('button', { name: 'Embeddings' }).click();
await expect(page.getByText('MiniLM-L6-v2 (bundled)')).toBeVisible();
await expect(page.getByText('Locally hosted model')).toBeVisible();
await expect(page.getByText('Inference provider')).toBeVisible();
await expect(page.getByText('Coming soon', { exact: false })).toHaveCount(2);
await expect(page.getByRole('radio', { name: /Locally hosted model/ })).toBeDisabled();
await expect(page.getByRole('radio', { name: /Inference provider/ })).toBeDisabled();
```

- [ ] **Step 3: Add the navigation section.**

```ts
const NAV_SECTIONS = [
  { id: 'provider-settings', label: 'Provider' },
  { id: 'embedding-settings', label: 'Embeddings' },
];
const DEFAULT_SECTION_ID = 'provider-settings';
const LAST_SECTION_ID = 'embedding-settings';
```

- [ ] **Step 4: Render choices as non-editable product state.**

```tsx
<section id="embedding-settings" className="settings-section">
  <SectionHeader
    title="Embeddings"
    detail="Semantic source search runs locally with the bundled model. Additional model sources are planned but are not configurable yet."
  />
  <div className="embedding-options" role="radiogroup" aria-label="Embedding model">
    {(sourceSearchConfig.data?.choices ?? []).map((choice) => (
      <label key={choice.id} className={`embedding-option${choice.selected ? ' is-selected' : ''}`}>
        <input
          type="radio"
          name="embedding-model"
          checked={choice.selected}
          disabled={choice.availability !== 'available'}
          readOnly
          aria-label={choice.label}
        />
        <span>
          <strong>{choice.label}</strong>
          <small>{choice.availability === 'coming_soon' ? 'Coming soon' : 'Bundled · local · 384 dimensions'}</small>
        </span>
      </label>
    ))}
  </div>
</section>
```

Render a normal inline loading/error notice if the config query is not available. Do not add a save button or mutate the general settings draft.

- [ ] **Step 5: Add scoped styles and verify accessibility.**

Use existing border, surface, muted text, focus, and selected-row tokens. Disabled options must remain readable and expose the native disabled state. Verify keyboard navigation reaches the active option and skips disabled choices.

- [ ] **Step 6: Run settings tests.**

```bash
corepack pnpm typecheck
corepack pnpm lint
corepack pnpm playwright test tests/e2e/settings.spec.ts
```

- [ ] **Step 7: Commit locked settings.**

```bash
git add apps/web/src/api/source-index-queries.ts apps/web/src/components/SettingsPage.tsx apps/web/src/styles/settings.css tests/e2e/settings.spec.ts
git commit -m "feat(search): show locked embedding model settings"
```

---

## Task 13: Prove Load Bounds, Regression Behavior, and Release Readiness

**Files:**

- Modify: `tests/integration/hybrid-source-search.test.ts`
- Modify: `tests/integration/source-index-coordinator.test.ts`
- Modify: `tests/integration/delegate-tools.test.ts`
- Modify: any API response fixture that now includes `sourceSearch`
- Modify: documentation only if verification reveals a real mismatch

**Consumes:** Complete implementation.

**Produces:** Evidence that the feature is useful, bounded, backward compatible, and offline.

- [ ] **Step 1: Add load-bound assertions.**

Use instrumented fakes or constructor options; do not depend on timing alone. Prove:

```ts
expect(fakeRuntime.workerStarts).toBe(0); // after app construction and status GET
expect(fakeRuntime.embedQueryCalls).toBe(0); // after a strict lexical hit
expect(fakeRuntime.maxConcurrentCalls).toBe(1); // after scheduling multiple scenarios
expect(fakeRuntime.embedQueryCalls).toBe(1); // same normalized fallback query twice, cache hit
expect(search.cacheStats()).toMatchObject({ queryEntries: 2, runIndexEntries: 2 });
```

For cache-bound tests, instantiate `HybridSourceSearch` with test-only limits `{ queryCacheMax: 2, runIndexCacheMax: 2 }`, add a third entry, and assert the least recently used entry was evicted. Keep `cacheStats()` numeric; never expose cached text or vectors.

- [ ] **Step 2: Add the empty-search regression corpus.**

Create a small synthetic scenario source where no single chunk contains all verbose query terms but multiple chunks contain useful terms. Assert:

```ts
const result = await search.search(run.id, 'policy enforcement financing transboundary waste', 5);
expect(result.results.length).toBeGreaterThan(0);
expect(['lexical_relaxed', 'hybrid']).toContain(result.retrievalMode);
```

Add a semantically paraphrased query with the fake embedding vectors and assert the intended chunk ranks first. Do not make unit tests depend on exact floating-point output from the real model; the one real-runtime smoke test is sufficient.

- [ ] **Step 3: Verify snapshot deduplication.**

Create two runs from the same ready scenario and assert:

```ts
expect(store.semanticIndex.vectorCount(fakeRuntime.model.fingerprint)).toBe(vectorCountAfterFirstIndex);
expect(fakeRuntime.embedSourceCalls).toBe(sourceCountAfterFirstIndex);
```

This guards against accidentally keying embeddings by `scenario_snapshot_id`.

- [ ] **Step 4: Verify immutable run behavior.**

Create a lexical-only run, finish indexing afterward, then perform a strict-miss search and assert `embedQueryCalls` does not increase. Create an adaptive run after readiness and assert the same query does use semantic retrieval. This is the regression proof for no mid-run mode changes.

- [ ] **Step 5: Verify offline execution.**

Run the real-runtime integration test with outbound HTTP interception or a temporary replacement of `globalThis.fetch` that throws. The worker itself must still succeed because `allowRemoteModels` is false and all assets are present. Also verify no new files appear in `.cache` or the user home directory.

- [ ] **Step 6: Run the focused feature suite.**

```bash
corepack pnpm vitest run \
  tests/unit/source-search-contract.test.ts \
  tests/unit/lexical-query.test.ts \
  tests/unit/rank-fusion.test.ts \
  tests/unit/bundled-embedding-assets.test.ts

corepack pnpm vitest run -c vitest.integration.config.ts \
  tests/integration/semantic-index-repository.test.ts \
  tests/integration/local-embedding-runtime.test.ts \
  tests/integration/source-index-coordinator.test.ts \
  tests/integration/hybrid-source-search.test.ts \
  tests/integration/source-index-api.test.ts \
  tests/integration/delegate-tools.test.ts \
  tests/integration/run-preflight.test.ts

corepack pnpm playwright test \
  tests/e2e/source-index-preflight.spec.ts \
  tests/e2e/settings.spec.ts
```

- [ ] **Step 7: Run all repository quality gates.**

```bash
corepack pnpm lint
corepack pnpm typecheck
corepack pnpm check:architecture
corepack pnpm check:architecture:fixture
corepack pnpm test
corepack pnpm test:integration
corepack pnpm build
```

Run the full Playwright suite if the local environment has its required browser/runtime setup:

```bash
corepack pnpm test:e2e
```

- [ ] **Step 8: Run database and diff hygiene checks.**

```bash
git diff --check
git status --short
git diff --stat
git diff --name-only -z | xargs -0 rg -n "TODO|TBD|not implemented|placeholder" || true
```

Inspect every match. Existing contextual prose is acceptable; unfinished implementation placeholders are not.

- [ ] **Step 9: Perform contract/type consistency review.**

Check these exact invariants:

- `SourceSearchRunConfig` has one canonical definition in contracts.
- TypeBox request/response schemas match TypeScript types and `toRunConfigResponse` includes `sourceSearch`.
- API, web, and application all use the same model fingerprint returned by the coordinator.
- `source_embedding_segments.input_hash` always has a matching `embedding_vectors` row.
- Vector dimensions are 384 at worker, repository write, repository read, and query scan boundaries.
- Source segment chunk indices exist in every run snapshot that carries the same `source_hash`.
- Strict lexical hit returns before query embedding and run-vector loading.
- Semantic failure returns relaxed lexical results.
- Scenario save returns before embedding completion and cannot reject because of an index job.
- Application shutdown terminates the worker before the database is closed.

- [ ] **Step 10: Perform spec-coverage review.**

Re-read `docs/superpowers/specs/2026-09-02-adaptive-hybrid-source-search-design.md` and map each acceptance criterion to one automated test. Add a test for any criterion without evidence; do not weaken the spec to match an incomplete implementation.

- [ ] **Step 11: Manual smoke test in the development UI.**

```bash
corepack pnpm dev:api
corepack pnpm dev:web
```

In a separate shell, verify health and config:

```bash
curl -fsS http://127.0.0.1:4310/health
curl -fsS -H 'Authorization: Bearer dev-operator-token' http://127.0.0.1:4310/api/v1/source-search/config
```

Then verify in the browser:

1. Settings shows the bundled model selected and both future choices disabled.
2. Open Create run and reach Review.
3. Missing/stale resources produce the three-choice dialog.
4. Index-and-start reports progress and starts adaptive mode after readiness.
5. A second run of the same scenario does not index again.
6. Lexical-only starts immediately and still returns relaxed FTS results.
7. A verbose/paraphrased preparation search returns a useful resource instead of an empty list.

- [ ] **Step 12: Commit final regression evidence.**

```bash
git add tests packages apps migrations scripts assets docs/superpowers
git commit -m "test(search): verify hybrid retrieval and load bounds"
```

If there are no changes after the final verification task, do not create an empty commit.

---

## Implementation Notes for the External Agent

### Approved lifecycle correction — 2026-09-03

The user approved replacing the worker thread with one restartable child process.
ONNX Runtime 1.21 keeps native JavaScript constructor references in process-wide
static storage; repeated worker-thread teardown/recreation reproduced registration
errors and native crashes even with explicit model disposal. Process isolation
supersedes the worker-thread transport in the original plan; it does not change
the bundled model, fingerprint, public runtime interface, or retrieval behavior.

Implementation and verification sequence:

1. Reproduce the existing idle-restart and final-close regression tests in
   `tests/integration/local-embedding-runtime.test.ts`.
2. In `local-embedding-runtime.ts`, lazily fork `local-embedding-process.mjs` with
   advanced IPC serialization (preserving Float32Array), a 256 MiB JavaScript
   heap ceiling, and bundled model metadata only. Keep one shared child for all
   runtime owners. Never preload Transformers or ONNX in the API process.
3. In the child, retain tokenizer segmentation, batches of eight, query-first
   scheduling, and local-only model loading. Yield between batches to receive
   IPC queries/cancellations. Exit when the parent disconnects.
4. Retire the child after 120 seconds idle or final-owner close. Reject pending
   work on cancellation, close, IPC failure, or child exit. Await actual exit
   before creating a replacement; enforce bounded termination. Requests waiting
   for teardown must remain cancellable and must not spawn after cancellation.
5. Adapt the segment-reuse transport observations and add real-process tests for
   repeated restarts, crash recovery, concurrent owners, cancellation during
   retirement, and parent disconnect. Run each new test red before its fix.
6. Verify the runtime/coordinator/search/repository integration suites, source
   contract/lexical/model unit tests, migration 079, browser preflight flow, build,
   and changed-file lint. Report unrelated baseline check failures separately.

```bash
corepack pnpm exec vitest run -c vitest.integration.config.ts tests/integration/local-embedding-runtime.test.ts
corepack pnpm build
node node_modules/@playwright/test/cli.js test tests/e2e/source-index-preflight.spec.ts --reporter=line
```

No new embedding dependency, model choice, inference provider, or retrieval model
is introduced. Work remains directly in the project; do not commit or push unless
the user requests it.

Verification completed on 2026-09-03:

- 49 runtime/index/search integration cases, 2 migration cases, 7 source-search
  unit cases, and 4 browser preflight cases passed (62 focused tests).
- A separate real-model stress probe completed 20 successive start/query/close
  cycles without native crashes; lifecycle and scheduling regression tests passed.
- Production build, changed runtime/UI lint, and diff whitespace checks passed.
- Full-project type-checking still reports the previously identified unrelated
  roll-call/GSL/substream/web-search test errors. The architecture check still
  reports the same five existing application-layer raw-SQL violations.
- Independent review's segmentation-priority finding was reproduced, fixed with
  resumable segmentation, and cleared in follow-up review.

### Original implementation guidance

- Start from a clean branch at commit `b69c78f` or re-map line locations if `main` has advanced. File names and symbols are authoritative; line numbers in older docs are not.
- Execute tasks in order. The migration and contract slices intentionally land before runtime wiring.
- Keep the real model test focused: one normalization/semantic sanity check and one segmentation check. Most ranking/index tests must use a deterministic fake runtime.
- `better-sqlite3` is synchronous; keep transactions short and never run model inference inside a database transaction.
- A scenario’s source `hash` covers its text. Embedding text-only segments therefore allows metadata/title changes without recomputing vectors; title relevance is handled by weighted FTS.
- Historical semantic mappings are intentionally retained. Do not add cleanup until a separate retention policy accounts for scenarios and historical run snapshots.
- If Transformers.js 3.8.1’s exact tokenizer return shape differs from the worker excerpt, inspect its bundled TypeScript declarations and adapt only the token-count accessor. Do not change the pinned package/model/revision or fall back to remote loading.
- If the worker cannot locate source-relative assets under a packaged launch mode, add one tested path resolver at the application boundary. Do not introduce an operator-configurable model directory in this release.
- Keep commit scopes as listed. Before handing off, include failing/passing command evidence and call out any skipped full-browser test with the environmental reason.
