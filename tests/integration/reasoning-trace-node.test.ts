import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import type { ProviderAdapter, ProviderCallInput, ProviderCallResult } from '../../packages/providers/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';

/** §39 reasoning stream block: the adapter's streamed reasoning is persisted
 * as a per-invocation trace node under provider_invocation, chunked into
 * segments during the call (preparation_stream_segments), and hydrates the
 * committee stream's collapsed reasoning card. */

function reasoningProvider(): ProviderAdapter {
  return {
    id: 'trace-reason-stream',
    async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
    async probe() { return {}; },
    async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
      input.onEvent?.({ channel: 'reasoning', content: 'Thinks about the committee. ' });
      input.onEvent?.({ channel: 'reasoning', content: 'Weighs the options.' });
      if (input.continuation === 0) return { content: '', toolCalls: [{ id: 'read-1', name: 'read_research_bank', arguments: { revision: 'latest' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      return { content: '', toolCalls: [{ id: 'finish', name: 'end_preparation', arguments: { outcome: 'complete' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
}

describe('persisted reasoning trace node (§39 stream block)', () => {
  it('a completed invocation carries its streamed reasoning as a reasoning trace node', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-reason-node-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'reason-node' });
    await leasedAdvance(store, new SimulationEngine(store, reasoningProvider()), run.id);
    const invocations = store.db.prepare('SELECT id FROM invocations WHERE run_id=?').all(run.id) as Array<{ id: string }>;
    expect(invocations.length).toBeGreaterThan(0);
    for (const invocation of invocations) {
      const reasoning = store.db.prepare(
        "SELECT n.* FROM activity_trace_nodes n WHERE n.run_id=? AND n.node_type='reasoning' AND n.metadata_json LIKE '%'||char(34)||'invocationId'||char(34)||':%'||char(34)||?||char(34)||'%'",
      ).all(run.id, invocation.id) as Array<Record<string, unknown>>;
      expect(reasoning.length).toBe(1);
      expect(reasoning[0]!.status).toBe('completed');
      // Chunked content is reassembled in the node output ref (chunk ordinals kept).
      const output = JSON.parse(reasoning[0]!.output_ref_json as string) as { reasoning: string; chunks: Array<{ ordinal: number; content: string }> };
      expect(output.chunks.length).toBeGreaterThanOrEqual(1);
      expect(output.reasoning).toContain('Thinks about the committee. Weighs the options.');
    }
    // Segments are chunked (>= 1 per invocation) and are the node's source.
    const segments = store.db.prepare(
      "SELECT COUNT(*) AS n FROM preparation_stream_segments s JOIN invocations i ON i.id=s.invocation_id WHERE s.run_id=? AND s.channel='reasoning'",
    ).get(run.id) as { n: number };
    expect(segments.n).toBeGreaterThanOrEqual(invocations.length);
    store.close();
  });

  it('an invocation with no reasoning records no reasoning node', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-reason-absent-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'reason-absent' });
    await leasedAdvance(store, new SimulationEngine(store, scriptedProvider()), run.id);
    const reasoning = store.db.prepare("SELECT COUNT(*) AS n FROM activity_trace_nodes WHERE run_id=? AND node_type='reasoning'").get(run.id) as { n: number };
    expect(reasoning.n).toBe(0);
    store.close();
  });
});

function scriptedProvider(): ProviderAdapter {
  let calls = 0;
  return {
    id: 'trace-script-plain',
    async countTokens() { return { tokens: 1, method: 'byte_estimated' }; },
    async probe() { return {}; },
    async complete(_input: ProviderCallInput): Promise<ProviderCallResult> {
      calls += 1;
      if (calls === 1) return { content: '', toolCalls: [{ id: 'read-1', name: 'read_research_bank', arguments: { revision: 'latest' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
      return { content: '', toolCalls: [{ id: 'finish', name: 'end_preparation', arguments: { outcome: 'complete' } }], rawRequest: {}, rawResponse: {}, usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
}
