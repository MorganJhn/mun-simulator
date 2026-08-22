import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';
import { LlmMonitorProvider } from '../fixtures/llm-monitor-provider.js';

describe('LLM defaults fallback without explicit triggers', () => {
  it('llm mode with unset triggers fires every 25% (fallback), deterministic with unset stays off', async () => {
    const provider = new LlmMonitorProvider([[{ name: 'write_research_bank', arguments: { content: 'x'.repeat(100), expected_revision: 0 } }]], 3000, 'nudge');
    const root = mkdtempSync(join(tmpdir(), 'mun-llm-default-fallback-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'fallback-seed', limits: { preparationGeneratedTokens: 12000 } });
    // only mode llm, no trigger keys → fallback should make it fire at 25% (3000 tokens)
    store.setSetting('monitor.mode', 'llm', new Date().toISOString());
    // ensure triggers are cleared (not set)
    store.clearSetting('monitor.trigger.every-tokens');
    store.clearSetting('monitor.trigger.every-percent');
    const engine = new SimulationEngine(store, provider);
    let guard = 0;
    for (;;) {
      const r = store.getRun(run.id);
      if (!r || r.status === 'completed' || r.status === 'failed' || (r.phase === 'preparation_review' && r.status === 'paused')) break;
      await leasedAdvance(store, engine, run.id);
      guard += 1;
      if (guard > 20) throw new Error('did not settle');
    }
    const delegateId = store.delegates(run.id)[0]!.id;
    const reads = store.db.prepare('SELECT content FROM preparation_stream_segments WHERE run_id=? AND delegate_id=? AND channel=?').all(run.id, delegateId, 'lifecycle') as Array<{ content: string }>;
    const tokenReads = reads.filter((r) => r.content.startsWith('mm.read.tokens='));
    // with 12000 budget, 25% = 3000 tokens, so at least one judge read should have occurred (fallback)
    expect(tokenReads.length).toBeGreaterThanOrEqual(1);
    // deterministic fallback: same DB but mode deterministic and no triggers → no reads
    const root2 = mkdtempSync(join(tmpdir(), 'mun-llm-default-fallback2-'));
    const store2 = new HarnessDatabase(join(root2, 'db.sqlite'));
    const app2 = new HarnessApplication(store2, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root2, 'exports'));
    const run2 = await app2.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'fallback-seed2', limits: { preparationGeneratedTokens: 12000 } });
    store2.setSetting('monitor.mode', 'deterministic', new Date().toISOString());
    store2.clearSetting('monitor.trigger.every-tokens');
    store2.clearSetting('monitor.trigger.every-percent');
    const provider2 = new LlmMonitorProvider([[{ name: 'write_research_bank', arguments: { content: 'x'.repeat(100), expected_revision: 0 } }]], 3000, 'nudge');
    const engine2 = new SimulationEngine(store2, provider2);
    guard = 0;
    for (;;) {
      const r = store2.getRun(run2.id);
      if (!r || r.status === 'completed' || r.status === 'failed' || (r.phase === 'preparation_review' && r.status === 'paused')) break;
      await leasedAdvance(store2, engine2, run2.id);
      guard += 1;
      if (guard > 20) throw new Error('did not settle2');
    }
    const delegateId2 = store2.delegates(run2.id)[0]!.id;
    const reads2 = store2.db.prepare('SELECT content FROM preparation_stream_segments WHERE run_id=? AND delegate_id=? AND channel=?').all(run2.id, delegateId2, 'lifecycle') as Array<{ content: string }>;
    const tokenReads2 = reads2.filter((r) => r.content.startsWith('mm.read.tokens='));
    expect(tokenReads2.length).toBe(0);
    store.close(); store2.close();
  });
});
