import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/deterministic-mock.js';
import type { ProviderAdapter, ProviderCallInput, ProviderCallResult } from '../../packages/providers/src/index.js';

/** GSL requests pass with end_turn (queue empties); speeches come from the mock. */
class PassRequestsProvider implements ProviderAdapter {
  private readonly inner = new DeterministicMockAdapter('happy_path');
  readonly id = 'pass-requests';
  probe(input?: { reasoningEffort?: string }) { return this.inner.probe(input); }
  countTokens(input: { text: string }) { return this.inner.countTokens(input); }
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    if (input.reason === 'gsl_request') {
      return {
        content: '', toolCalls: [{ id: `pass_${input.delegateId}_${input.continuation}`, name: 'end_turn', arguments: { opportunity_id: input.opportunityId, outcome: 'no_action' } }],
        rawRequest: { adapter: 'pass-requests' }, rawResponse: {}, usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 },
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
  return db.timelines.openScheduledSession({ runId, branchId: branch.id, definitionId: 'def_gsl_speech', ordinal: 1, title: 'GSL Speech', blockLimit: 12 });
}

describe('gsl speech rounds commit public speech.delivered events', () => {
  it('publishes every planned speaker speech to the public stream', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsl-speech-'));
    const db = new HarnessDatabase(join(dir, 'db.sqlite'));
    const app = new HarnessApplication(db, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(dir, 'exports'), undefined, { engineFactory: () => new SimulationEngine(db, new PassRequestsProvider()) });

    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path' });
    db.db.prepare("UPDATE runs SET phase='conference_reset', status='paused' WHERE id=?").run(run.id);
    ensureScheduledSession(db, run.id);
    await app.advanceOneStep(run.id);
    expect(db.getRun(run.id)!.phase).toBe('roll_call');
    for (const d of db.delegates(run.id)) app.rollCall.submit(run.id, d.id, 'present');
    await app.advanceOneStep(run.id);
    expect(db.getRun(run.id)!.phase).toBe('gsl');

    // Chair approves one requested speaker (repo path — same thing approve_gsl does).
    const after = db.getRun(run.id)!;
    const queue = db.gsl.getQueue(run.id, ensureScheduledSession(db, run.id).id)!;
    const delegates = db.delegates(run.id);
    db.gsl.request(queue.id, delegates[0]!.id, `${run.id}_step_${String(after.stepSeq + 1).padStart(6, '0')}`);
    const entries = db.gsl.listEntries(queue.id) as Array<{ id: string }>;
    db.gsl.approve(entries[0]!.id, 1, `${run.id}_step_${String(after.stepSeq + 1).padStart(6, '0')}`);

    // Next step: the engine plans a speech round for the approved speaker and
    // must commit the speech as a PUBLIC speech.delivered event.
    await app.advanceOneStep(run.id);
    expect(db.getRun(run.id)!.phase).toBe('gsl');
    const row = db.db.prepare("SELECT actor_id, content FROM trace_events WHERE run_id=? AND type='speech.delivered' ORDER BY created_at DESC LIMIT 1").get(run.id) as { actor_id: string; content: string } | undefined;
    expect(row).toBeDefined();
    expect(row!.actor_id).toBe(delegates[0]!.id);
    expect(row!.content.length).toBeGreaterThan(0);

    db.close();
    await app.close();
  });
});
