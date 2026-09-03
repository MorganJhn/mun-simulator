import { fork, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { BUNDLED_EMBEDDING_MODEL } from './model.js';
import type { EmbeddedSource, EmbeddingRuntime, EmbeddingVectorLookup, IndexableSource, SourceSegment } from './types.js';

type EmbeddingProcess = { child: ChildProcess; exited: Promise<void> };
type PendingEntry = {
  owner: LocalEmbeddingRuntime;
  process?: EmbeddingProcess;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};
type RequestPayload = { kind: string; text?: string; source?: IndexableSource; sourceHash?: string; segments?: SourceSegment[] };

// One model and one queue per API process, shared by runtime owners. ONNX 1.21
// has process-wide native JS references, so worker-thread restarts are unsafe.
let sharedProcess: EmbeddingProcess | undefined;
let stopping: Promise<void> | undefined;
let idleTimer: NodeJS.Timeout | undefined;
let idleTimeoutMs = 120_000;
let nextId = 0;
const pending = new Map<string, PendingEntry>();
const owners = new Set<LocalEmbeddingRuntime>();

function boundError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(message.slice(0, 300));
}

function clearIdleTimer(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = undefined;
}

function stopProcess(): Promise<void> {
  clearIdleTimer();
  const process = sharedProcess;
  if (!process) return stopping ?? Promise.resolve();
  sharedProcess = undefined;
  stopping = process.exited;
  // Native inference must not hold API shutdown or its replacement indefinitely.
  const forceKill = setTimeout(() => { process.child.kill('SIGKILL'); }, 2_000);
  forceKill.unref();
  void process.exited.then(() => {
    clearTimeout(forceKill);
    if (stopping === process.exited) stopping = undefined;
  });
  process.child.kill('SIGTERM');
  return process.exited;
}

function resetIdleTimer(): void {
  clearIdleTimer();
  if (pending.size || !sharedProcess) return;
  idleTimer = setTimeout(() => { void stopProcess(); }, idleTimeoutMs);
  idleTimer.unref();
}

function takePending(id: string): PendingEntry | undefined {
  const entry = pending.get(id);
  if (entry) {
    pending.delete(id);
    entry.cleanup();
    resetIdleTimer();
  }
  return entry;
}

function rejectProcessRequests(process: EmbeddingProcess, error: unknown): void {
  for (const [id, entry] of pending) {
    if (entry.process === process) takePending(id)?.reject(boundError(error));
  }
}

function handleMessage(process: EmbeddingProcess, message: unknown): void {
  if (!message || typeof message !== 'object') return;
  const msg = message as { id?: unknown; ok?: unknown; kind?: unknown; vector?: unknown; segments?: unknown; sourceHash?: unknown; error?: unknown };
  if (typeof msg.id !== 'string' || pending.get(msg.id)?.process !== process) return;
  const entry = takePending(msg.id)!;
  if (msg.ok !== true) entry.reject(boundError(msg.error));
  else if (msg.kind === 'query' && msg.vector instanceof Float32Array) entry.resolve(msg.vector);
  else if (msg.kind === 'segments' && Array.isArray(msg.segments)) entry.resolve(msg.segments);
  else if (msg.kind === 'source' && typeof msg.sourceHash === 'string' && Array.isArray(msg.segments)) {
    entry.resolve({ sourceHash: msg.sourceHash, segments: msg.segments });
  } else entry.reject(new Error('invalid embedding process response'));
}

