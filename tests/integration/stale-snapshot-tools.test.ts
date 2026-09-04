import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/deterministic-mock.js';
import type { ProviderAdapter, ProviderCallInput, ProviderCallResult } from '../../packages/providers/src/index.js';

/** Records allowedToolNames per reason; delegates to the deterministic mock. */
class ToolsetRecorder implements ProviderAdapter {
  readonly seen: Array<{ reason: string; continuation: number; allowed: string[] }> = [];
  private readonly inner = new DeterministicMockAdapter('happy_path');
  readonly id = 'toolset-recorder';
  probe(input?: { reasoningEffort?: string }) { return this.inner.probe(input); }
  countTokens(input: { text: string }) { return this.inner.countTokens(input); }
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    this.seen.push({ reason: input.reason, continuation: input.continuation, allowed: [...input.allowedToolNames] });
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

/** Simulates a snapshot that predates request_gsl/end_turn (stale allowlist). */
function stripToolsFromSnapshot(db: HarnessDatabase, runId: string, names: string[]) {
  const snapRow = db.db.prepare('SELECT scenario_snapshot_id FROM runs WHERE id=?').get(runId) as { scenario_snapshot_id: string };
  const row = db.db.prepare('SELECT content_json FROM scenario_snapshots WHERE id=?').get(snapRow.scenario_snapshot_id) as { content_json: string };
  const snap = JSON.parse(row.content_json) as { allowedTools: string[]; toolPolicy: { enabledToolIds: string[] } };
  const idFor = (name: string) => `core.tool.${name.replaceAll('_', '-')}`;
  snap.allowedTools = snap.allowedTools.filter((t) => !names.includes(t));
  snap.toolPolicy.enabledToolIds = snap.toolPolicy.enabledToolIds.filter((id) => !names.includes(id) && !names.map(idFor).includes(id));
  db.db.prepare('UPDATE scenario_snapshots SET content_json=? WHERE id=?').run(JSON.stringify(snap), snapRow.scenario_snapshot_id);
}

describe('stale snapshot terminal tools', () => {
  it('still offers request_gsl and end_turn for gsl_request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stale-tools-'));
    const db = new HarnessDatabase(join(dir, 'db.sqlite'));
    const provider = new ToolsetRecorder();
    const app = new HarnessApplication(db, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(dir, 'exports'), undefined, { engineFactory: () => new SimulationEngine(db, provider) });

    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path' });
    stripToolsFromSnapshot(db, run.id, ['request_gsl', 'cancel_gsl_request', 'end_turn']);
    db.db.prepare("UPDATE runs SET phase='conference_reset', status='paused' WHERE id=?").run(run.id);
    ensureScheduledSession(db, run.id);
    await app.advanceOneStep(run.id);
    expect(db.getRun(run.id)!.phase).toBe('roll_call');
    for (const d of db.delegates(run.id)) app.rollCall.submit(run.id, d.id, 'present');
    await app.advanceOneStep(run.id);
    expect(db.getRun(run.id)!.phase).toBe('gsl');
    await app.advanceOneStep(run.id);

    const first = provider.seen.find((s) => s.reason === 'gsl_request' && s.continuation === 0);
    expect(first).toBeDefined();
    expect(first!.allowed).toContain('request_gsl');
    expect(first!.allowed).toContain('end_turn');

    db.close();
    await app.close();
  });
});
