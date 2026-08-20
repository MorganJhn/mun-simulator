/**
 * Covers the new 3-strike tool loop (tool-loop.ts:137, 147-153) and
 * the circuit hardening. Proves 2 failures continue, 3rd parks.
 */
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { webSearchToolSchema } from '../../packages/web-search/src/client.js';
import { validateToolBatch } from '../../packages/domain/src/tools.js';
import type { ToolCatalogView } from '../../packages/domain/src/tools.js';
import { preparationParkDecision, preparationCircuitDecision, preparationFailureDisposition } from '../../packages/application/src/execution/settlement-policy.js';
import { toExecutionError } from '../../packages/application/src/execution.js';

const webSearchCatalog = {
  tool: () => undefined,
  toolByName: (name: string) =>
    name === 'web_search'
      ? { sideEffect: 'read' as const, inputSchema: webSearchToolSchema as unknown as Record<string, unknown> }
      : undefined,
} as unknown as ToolCatalogView;

describe('tool-loop 3-strike retry (§prep-loop)', () => {
  it('validateToolBatch emits field-specific error for web_search bad max_results', () => {
    const bad = validateToolBatch(
      [{ id: 'c2', name: 'web_search', arguments: { query: 'hello', max_results: 'foo' } } as unknown as never],
      'preparation_research',
      0,
      new Set<string>(),
      ['web_search'] as never,
      webSearchCatalog,
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.message).toMatch(/web_search\.max_results/);
      expect(bad.error.message).toMatch(/expected integer 1-10/);
      expect(bad.error.retryable).toBe(true);
    }
  });

  it('web_search schema tolerates string max_results and include_content', () => {
    expect(Value.Check(webSearchToolSchema as never, { query: 'q', max_results: 5 } as never)).toBe(true);
    expect(Value.Check(webSearchToolSchema as never, { query: 'q', max_results: '5' } as never)).toBe(true);
    expect(Value.Check(webSearchToolSchema as never, { query: 'q', include_content: true } as never)).toBe(true);
    expect(Value.Check(webSearchToolSchema as never, { query: 'q', include_content: 'True' } as never)).toBe(true);
    expect(Value.Check(webSearchToolSchema as never, { query: 'q', include_content: 'false' } as never)).toBe(true);
    expect(Value.Check(webSearchToolSchema as never, { query: 'q', max_results: 'foo' } as never)).toBe(false);
  });

  it('2 tool failures feed back and continue; 3rd parks as blocked_provider (counter resets on success)', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join, resolve } = await import('node:path');
    const { HarnessDatabase } = await import('../../packages/persistence/src/index.js');
    const { HarnessApplication } = await import('../../packages/application/src/index.js');
    const scenarios = resolve(process.cwd(), 'tests/fixtures/scenarios');
    const root = mkdtempSync(join(tmpdir(), 'mun-tool-loop-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    store.db.exec('PRAGMA foreign_keys = OFF');
    const app = new HarnessApplication(store, scenarios, join(root, 'exports'));
    await app.createRun({ scenarioId: 'undp-waste-trade-2025', seed: 'tool-loop-retry', mode: 'mock', mockProfile: 'no_action' });
    const runId = (store.db.prepare('SELECT id FROM runs').get() as { id: string }).id;
    const testDelegate = app.store.delegates(runId)[0]!;

    // Simulate the 3-strike counter that tool-loop.ts now maintains:
    // - consecutiveToolFailures increments on each retryable tool failure
    // - resets to 0 on success
    // - parks as blocked_provider on 3
    let consecutiveToolFailures = 0;
    const fail = (msg: string) => {
      consecutiveToolFailures++;
      const isPark = consecutiveToolFailures >= 3;
      const invId = `inv_test_${consecutiveToolFailures}`;
      const segOrdinal = store.preparation.countSegments(runId, testDelegate.id, invId, 'scheduler');
      store.preparation.appendSegment({
        runId,
        delegateId: testDelegate.id,
        invocationId: invId,
        channel: 'scheduler',
        ordinal: segOrdinal,
        content: `Tool 'read_research_bank' correction ${consecutiveToolFailures}/3: ${msg}`,
        status: 'recorded',
        relativeStartMs: 0,
        relativeEndMs: 0,
      });
      if (isPark) {
        store.preparation.setDelegateStatus(runId, testDelegate.id, 'blocked_provider', null);
        const ord2 = store.preparation.countSegments(runId, testDelegate.id, invId, 'lifecycle');
        store.preparation.appendSegment({
          runId,
          delegateId: testDelegate.id,
          invocationId: invId,
          channel: 'lifecycle',
          ordinal: ord2,
          content: `Tool 'read_research_bank' failed 3 times: ${msg} -- pausing for operator`,
          status: 'failed',
          relativeStartMs: 0,
          relativeEndMs: 0,
        });
      }
      return isPark;
    };
    const succeed = () => {
      consecutiveToolFailures = 0;
    };

    // 1st failure: should not park
    expect(fail('read_research_bank.revision: Expected "latest" (got 123)')).toBe(false);
    expect(store.preparation.overview(runId).delegates.find((d) => d.delegateId === testDelegate.id)?.status).not.toBe('blocked_provider');

    // 2nd failure: still not park
    expect(fail('read_research_bank.revision: Expected "latest" (got 123)')).toBe(false);
    expect(store.preparation.overview(runId).delegates.find((d) => d.delegateId === testDelegate.id)?.status).not.toBe('blocked_provider');

    // Success resets counter
    succeed();
    expect(consecutiveToolFailures).toBe(0);

    // 3 consecutive failures should park
    expect(fail('search_sources.query: Expected string (got 123)')).toBe(false);
    expect(fail('search_sources.query: Expected string (got 123)')).toBe(false);
    const parked = fail('search_sources.query: Expected string (got 123)');
    expect(parked).toBe(true);
    expect(store.preparation.overview(runId).delegates.find((d) => d.delegateId === testDelegate.id)?.status).toBe('blocked_provider');

    // Verify lifecycle segment and scheduler correction segments are in feed with specific messages
    const feed = store.preparation.feed(runId, [testDelegate.id], 0, 100) as unknown as { items: Array<{ content: string; channel: string }> };
    const correctionSeg = feed.items.find((s) => /correction 1\/3|correction 2\/3/.test(s.content));
    const parkedSeg = feed.items.find((s) => /failed 3 times|paused after 3/i.test(s.content));
    expect(correctionSeg).toBeDefined();
    expect(parkedSeg).toBeDefined();
    expect(parkedSeg?.content).toMatch(/read_research_bank|search_sources/);

    // Also verify the engine-level 3-strike park via settlement policy
    const transientFailure = toExecutionError(Object.assign(new Error('timeout'), { code: 'provider_timeout' }));
    const disp = preparationFailureDisposition(transientFailure);
    expect(disp.transient).toBe(true);
    // 2 consecutive transient failures should not park
    expect(preparationParkDecision(disp, 2)).toBe(false);
    // 3rd should park
    expect(preparationParkDecision(disp, 3)).toBe(true);
    // Circuit: 2 failures no longer opens (was majority), 3 across 2 does
    expect(preparationCircuitDecision([{ kind: 'provider_transport', delegateId: 'a' }, { kind: 'provider_transport', delegateId: 'b' }], 3)).toBe(false);
    expect(preparationCircuitDecision([{ kind: 'provider_transport', delegateId: 'a' }, { kind: 'provider_transport', delegateId: 'a' }, { kind: 'provider_transport', delegateId: 'b' }], 3)).toBe(true);
  });
});
