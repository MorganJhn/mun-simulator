import { createHash } from 'node:crypto';
import { loadScenario, type Scenario } from '../../../scenario/src/index.js';
import type { HarnessDatabase } from '../../../persistence/src/index.js';
import type { EmbeddingRuntime } from './types.js';
import { BUNDLED_EMBEDDING_MODEL } from './model.js';
import type { SourceIndexState, SourceIndexStatus, SourceSearchConfigView, EmbeddingModelSummary } from '../../../contracts/src/index.js';

export interface SourceIndexService {
  readonly model: EmbeddingModelSummary;
  config(): SourceSearchConfigView;
  status(scenarioId: string): SourceIndexStatus;
  statusForScenario(scenario: Scenario): SourceIndexStatus;
  schedule(scenarioId: string): SourceIndexStatus;
  close(): Promise<void>;
}

type Job = {
  activeResourceId?: string | undefined;
  controller: AbortController;
  error?: string | undefined;
  rerunRequested: boolean;
  promise: Promise<void>;
};

function boundErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const truncated = raw.length > 300 ? raw.slice(0, 300) : raw;
  // strip filesystem paths and stack traces generically
  return truncated.split('\n')[0]?.trim() || 'indexing failed';
}

export class SourceIndexCoordinator implements SourceIndexService {
  readonly model: EmbeddingModelSummary;
  private readonly jobs = new Map<string, Job>();
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: HarnessDatabase,
    private readonly scenarioRoot: string,
    private readonly runtime: EmbeddingRuntime,
  ) {
    this.model = this.runtime.model as unknown as EmbeddingModelSummary;
  }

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

  status(scenarioId: string): SourceIndexStatus {
    const scenario = loadScenario(this.scenarioRoot, scenarioId);
    return this.statusForScenario(scenario);
  }

  statusForScenario(scenario: Scenario): SourceIndexStatus {
    const fingerprint = this.runtime.model.fingerprint;
    const model: EmbeddingModelSummary = {
      id: this.runtime.model.id,
      label: this.runtime.model.label,
      fingerprint,
      dimensions: this.runtime.model.dimensions,
    } as EmbeddingModelSummary;
    const job = this.jobs.get(scenario.id);
    const totalResources = scenario.sources.length;
    let indexedResources = 0;
    const pendingResourceIds: string[] = [];
    const staleIds: string[] = [];
    const missingIds: string[] = [];

    for (const source of scenario.sources) {
      const indexed = this.store.semanticIndex.indexedResource(scenario.id, source.id, fingerprint);
      if (!indexed) {
        missingIds.push(source.id);
        pendingResourceIds.push(source.id);
      } else if (indexed.sourceHash !== source.hash) {
        staleIds.push(source.id);
        pendingResourceIds.push(source.id);
      } else if (!this.store.semanticIndex.hasCompleteSource(source.hash, fingerprint)) {
        missingIds.push(source.id);
        pendingResourceIds.push(source.id);
      } else {
        indexedResources += 1;
      }
    }

    let state: SourceIndexState;
    let error: string | undefined;
    let activeResourceId: string | undefined;

    if (job && job.error === undefined) {
      state = 'indexing';
      activeResourceId = job.activeResourceId;
      // do not expose error during indexing
    } else if (job?.error !== undefined) {
      state = 'failed';
      error = job.error;
    } else if (staleIds.length > 0) {
      state = 'stale';
    } else if (missingIds.length > 0) {
      state = 'missing';
    } else {
      state = 'ready';
    }

    const base: SourceIndexStatus = {
      scenarioId: scenario.id,
      model,
      state,
      totalResources,
      indexedResources,
      pendingResourceIds,
    } as SourceIndexStatus;
    if (activeResourceId !== undefined) {
      (base as unknown as Record<string, unknown>).activeResourceId = activeResourceId;
    }
    if (error !== undefined) {
      (base as unknown as Record<string, unknown>).error = error;
    }
    return base;
  }

  schedule(scenarioId: string): SourceIndexStatus {
    const existing = this.jobs.get(scenarioId);
    if (existing && existing.error === undefined) {
      existing.rerunRequested = true;
      return this.status(scenarioId);
    }
    if (existing?.error !== undefined) this.jobs.delete(scenarioId);
    const job: Job = {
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
        if (job.controller.signal.aborted) {
          if (this.jobs.get(scenarioId) === job) this.jobs.delete(scenarioId);
          return;
        }
        job.error = boundErrorMessage(error);
      },
    );
    job.promise = settled;
    // queue must stay resolved to keep FIFO alive
    this.queue = settled.catch(() => {});
    return this.status(scenarioId);
  }

  async waitForIdle(): Promise<void> {
    await this.queue;
  }

  async close(): Promise<void> {
    for (const job of this.jobs.values()) {
      try {
        job.controller.abort();
      } catch {}
    }
    try {
      await this.queue;
    } catch {}
    this.jobs.clear();
    await this.runtime.close();
  }

  private async indexScenario(scenarioId: string, job: Job): Promise<void> {
    if (job.controller.signal.aborted) return;
    const scenario = loadScenario(this.scenarioRoot, scenarioId);
    const fingerprint = this.runtime.model.fingerprint;
    for (const source of scenario.sources) {
      if (job.controller.signal.aborted) return;
      const indexed = this.store.semanticIndex.indexedResource(scenario.id, source.id, fingerprint);
      if (indexed && indexed.sourceHash === source.hash && this.store.semanticIndex.hasCompleteSource(source.hash, fingerprint)) {
        continue;
      }
      if (
        this.store.semanticIndex.linkExistingSource({
          scenarioId: scenario.id,
          resourceId: source.id,
          sourceHash: source.hash,
          modelFingerprint: fingerprint,
        })
      ) {
        continue;
      }
      if (job.controller.signal.aborted) return;
      job.activeResourceId = source.id;
      let embedded;
      try {
        embedded = await this.runtime.embedSource(
          {
            id: source.id,
            hash: source.hash,
            text: source.text,
            chunks: source.chunks.map(({ index, startOffset, endOffset }) => ({ index, startOffset, endOffset })),
          },
          job.controller.signal,
          (inputHashes) => this.store.semanticIndex.loadVectorsByInputHash(fingerprint, inputHashes),
        );
      } catch (e) {
        if (job.controller.signal.aborted) {
          job.activeResourceId = undefined;
          return;
        }
        throw e;
      }
      if (job.controller.signal.aborted) {
        job.activeResourceId = undefined;
        return;
      }
      if (job.controller.signal.aborted) return;
      const segments = embedded.segments.map((segment) => ({
        sourceChunkIndex: segment.sourceChunkIndex,
        segmentIndex: segment.segmentIndex,
        startOffset: segment.startOffset,
        endOffset: segment.endOffset,
        inputHash: createHash('sha256').update(segment.text.normalize('NFC')).digest('hex'),
        vector: segment.vector,
      }));
      if (job.controller.signal.aborted) {
        job.activeResourceId = undefined;
        return;
      }
      this.store.semanticIndex.writeSourceIndex({
        scenarioId: scenario.id,
        resourceId: source.id,
        sourceHash: source.hash,
        modelFingerprint: fingerprint,
        dimensions: this.runtime.model.dimensions,
        segments,
      });
      job.activeResourceId = undefined;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    job.activeResourceId = undefined;
  }

  private safeError(error: unknown): string {
    return boundErrorMessage(error);
  }
}
