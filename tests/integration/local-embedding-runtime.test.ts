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
