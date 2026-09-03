# Adaptive Hybrid Source Search Design

**Date:** 2026-09-02

**Status:** Approved for implementation

**Scope:** Scenario-local resource indexing and the `search_sources` preparation tool

**Approved amendment (2026-09-03):** The embedding worker is implemented as one
lazy, restartable child process, not a Node worker thread. ONNX Runtime 1.21's
process-wide native references made thread restarts unsafe. The child uses
binary-preserving IPC and yields between segmentation units and inference batches
for foreground queries/cancellation. It exits after 120 seconds idle or final
runtime close; a replacement waits for actual process exit. All model, API,
indexing, cache, and search-mode requirements remain unchanged. This amendment
supersedes worker-thread/same-process references below; see the implementation
plan's lifecycle correction for verified behavior.

## Purpose

Replace the current all-terms-must-match FTS search with an adaptive hybrid search path that returns useful local-resource results without making every query pay an embedding cost.

The system uses improved SQLite FTS5/BM25 first. It invokes a small, bundled local embedding model only when strict lexical search returns no result. No generative retrieval model, reranker, remote inference provider, or user-supplied model is included in this release.

## Product Decisions

- The default embedding model is bundled with the application and runs locally.
- The fixed model is `Xenova/all-MiniLM-L6-v2`, quantized ONNX, producing 384-dimensional normalized vectors.
- The runtime API is Transformers.js `pipeline('feature-extraction', modelId, options)` with `{ pooling: 'mean', normalize: true }`.
- Transformers.js must be configured with `allowRemoteModels = false`; embedding must never cause a network request.
- “Locally hosted model” and “Inference provider” appear in Settings as disabled options marked **Coming soon**.
- No provider model discovery or model-capability classification is implemented in this release.
- A scenario save schedules missing embedding work automatically at low concurrency.
- Starting a run checks the selected scenario’s index. The operator may index and wait, cancel, or start with lexical-only search.
- A run’s search mode is immutable. A lexical-only run does not begin using semantic search merely because background indexing finishes later.
- All resources remain available to lexical search. “Continue without embedding” never hides unembedded resources.

## Current Problem

`DelegateToolExecutor.searchSources` tokenizes the query, quotes every token, and joins the tokens with `AND`. `ScenarioRepository.searchSources` executes that FTS5 expression and orders by source/chunk identity rather than relevance.

Observed against the current development database:

- 262 source searches were recorded.
- 148 returned no result (56.5%).
- Replaying those empty searches with relaxed `OR` matching and BM25 produced candidates for all 148.
- The database held 252 snapshot-scoped chunks but only 13 unique resource content hashes, so snapshot-keyed embeddings would waste CPU and storage.

## Goals

- Make verbose or paraphrased agent queries return relevant local resources.
- Avoid loading the embedding model for strong lexical matches or lexical-only runs.
- Compute a resource embedding only once per model/input fingerprint, even when many run snapshots contain it.
- Keep model work off the API event loop.
- Bound worker count, batching, caches, and in-memory vector indexes.
- Provide explicit run-start behavior when an index is missing, stale, running, or failed.
- Keep existing source access auditing and source-read budget behavior unchanged.

## Non-Goals

- RAG answer generation, summarization, or reranking.
- Provider-hosted embeddings, OpenRouter/Gemini embedding calls, or provider model filtering.
- Arbitrary local model selection.
- ANN/vector-database extensions.
- Cross-machine index sharing.
- Re-embedding every scenario at process startup.
- Changing the source-read budget semantics.
- Automatically rewriting an agent’s query.

## Architecture

```text
scenario save ───────────────┐
                            v
run preflight ──────> SourceIndexCoordinator ──> one LocalEmbeddingWorker
                            │                         │
                            │                         v
                            └──────────────> SemanticIndexRepository
                                                  │
search_sources                                    │
      │                                           │
      v                                           │
strict FTS5 + BM25 ── result exists ─────────> return lexical results
      │ no result
      v
relaxed FTS5 + BM25 ───────────────┐
                                   ├─> RRF + chunk dedupe ─> results
query embedding + exact vector scan┘
```

