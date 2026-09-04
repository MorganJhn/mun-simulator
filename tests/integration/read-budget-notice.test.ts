import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/deterministic-mock.js';
import type { ProviderAdapter, ProviderCallInput, ProviderCallResult } from '../../packages/providers/src/index.js';

/** Records every provider input; burns 2 reads on gsl_request then ends the turn. */
class ReadBurningProvider implements ProviderAdapter {
  readonly seen: Array<{ reason: string; continuation: number; messages: unknown }> = [];
  private readonly inner = new DeterministicMockAdapter('happy_path');
  readonly id = 'read-burning-recorder';
  probe(input?: { reasoningEffort?: string }) { return this.inner.probe(input); }
  countTokens(input: { text: string }) { return this.inner.countTokens(input); }
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    this.seen.push({ reason: input.reason, continuation: input.continuation, messages: input.messages });
    if (input.reason === 'gsl_request' && input.continuation < 2) {
      return {
        content: '', toolCalls: [{ id: `read_${input.delegateId}_${input.continuation}`, name: 'inspect_current_state', arguments: { scope: 'current' } }],
        rawRequest: { adapter: 'read-burning-recorder' }, rawResponse: {}, usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 },
        finishReason: 'tool_calls', providerRequestId: `rec_${input.delegateId}_${input.continuation}`,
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

describe('read-budget notice', () => {
  it('tells the delegate the remaining tools once the read budget is spent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'read-notice-'));
    const db = new HarnessDatabase(join(dir, 'db.sqlite'));
    const provider = new ReadBurningProvider();
    const app = new HarnessApplication(db, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(dir, 'exports'), undefined, { engineFactory: () => new SimulationEngine(db, provider) });

    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path' });
    db.db.prepare("UPDATE runs SET phase='conference_reset', status='paused' WHERE id=?").run(run.id);
    ensureScheduledSession(db, run.id);
    await app.advanceOneStep(run.id);
    expect(db.getRun(run.id)!.phase).toBe('roll_call');
    for (const d of db.delegates(run.id)) app.rollCall.submit(run.id, d.id, 'present');
    await app.advanceOneStep(run.id);
    expect(db.getRun(run.id)!.phase).toBe('gsl');
    await app.advanceOneStep(run.id);

    const gsl = provider.seen.filter((s) => s.reason === 'gsl_request');
    expect(gsl.length).toBeGreaterThan(2);
    const early = gsl.filter((s) => s.continuation < 2);
    expect(early.length).toBeGreaterThan(0);
    expect(early.some((s) => JSON.stringify(s.messages).includes('read budget spent'))).toBe(false);
    const late = gsl.filter((s) => s.continuation >= 2);
    expect(late.length).toBeGreaterThan(0);
    const noticed = late.filter((s) => JSON.stringify(s.messages).includes('read budget spent'));
    expect(noticed.length).toBeGreaterThan(0);
    // The notice names the surviving tools, including the terminal action.
    expect(noticed.some((s) => JSON.stringify(s.messages).includes('request_gsl'))).toBe(true);

    db.close();
    await app.close();
  });
});
