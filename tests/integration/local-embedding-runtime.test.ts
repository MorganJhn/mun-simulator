import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalEmbeddingRuntime } from '../../packages/application/src/source-search/local-embedding-runtime.js';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import * as childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { once } from 'node:events';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, fork: vi.fn(actual.fork) };
});

describe('LocalEmbeddingRuntime', () => {
  const runtimes: LocalEmbeddingRuntime[] = [];
  afterEach(async () => Promise.all(runtimes.splice(0).map((runtime) => runtime.close())));
  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

  it('does not start a child for unused or already-cancelled runtimes', async () => {
    const fork = vi.spyOn(childProcess, 'fork');
    const runtime = new LocalEmbeddingRuntime();
    runtimes.push(runtime);
    await expect(runtime.embedQuery('cancelled', AbortSignal.abort(new Error('cancelled')))).rejects.toThrow('cancelled');
    await runtime.close();
    expect(fork).not.toHaveBeenCalled();
  });

  it.each(['startup', 'loaded'] as const)('exits on parent IPC disconnect during %s', async (stage) => {
    const fork = vi.spyOn(childProcess, 'fork');
    const runtime = new LocalEmbeddingRuntime();
    runtimes.push(runtime);
    const result = runtime.embedQuery('disconnect test').then(() => 'completed', () => 'disconnected');
    if (stage === 'loaded') await result;
    const child = fork.mock.results[0]!.value as childProcess.ChildProcess;
    const exited = once(child, 'exit');
    child.disconnect();
    await exited;
    expect(child.exitCode).toBe(0);
    expect(await result).toBe(stage === 'startup' ? 'disconnected' : 'completed');
  });

  it('waits for the old process to exit before starting a replacement', async () => {
    const fork = vi.spyOn(childProcess, 'fork');
    const runtime = new LocalEmbeddingRuntime({ idleTimeoutMs: 50 });
    runtimes.push(runtime);
    await runtime.embedQuery('warm up');
    const child = fork.mock.results[0]!.value as childProcess.ChildProcess;
    const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
    let result: Promise<Float32Array> | undefined;
    try {
      await vi.waitFor(() => expect(kill).toHaveBeenCalledWith('SIGTERM'));
      result = runtime.embedQuery('wait for replacement');
      await delay(50);
      expect(fork).toHaveBeenCalledTimes(1);
    } finally {
      kill.mockRestore();
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    await expect(result).resolves.toHaveLength(384);
    expect(fork).toHaveBeenCalledTimes(2);
  });

  it.each(['abort', 'close'] as const)('settles %s during retirement without spawning a replacement', async (action) => {
    const fork = vi.spyOn(childProcess, 'fork');
    const runtime = new LocalEmbeddingRuntime({ idleTimeoutMs: 50 });
    runtimes.push(runtime);
    await runtime.embedQuery('warm up');
    const child = fork.mock.results[0]!.value as childProcess.ChildProcess;
    // Hold OS termination to reproduce the race deterministically, without
    // replacing the model or runtime. Always release the real child in finally.
    const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
    let closing: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(kill).toHaveBeenCalledWith('SIGTERM'));
      const controller = new AbortController();
      const result = runtime.embedQuery('cancel while retiring', controller.signal)
        .then(() => 'unexpected success', (error: Error) => error.message);
      if (action === 'abort') controller.abort(new Error('cancelled'));
      else closing = runtime.close();
      expect(await Promise.race([result, delay(150).then(() => 'still pending')]))
        .toBe(action === 'abort' ? 'cancelled' : 'runtime closed');
      expect(fork).toHaveBeenCalledTimes(1);
    } finally {
      kill.mockRestore();
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
      await closing;
    }
    await delay(20);
    expect(fork).toHaveBeenCalledTimes(1);
  });

  it('rejects requests on child crash and recovers on the next request', async () => {
    const fork = vi.spyOn(childProcess, 'fork');
    const runtime = new LocalEmbeddingRuntime();
    runtimes.push(runtime);
    const requests = Array.from({ length: 3 }, () => runtime.embedQuery('crash during startup'));
    const results = Promise.allSettled(requests);
    const child = fork.mock.results[0]!.value as childProcess.ChildProcess;
    child.kill('SIGKILL');
    expect((await results).every((result) => result.status === 'rejected')).toBe(true);
    await expect(runtime.embedQuery('recovered')).resolves.toHaveLength(384);
    expect(fork).toHaveBeenCalledTimes(2);
  });

  it('force-terminates a child that does not exit on SIGTERM', async () => {
    const fork = vi.spyOn(childProcess, 'fork');
    const runtime = new LocalEmbeddingRuntime();
    runtimes.push(runtime);
    await runtime.embedQuery('warm up');
    const child = fork.mock.results[0]!.value as childProcess.ChildProcess;
    const realKill = child.kill.bind(child);
    const kill = vi.spyOn(child, 'kill').mockImplementation((signal) => signal === 'SIGTERM' ? true : realKill(signal));
    try {
      await runtime.close();
      expect(kill).toHaveBeenCalledWith('SIGKILL');
      expect(child.signalCode).toBe('SIGKILL');
    } finally {
      kill.mockRestore();
      if (child.exitCode === null && child.signalCode === null) realKill('SIGKILL');
    }
  }, 8_000);

  it('reuses cached segments before inference and embeds only unique missing inputs', async () => {
    const fork = vi.spyOn(childProcess, 'fork');
    const runtime = new LocalEmbeddingRuntime();
    runtimes.push(runtime);
    const text = Array.from({ length: 100 }, (_, i) => `Policy ${i} covers international waste.`).join(' ');
    const source = { id: 'source', hash: 'v1', text, chunks: [{ index: 0, startOffset: 0, endOffset: text.length }] };
    const original = await runtime.embedSource(source);
    const hash = (value: string) => createHash('sha256').update(value.normalize('NFC')).digest('hex');
    const cached = new Map(original.segments.map((segment) => [hash(segment.text), segment.vector]));
    const lookup = vi.fn((hashes: string[]) => new Map(hashes.filter((key) => cached.has(key)).map((key) => [key, cached.get(key)!])));
    const post = vi.spyOn(fork.mock.results[0]!.value as childProcess.ChildProcess, 'send');
    const changed = { ...source, hash: 'v2', text: text.replace('Policy 99', 'Treaty 99') };
    const result = await runtime.embedSource(changed, undefined, lookup);
    expect(lookup).toHaveBeenCalledOnce();
    const missing = new Set(result.segments.map((segment) => hash(segment.text)).filter((key) => !cached.has(key)));
    expect(missing.size).toBeGreaterThan(0);
    expect(missing.size).toBeLessThan(result.segments.length);
    const inferred = post.mock.calls.flatMap(([message]) => {
      const request = message as { kind: string; segments: Array<{ text: string }> };
      return request.kind === 'embed_segments' ? request.segments.map((segment) => hash(segment.text)) : [];
    });
    expect(inferred).toHaveLength(missing.size);
    expect(new Set(inferred)).toEqual(missing);
    for (const segment of result.segments) {
      const reused = cached.get(hash(segment.text));
      if (reused) expect(segment.vector).toEqual(reused);
    }

    post.mockClear();
    await runtime.embedSource(source, undefined, lookup);
    expect(post.mock.calls.some(([message]) => (message as { kind: string }).kind === 'embed_segments')).toBe(false);
  }, 30_000);

  it('releases its final child so the parent exits after close', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--import', 'tsx', '-e',
      `import('./packages/application/src/source-search/local-embedding-runtime.ts').then(async ({ LocalEmbeddingRuntime }) => {
       const runtime = new LocalEmbeddingRuntime();
       await runtime.embedQuery('shutdown test');
       await runtime.close();
       console.log('closed'); });`,
    ], { cwd: process.cwd(), timeout: 8_000 });
    expect(stdout.trim()).toBe('closed');
  }, 10_000);

  it('does not close another owner and rejects work after close', async () => {
    const first = new LocalEmbeddingRuntime();
    const second = new LocalEmbeddingRuntime();
    runtimes.push(first, second);
    await first.embedQuery('first owner');
    const result = second.embedQuery('second owner');
    await first.close();
    await expect(result).resolves.toHaveLength(384);
    await expect(first.embedQuery('closed owner')).rejects.toThrow('runtime closed');
    await first.close();
    await expect(second.embedQuery('still available')).resolves.toHaveLength(384);
  });

  it('embeds again after its idle child has terminated', async () => {
    const runtime = new LocalEmbeddingRuntime({ idleTimeoutMs: 100 });
    runtimes.push(runtime);
    expect(await runtime.embedQuery('plastic waste crosses national borders')).toHaveLength(384);
    await delay(300);
    await expect(runtime.embedQuery('international waste policies', AbortSignal.timeout(5_000))).resolves.toHaveLength(384);
  }, 15_000);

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

  it('services incoming queries between background document batches', async () => {
    const fork = vi.spyOn(childProcess, 'fork');
    const runtime = new LocalEmbeddingRuntime();
    runtimes.push(runtime);
    await runtime.embedQuery('warm model');
    const child = fork.mock.results[0]!.value as childProcess.ChildProcess;
    const sent = vi.spyOn(child, 'send');
    const text = Array.from({ length: 900 }, (_, i) => `Policy ${i} covers international waste agreements.`).join(' ');
    const finished: string[] = [];
    const source = runtime.embedSource({ id: 'long', hash: 'long', text, chunks: [{ index: 0, startOffset: 0, endOffset: text.length }] })
      .then(() => { finished.push('source'); });
    await vi.waitFor(() => expect(sent.mock.calls.some(([msg]) => (msg as { kind: string }).kind === 'embed_segments')).toBe(true), { timeout: 5_000 });
    const query = runtime.embedQuery('urgent query').then(() => { finished.push('query'); });
    await Promise.all([source, query]);
    expect(finished).toEqual(['query', 'source']);
  });

  it('services incoming queries before a large source finishes segmentation', async () => {
    const fork = vi.spyOn(childProcess, 'fork');
    const runtime = new LocalEmbeddingRuntime();
    runtimes.push(runtime);
    await runtime.embedSource({ id: 'warm', hash: 'warm', text: 'warm tokenizer', chunks: [{ index: 0, startOffset: 0, endOffset: 14 }] });
    const child = fork.mock.results[0]!.value as childProcess.ChildProcess;
    const order: string[] = [];
    child.on('message', (msg: { kind?: string }) => { if (msg.kind === 'segments') order.push('segmented'); });
    const text = Array.from({ length: 1_500 }, (_, i) => `Policy ${i} covers international waste agreements.`).join(' ');
    const source = runtime.embedSource({ id: 'large', hash: 'large', text, chunks: [{ index: 0, startOffset: 0, endOffset: text.length }] });
    await delay(20);
    const query = runtime.embedQuery('urgent query').then(() => { order.push('query'); });
    await Promise.all([source, query]);
    expect(order).toEqual(['query', 'segmented']);
  });
});
