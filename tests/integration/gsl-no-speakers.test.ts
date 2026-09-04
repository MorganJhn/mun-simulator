import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/deterministic-mock.js';
import type { ProviderAdapter, ProviderCallInput, ProviderCallResult } from '../../packages/providers/src/index.js';

/** Passes every gsl_request via end_turn; delegates to the mock otherwise. */
class AlwaysPassProvider implements ProviderAdapter {
  private readonly inner = new DeterministicMockAdapter('happy_path');
  readonly id = 'always-pass';
  probe(input?: { reasoningEffort?: string }) { return this.inner.probe(input); }
  countTokens(input: { text: string }) { return this.inner.countTokens(input); }
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    if (input.reason === 'gsl_request') {
      return {
        content: '', toolCalls: [{ id: `pass_${input.delegateId}_${input.continuation}`, name: 'end_turn', arguments: { opportunity_id: input.opportunityId, outcome: 'no_action' } }],
        rawRequest: { adapter: 'always-pass' }, rawResponse: {}, usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 },
        finishReason: 'tool_calls', providerRequestId: `pass_${input.delegateId}_${input.continuation}`,
      };
    }
    return this.inner.complete(input);
  }
}

function ensureScheduledSession(db: HarnessDatabase, runId: string) {
  const branch = db.timelines.activeBranch(runId);
  if (!branch) throw new Error('no active branch');
  const existing = db.timelines.activeScheduledSession(runId, branch.id);
  if (existing) return existing;
  return db.timelines.openScheduledSession({ runId, branchId: branch.id, definitionId: 'def_notice', ordinal: 1, title: 'Notice', blockLimit: 12 });
}

describe('gsl no-speakers escape', () => {
  it('opens the floor after two consecutive empty sign-up rounds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsl-empty-'));
    const db = new HarnessDatabase(join(dir, 'db.sqlite'));
    const app = new HarnessApplication(db, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(dir, 'exports'), undefined, { engineFactory: () => new SimulationEngine(db, new AlwaysPassProvider()) });

    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path' });
    db.db.prepare("UPDATE runs SET phase='conference_reset', status='paused' WHERE id=?").run(run.id);
    ensureScheduledSession(db, run.id);
    await app.advanceOneStep(run.id);
    expect(db.getRun(run.id)!.phase).toBe('roll_call');
    for (const d of db.delegates(run.id)) app.rollCall.submit(run.id, d.id, 'present');
    await app.advanceOneStep(run.id);
    expect(db.getRun(run.id)!.phase).toBe('gsl');

    const hasNoSpeakers = () => (db.db.prepare("SELECT COUNT(*) AS n FROM trace_events WHERE run_id=? AND type='gsl.no_speakers'").get(run.id) as { n: number }).n > 0;
    // Play through any hijacked intervals (note_passing returns to gsl);
    // the escape fires on the second consecutive empty sign-up round.
    for (let i = 0; i < 14 && !hasNoSpeakers() && db.getRun(run.id)!.phase !== 'motion_window'; i += 1) await app.advanceOneStep(run.id);
    expect(hasNoSpeakers()).toBe(true);

    db.close();
    await app.close();
  });
});