function ensureProcess(): EmbeddingProcess {
  if (sharedProcess) return sharedProcess;
  const child = fork(new URL('./local-embedding-process.mjs', import.meta.url), [JSON.stringify({
    ...BUNDLED_EMBEDDING_MODEL,
    modelsRoot: fileURLToPath(new URL('../../../../assets/embedding-models/', import.meta.url)),
  })], {
    serialization: 'advanced',
    execArgv: ['--max-old-space-size=256'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  let resolveExit!: () => void;
  const process: EmbeddingProcess = { child, exited: new Promise<void>((resolve) => { resolveExit = resolve; }) };
  sharedProcess = process;
  child.on('message', (message: unknown) => handleMessage(process, message));
  child.on('error', (error) => {
    rejectProcessRequests(process, error);
    if (sharedProcess === process) void stopProcess();
  });
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (sharedProcess === process) {
      sharedProcess = undefined;
      clearIdleTimer();
    }
    rejectProcessRequests(process, new Error(`embedding process exited (${signal ?? code})`));
    resolveExit();
  };
  // The OS process is gone at exit. On Node 22, an early IPC disconnect can
  // leave close undelivered; close is still needed for failed spawns (no exit).
  child.once('exit', onExit);
  child.once('close', onExit);
  return process;
}

function cancelRequest(id: string, error: Error): void {
  const entry = takePending(id);
  if (!entry) return;
  if (entry.process?.child.connected) {
    // A send callback consumes disconnect races; the cancelled caller is settled.
    entry.process.child.send({ id, kind: 'cancel' }, () => {});
  }
  entry.reject(error);
}

export class LocalEmbeddingRuntime implements EmbeddingRuntime {
  readonly model = BUNDLED_EMBEDDING_MODEL;
  private closed = false;
  private readonly idleTimeoutMs: number;

  constructor(options: { idleTimeoutMs?: number } = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
    owners.add(this);
  }

  embedQuery(text: string, signal?: AbortSignal): Promise<Float32Array> {
    return this.enqueue<Float32Array>({ kind: 'embed_query', text }, signal);
  }

  async embedSource(source: IndexableSource, signal?: AbortSignal, lookupVectors?: EmbeddingVectorLookup): Promise<EmbeddedSource> {
    const segments = await this.enqueue<SourceSegment[]>({ kind: 'segment_source', source }, signal);
    this.assertOpen(signal);
    const hashes = segments.map((segment) => createHash('sha256').update(segment.text.normalize('NFC')).digest('hex'));
    const unique = new Map(hashes.map((hash, index) => [hash, segments[index]!]));
    const vectors = lookupVectors?.([...unique.keys()]) ?? new Map<string, Float32Array>();
    const missing = [...unique].filter(([hash]) => !vectors.has(hash));
    if (missing.length > 0) {
      const embedded = await this.enqueue<EmbeddedSource>({
        kind: 'embed_segments',
        sourceHash: source.hash,
        segments: missing.map(([, segment]) => ({ ...segment, text: segment.text.normalize('NFC') })),
      }, signal);
      missing.forEach(([hash], index) => vectors.set(hash, embedded.segments[index]!.vector));
    }
    this.assertOpen(signal);
    return { sourceHash: source.hash, segments: segments.map((segment, index) => ({ ...segment, vector: vectors.get(hashes[index]!)! })) };
  }

  async close(): Promise<void> {
    this.closed = true;
    owners.delete(this);
    for (const [id, entry] of pending) {
      if (entry.owner === this) cancelRequest(id, new Error('runtime closed'));
    }
    if (owners.size === 0) await stopProcess();
  }

  private assertOpen(signal?: AbortSignal): void {
    if (this.closed) throw new Error('runtime closed');
    signal?.throwIfAborted();
  }

  private async enqueue<T>(payload: RequestPayload, signal?: AbortSignal): Promise<T> {
    this.assertOpen(signal);
    const id = String(++nextId);
    clearIdleTimer();
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => cancelRequest(id, signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason ?? 'aborted')));
      pending.set(id, {
        owner: this,
        resolve: (value) => resolve(value as T),
        reject,
        cleanup: () => signal?.removeEventListener('abort', onAbort),
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      // Register cancellation before waiting for teardown. Cancelled/closed
      // callers settle immediately and cannot start a replacement process.
      void this.sendRequest(id, payload).catch((error: unknown) => takePending(id)?.reject(boundError(error)));
    });
  }

  private async sendRequest(id: string, payload: RequestPayload): Promise<void> {
    while (stopping) await stopping;
    const entry = pending.get(id);
    if (!entry) return;
    const process = ensureProcess();
    entry.process = process;
    idleTimeoutMs = this.idleTimeoutMs;
    process.child.send({ id, ...payload }, (error) => {
      if (error) {
        rejectProcessRequests(process, error);
        if (sharedProcess === process) void stopProcess();
      }
    });
  }
}
