/**
 * §motion-gate regression: the flattened provider schema (merged optional
 * variant fields) invites cross-variant extras — live providers add a
 * `purpose` field to a moderated-caucus raise_motion call. The engine format
 * gate MUST tolerate those extras (permissive union) so the call reaches the
 * semantic validator and the motion is submitted; before the fix every such
 * call died with "Please provide the requested action in the required form."
 * (observed live: run_a089ff1b…, six format_failure raise_motion calls in the
 * first motion window, then the fallback caucus).
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult, type TokenCountMethod } from '../../packages/providers/src/index.js';

/** Adds a cross-variant `purpose` field to every raise_motion call — exactly
 * what live models do with the flattened schema. */
class CrossVariantMotionProvider implements ProviderAdapter {
  readonly id = 'cross-variant-motion';
  constructor(private readonly inner: ProviderAdapter) {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    const result = await this.inner.complete(input);
    if (input.reason === 'motion_intent') {
      return {
        ...result,
        toolCalls: result.toolCalls.map((call) => call.name === 'raise_motion'
          ? { ...call, arguments: { ...call.arguments, purpose: 'Open the substantive debate on waste-trade enforcement and financing.' } }
          : call),
      };
    }
    return result;
  }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return this.inner.countTokens(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

describe('§motion-gate: cross-variant extras pass the format gate and the motion is submitted', () => {
  it('a moderated-caucus raise_motion carrying a purpose field is validated semantically and submitted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-motion-gate-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const provider = new CrossVariantMotionProvider(new DeterministicMockAdapter('happy_path'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'), undefined, {
      engineFactory: () => new SimulationEngine(store, provider),
    });
    const run = await app.createRun({ scenarioId: 'undp-waste-trade-2025', mode: 'mock', mockProfile: 'happy_path', seed: 'motion-gate-cross-variant' });

    let runv = app.getRun(run.id);
    let safety = 0;
    while (runv.phase !== 'motion_validation' && runv.status !== 'completed' && runv.status !== 'failed' && safety < 200) {
      await app.advanceOneStep(run.id);
      runv = app.getRun(run.id);
      safety += 1;
    }
    expect(runv.status).not.toBe('failed');

    // The motion was recorded as VALID (not format_failure) and no chair
    // fallback caucus opened.
    const motions = store.db.prepare('SELECT motion_type, validity, ruling_code FROM motions_v2 WHERE run_id=?').all(run.id) as Array<{ motion_type: string; validity: string; ruling_code: string | null }>;
    expect(motions.length).toBeGreaterThan(0);
    expect(motions[0]!.motion_type).toBe('moderated_caucus');
    expect(motions[0]!.validity).toBe('valid');
    expect(motions[0]!.ruling_code).toBeNull();
    const fallbacks = store.db.prepare("SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND type='chair.fallback_caucus'").get(run.id) as { n: number };
    expect(fallbacks.n).toBe(0);
    const rejected = store.db.prepare("SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND type='chair.motion_rejected'").get(run.id) as { n: number };
    expect(rejected.n).toBe(0);
    // The raise_motion call itself completed (no format_failure).
    const call = store.db.prepare("SELECT status FROM tool_calls WHERE run_id=? AND name='raise_motion' ORDER BY id LIMIT 1").get(run.id) as { status: string } | undefined;
    expect(call).toBeDefined();
    expect(call!.status).not.toBe('format_failure');

    store.close();
  });
});