### Components

`SourceIndexCoordinator`

- Loads the current validated scenario.
- Compares current resource hashes with durable index state for the fixed model fingerprint.
- Deduplicates concurrent jobs by scenario ID.
- Queues at most one active source-embedding job process-wide.
- Reuses vectors and segment mappings already present for the same resource hash.
- Records progress in memory and durable completion state in SQLite.
- Treats background failures as non-fatal; lexical search remains usable.

`LocalEmbeddingWorker`

- Owns Transformers.js and the ONNX model inside one Node worker thread.
- Loads only local assets and rejects remote loading.
- Segments documents using the model tokenizer, embeds batches sequentially, and returns transferable `Float32Array` buffers.
- Supports query embedding and source segmentation/embedding.
- Terminates after an idle timeout and can be recreated lazily.

`SemanticIndexRepository`

- Stores normalized vectors as float32 BLOBs.
- Keys vectors by `(model_fingerprint, input_hash)`.
- Keys segment mappings by `(model_fingerprint, source_hash, source_chunk_index, segment_index)`.
- Tracks which hash of each logical scenario resource was indexed, allowing `missing` and `stale` to be distinguished.
- Loads vectors only for source hashes present in a run’s immutable scenario snapshot.

`HybridSourceSearch`

- Builds sanitized strict and relaxed FTS5 queries.
- Returns immediately when strict lexical search finds at least one chunk.
- On strict lexical miss, always performs relaxed lexical search.
- Adds semantic candidates only for runs pinned to adaptive hybrid mode and a ready model fingerprint.
- Performs an exact cosine scan over normalized vectors, fuses ranked lists with reciprocal rank fusion, and deduplicates by source chunk.
- Fails open to relaxed lexical results if semantic query embedding or vector loading fails.

## Fixed Model and Runtime

| Property | Value |
|---|---|
| UI ID | `builtin-minilm-l6-v2` |
| Hugging Face model | `Xenova/all-MiniLM-L6-v2` |
| Pinned model revision | `751bff37182d3f1213fa05d7196b954e230abad9` |
| ONNX file | `onnx/model_quantized.onnx` |
| ONNX SHA-256 | `afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1` |
| ONNX size | 22,972,370 bytes |
| Dimensions | 384 |
| Pooling | mean |
| Output normalization | L2 |
| Runtime package | `@huggingface/transformers@3.8.1` |
| License | Apache-2.0 |

The model fingerprint must include every choice that can change vector values:

```text
local:Xenova/all-MiniLM-L6-v2@751bff37182d3f1213fa05d7196b954e230abad9:q8:mean:l2:segment-v1
```

The application calls the local model with:

```ts
const extractor = await pipeline(
  'feature-extraction',
  'Xenova/all-MiniLM-L6-v2',
  { dtype: 'q8' },
);
const tensor = await extractor(texts, { pooling: 'mean', normalize: true });
```

Before pipeline creation, the worker must set:

```ts
env.allowLocalModels = true;
env.allowRemoteModels = false;
env.localModelPath = bundledModelsRoot;
env.useFSCache = false;
```

This is deliberately a local library API, not an HTTP API. The model and the application are in the same process boundary, with inference isolated in a worker thread.

## Semantic Segmentation

- Segment full source text, not run-snapshot copies.
- Target 224 model tokens with a 32-token overlap.
- Use the actual bundled tokenizer to count tokens.
- Preserve UTF-16 character offsets into the original source text.
- Prefer a whitespace boundary near the token-safe end, then re-tokenize to guarantee the segment remains at or below 224 tokens.
- Map each segment to the existing large source chunk that contains its midpoint. Existing chunks remain the unit returned to `read_source`.
- Embed segment text only. Titles are handled by weighted FTS and do not force re-embedding when only metadata changes.
- Hash the exact normalized segment text with SHA-256. The model fingerprint is a separate key component.

