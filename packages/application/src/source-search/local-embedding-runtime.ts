import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { BUNDLED_EMBEDDING_MODEL } from './model.js';
import type { EmbeddedSource, EmbeddingRuntime, IndexableSource } from './types.js';

/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion -- generic cast needed */

type PendingEntry = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};

function boundErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.length > 300 ? raw.slice(0, 300) : raw;
}

// Shared worker singleton to avoid double-loading the onnxruntime native addon
// in sequential tests within the same vitest fork (second Worker would fail with
// "Module did not self-register").
let sharedWorker: Worker | undefined;
let sharedIdleTimer: NodeJS.Timeout | undefined;
const sharedPending = new Map<string, PendingEntry & { owner: LocalEmbeddingRuntime }>();
let sharedNextId = 0;
const activeRuntimes = new Set<LocalEmbeddingRuntime>();
let sharedIdleTimeoutMs = 120_000;

function resetSharedIdleTimer(): void {
  if (sharedPending.size !== 0) return;
  if (!sharedWorker) return;
  if (sharedIdleTimer) {
    clearTimeout(sharedIdleTimer);
    sharedIdleTimer = undefined;
  }
  const timeout = sharedIdleTimeoutMs;
  const timer = setTimeout(() => {
    const w = sharedWorker;
    sharedWorker = undefined;
    sharedIdleTimer = undefined;
    if (w) {
      w.removeAllListeners();
      w.terminate().catch(() => {});
    }
  }, timeout);
  if (typeof (timer as NodeJS.Timeout & { unref?: () => void }).unref === 'function') {
    (timer as NodeJS.Timeout & { unref: () => void }).unref();
  }
  sharedIdleTimer = timer;
}

function clearSharedIdleTimer(): void {
  if (sharedIdleTimer) {
    clearTimeout(sharedIdleTimer);
    sharedIdleTimer = undefined;
  }
}

function handleSharedMessage(msg: unknown): void {
  if (!msg || typeof msg !== 'object') return;
  const m = msg as { id?: unknown; ok?: unknown; kind?: unknown; vector?: unknown; segments?: unknown; sourceHash?: unknown; error?: unknown };
  if (typeof m.id !== 'string') return;
  const entry = sharedPending.get(m.id);
  if (!entry) return;
  sharedPending.delete(m.id);
  (entry.owner as unknown as { pending: Map<string, PendingEntry> }).pending.delete(m.id);
  if (entry.signal && entry.onAbort) {
    entry.signal.removeEventListener('abort', entry.onAbort);
  }
  resetSharedIdleTimer();
  if (m.ok === true) {
    if (m.kind === 'query' && m.vector instanceof Float32Array) {
      entry.resolve(m.vector);
    } else if (m.kind === 'source' && typeof m.sourceHash === 'string' && Array.isArray(m.segments)) {
      const embedded: EmbeddedSource = {
        sourceHash: m.sourceHash,
        segments: (m.segments as Array<{
          sourceChunkIndex: number;
          segmentIndex: number;
          startOffset: number;
          endOffset: number;
          text: string;
          vector: Float32Array;
        }>).map((s) => ({
          sourceChunkIndex: s.sourceChunkIndex,
          segmentIndex: s.segmentIndex,
          startOffset: s.startOffset,
          endOffset: s.endOffset,
          text: s.text,
          vector: s.vector instanceof Float32Array ? s.vector : new Float32Array(s.vector as ArrayLike<number>),
        })),
      };
      entry.resolve(embedded);
    } else {
      entry.reject(new Error(boundErrorMessage('invalid worker response')));
    }
  } else {
    const errMsg = typeof m.error === 'string' ? m.error : boundErrorMessage(m.error);
    entry.reject(new Error(boundErrorMessage(errMsg)));
  }
}

function handleSharedWorkerError(err: unknown): void {
  const msg = boundErrorMessage(err);
  const pending = [...sharedPending.entries()];
  sharedPending.clear();
  for (const [id, entry] of pending) {
    (entry.owner as unknown as { pending: Map<string, PendingEntry> }).pending.delete(id);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
    entry.reject(new Error(msg));
  }
  if (sharedIdleTimer) {
    clearTimeout(sharedIdleTimer);
    sharedIdleTimer = undefined;
  }
  if (sharedWorker) {
    try {
      sharedWorker.removeAllListeners();
      void sharedWorker.terminate().catch(() => {});
    } catch (_e) {
      void _e;
    }
    sharedWorker = undefined;
  }
}