The existing source chunk offsets must be used rather than recomputed by summing chunk lengths, because large chunks overlap.

## Lexical Search

Migration 078 rebuilds the FTS table with title and text columns:

```sql
CREATE VIRTUAL TABLE source_chunks_fts USING fts5(
  chunk_id UNINDEXED,
  title,
  text,
  tokenize='porter unicode61'
);
```

Results order by `bm25(source_chunks_fts, 0.0, 4.0, 1.0)`, weighting titles four times more than body text.

Query construction:

- Extract Unicode letters/numbers and internal `_`/`-` characters.
- Lowercase, deduplicate, and remove a small fixed English stop-word list.
- If stop-word removal leaves nothing, fall back to the original sanitized tokens.
- Strict query: quoted prefix terms joined with `AND`.
- Relaxed query: the same terms joined with `OR`.
- A non-empty strict result is considered strong enough to skip semantic inference. This intentionally minimizes load.

## Hybrid Ranking

Hybrid ranking runs only after strict lexical search returns zero rows.

1. Retrieve up to `maxResults * 4` relaxed lexical candidates.
2. If the run is adaptive hybrid, embed the normalized query.
3. Exact-scan only vectors reachable from the run snapshot’s source hashes.
4. Discard semantic segments below cosine similarity `0.25`.
5. Keep up to `maxResults * 4` semantic candidates.
6. Deduplicate semantic segments by `(sourceId, chunkIndex)`, keeping the highest cosine score.
7. Fuse rankings with RRF constant `60`: lexical weight `1.0`, semantic weight `0.85`.
8. Stable tie-break by source ID then chunk index.
9. Return at most `maxResults` chunks.

Search tool output adds diagnostic metadata without changing the existing result fields:

```ts
{
  results: Array<{ sourceId: string; title: string; chunkIndex: number; excerpt: string }>;
  retrievalMode: 'lexical_strict' | 'lexical_relaxed' | 'hybrid';
  semanticAvailable: boolean;
}
```

## Persistence Model

Migration 078 adds three tables.

```sql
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

CREATE TABLE scenario_source_index_state (
  scenario_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  model_fingerprint TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  segment_count INTEGER NOT NULL CHECK (segment_count >= 0),
  indexed_at TEXT NOT NULL,
  PRIMARY KEY (scenario_id, resource_id, model_fingerprint)
);
```

Vector encoding is little-endian float32. A 384-dimensional vector occupies 1,536 bytes before SQLite overhead. Repository reads validate dimension, byte length, finite values, and approximate unit norm.

Old vectors and mappings are retained in v1 because another scenario or historical run may still reference the same source hash. Garbage collection is out of scope.

## Index State and Lifecycle

The operator-facing state is:

```ts
type SourceIndexState = 'ready' | 'missing' | 'stale' | 'indexing' | 'failed';
```

- `ready`: every current scenario resource has a state row for its current hash and its segment/vector rows are complete.
- `missing`: one or more current resources have never been indexed for the fingerprint.
- `stale`: a logical resource was indexed previously but its current content hash differs.
- `indexing`: a process-local job is currently filling missing/stale resources.
- `failed`: the most recent process-local job failed and coverage is still incomplete.

On scenario save, scheduling is fire-and-forget and must not change save success. On process restart, an in-memory `indexing` or `failed` marker disappears; durable coverage again yields `ready`, `missing`, or `stale`, and work can resume safely.

## Run Pinning and Backward Compatibility

`RunConfig` gains:

```ts
sourceSearch?:
  | { mode: 'lexical_only' }
  | { mode: 'adaptive_hybrid'; modelFingerprint: string };
```