function handleSharedWorkerExit(code: number): void {
  if (code === 0) {
    if (sharedWorker) {
      sharedWorker = undefined;
    }
    return;
  }
  const pending = [...sharedPending.entries()];
  if (pending.length === 0) {
    sharedWorker = undefined;
    if (sharedIdleTimer) {
      clearTimeout(sharedIdleTimer);
      sharedIdleTimer = undefined;
    }
    return;
  }
  sharedPending.clear();
  for (const [id, entry] of pending) {
    (entry.owner as unknown as { pending: Map<string, PendingEntry> }).pending.delete(id);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
    entry.reject(new Error(boundErrorMessage(`worker exited with code ${code}`)));
  }
  sharedWorker = undefined;
  if (sharedIdleTimer) {
    clearTimeout(sharedIdleTimer);
    sharedIdleTimer = undefined;
  }
}

export class LocalEmbeddingRuntime implements EmbeddingRuntime {
  readonly model = BUNDLED_EMBEDDING_MODEL;
  private worker: Worker | undefined;
  private readonly pending = new Map<string, PendingEntry>();
  private idleTimer: NodeJS.Timeout | undefined;
  private nextId = 0;
  private readonly idleTimeoutMs: number;

  constructor(options: { idleTimeoutMs?: number } = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
    sharedIdleTimeoutMs = this.idleTimeoutMs;
    activeRuntimes.add(this);
  }

  embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array> {
    return this.enqueue<Float32Array>({ kind: 'embed_query', text }, signal);
  }

  embedSource(source: IndexableSource, signal?: AbortSignal): Promise<EmbeddedSource> {
    return this.enqueue<EmbeddedSource>({ kind: 'embed_source', source }, signal);
  }

  async close(): Promise<void> {
    activeRuntimes.delete(this);
    for (const [id, entry] of [...sharedPending.entries()]) {
      if (entry.owner === this) {
        sharedPending.delete(id);
        this.pending.delete(id);
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener('abort', entry.onAbort);
        }
        entry.reject(new Error('runtime closed'));
      }
    }
    this.pending.clear();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (activeRuntimes.size === 0 && sharedPending.size === 0) {
      resetSharedIdleTimer();
      this.worker = undefined;
    } else {
      this.worker = undefined;
    }
  }

  private ensureWorker(): Worker {
    if (sharedWorker) {
      clearSharedIdleTimer();
      this.worker = sharedWorker;
      return sharedWorker;
    }
    if (this.worker) return this.worker;
    const modelsRoot = fileURLToPath(new URL('../../../../assets/embedding-models/', import.meta.url));
    const worker = new Worker(new URL('./local-embedding-worker.mjs', import.meta.url), {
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
    worker.on('message', handleSharedMessage);
    worker.on('error', handleSharedWorkerError);
    worker.on('exit', handleSharedWorkerExit);
    sharedWorker = worker;
    this.worker = worker;
    sharedIdleTimeoutMs = this.idleTimeoutMs;
    return worker;
  }

  private handleMessage(_msg: unknown): void {}

  private handleWorkerError(_err: unknown): void {}

  private handleWorkerExit(_code: number): void {}

  private resetIdleTimer(): void {
    resetSharedIdleTimer();
  }

  private resetIdleTimerIfIdle(): void {
    resetSharedIdleTimer();
  }

  private enqueue<T>(payload: { kind: string; text?: string; source?: IndexableSource }, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error(signal.reason ? String(signal.reason) : 'aborted'));
    }
    const id = String(++sharedNextId);
    this.nextId = sharedNextId;
    const worker = this.ensureWorker();
    clearSharedIdleTimer();
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    return new Promise<T>((resolve, reject) => {
      const entry: PendingEntry & { owner: LocalEmbeddingRuntime } = {
        resolve: (v: unknown) => resolve(v as T),
        reject,
        owner: this,
        ...(signal ? { signal } : {}),
      };
      sharedPending.set(id, entry);
      this.pending.set(id, entry);
      if (signal) {
        const onAbort = () => {
          const pending = sharedPending.get(id);
          if (!pending) return;
          sharedPending.delete(id);
          this.pending.delete(id);
          signal.removeEventListener('abort', onAbort);
          try {
            worker.postMessage({ id, kind: 'cancel' });
          } catch (_e) {
            void _e;
          }
          resetSharedIdleTimer();
          reject(signal.reason instanceof Error ? signal.reason : new Error(signal.reason ? String(signal.reason) : 'aborted'));
        };
        entry.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        if (payload.kind === 'embed_query') {
          worker.postMessage({ id, kind: 'embed_query', text: payload.text ?? '' });
        } else if (payload.kind === 'embed_source') {
          worker.postMessage({ id, kind: 'embed_source', source: payload.source });
        }
      } catch (err) {
        const pending = sharedPending.get(id);
        if (pending) {
          sharedPending.delete(id);
          this.pending.delete(id);
          if (pending.signal && pending.onAbort) {
            pending.signal.removeEventListener('abort', pending.onAbort);
          }
        }
        resetSharedIdleTimer();
        reject(new Error(boundErrorMessage(err)));
      }
    }) as Promise<T>;
  }
}