- Existing runs without this field behave as lexical-only.
- API/CLI callers that omit `sourceSearch` create lexical-only runs for backward compatibility.
- The web create-run flow always sends an explicit mode.
- Creating an adaptive run while coverage is not `ready` returns `409 semantic_index_incomplete`.
- The exact model fingerprint is persisted, so model changes cannot silently reinterpret stored vectors.

## API

All endpoints remain operator-only.

```text
GET  /api/v1/source-search/config
GET  /api/v1/scenarios/:scenarioId/source-index
POST /api/v1/scenarios/:scenarioId/source-index
```

`GET /source-search/config` returns the selected bundled model and the two disabled Coming soon choices. The POST schedules idempotent background work and returns `202` with the current status; clients poll the GET until terminal.

## Web Experience

The create-run review step displays current source-index status.

- Ready: show “Semantic search ready”; Start creates an adaptive run.
- Missing/stale/failed: Start opens a three-action dialog.
- Indexing: Start opens the same dialog with live progress.
- “Index resources and start”: schedule or join the job, poll, then create an adaptive run once ready.
- “Start with lexical search only”: create immediately with every resource available to FTS.
- “Cancel”: close the dialog without creating a run.

Settings gains an “Embeddings” section:

- `MiniLM-L6-v2 (bundled)` — selected and available.
- `Locally hosted model` — disabled, Coming soon.
- `Inference provider` — disabled, Coming soon.

No editable model ID, URL, provider, or credential control is shown.

## Load and Latency Budgets

- Maximum active embedding workers: 1.
- Maximum concurrent source jobs: 1.
- Document embedding batch size: 8 segments.
- Coalesce up to 8 waiting query embeddings into one model call.
- Service query batches before the next background document batch so indexing cannot monopolize the worker.
- Work yields between source documents.
- Worker idle termination: 120 seconds after the last request.
- Query-vector cache: maximum 64 entries, 10-minute TTL.
- Run-vector cache: maximum 4 indexes, 5-minute idle TTL.
- No model load during app startup, status checks, lexical-only runs, or successful strict FTS searches.
- No startup-wide scenario indexing sweep.
- Exact scan is accepted until measured segment counts justify ANN; do not add a vector extension preemptively.

## Failure Behavior

- Missing model assets: index job becomes `failed`; scenario save still succeeds; run can start lexical-only.
- Corrupt vector BLOB: skip semantic search for that request, log one bounded diagnostic, and return relaxed lexical results.
- Worker crash: reject the active request, terminate the worker, and create a fresh worker on the next scheduled request.
- API shutdown: terminate the worker and clear idle/cache timers before the database is closed.
- Search cancellation: the current small inference batch may finish, but no additional batch is scheduled after the abort signal is observed.
- Index write: vectors, mappings, and the scenario-resource completion row commit atomically per resource.

## Acceptance Criteria

- A verbose query whose terms are distributed across a resource returns relaxed or hybrid results instead of an empty list.
- A paraphrase with no useful lexical overlap returns a semantically relevant local chunk in an adaptive run.
- A strict lexical hit does not instantiate the embedding worker.
- Identical resource content across scenario saves and run snapshots is embedded once per model fingerprint/input hash.
- Updating one resource makes only that logical resource stale and re-embeds only new segments.
- A failed index never prevents lexical-only run creation.
- Adaptive run creation is rejected until the selected scenario is fully ready.
- Search mode is stable for the lifetime of a run.
- All existing source access audit rows and source-read accounting remain present.
- Tests, typecheck, lint, architecture checks, build, migration tests, and the focused browser flow pass.

## References

- [Transformers.js feature-extraction pipeline](https://huggingface.co/docs/transformers.js/v3.8.1/en/api/pipelines)
- [Transformers.js local-model configuration](https://huggingface.co/docs/transformers.js/v3.8.1/en/custom_usage)
- [Xenova/all-MiniLM-L6-v2 model repository](https://huggingface.co/Xenova/all-MiniLM-L6-v2)
