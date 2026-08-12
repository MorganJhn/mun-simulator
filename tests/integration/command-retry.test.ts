/**
 * Phase 7: failed command retry and idempotency conflicts
 * (revision directive §17, §23.2 "Failed command retry", "Idempotency conflict"):
 * - a command that fails after acceptance stores a structured failure;
 * - repeating the same command ID returns the stored failure without a new row;
 * - reusing one command ID with a different run or action is a 409 conflict.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import type { ProviderAdapter, ProviderCallResult, TokenCountMethod } from '../../packages/providers/src/index.js';

/** Provider that fails every call so the step fails after command acceptance. */
class FailingProvider implements ProviderAdapter {
  readonly id = 'failing-mock';
  async complete(): Promise<ProviderCallResult> { throw new Error('Synthetic provider failure.'); }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return Promise.resolve({ tokens: Math.ceil(input.text.length / 2), method: 'byte_estimated' }); }
  probe(): Promise<Record<string, unknown>> { return Promise.resolve({ basicResponse: true }); }
}

async function setup(failing = false): Promise<{ store: HarnessDatabase; app: HarnessApplication; runId: string }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-command-retry-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, failing ? { engineFactory: () => new SimulationEngine(store, new FailingProvider()) } : undefined);
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'retry' });
  return { store, app, runId: run.id };
}

describe('failed command retry', () => {
  it('stores a structured failure and replays it without a duplicate row', async () => {
    const { store, app, runId } = await setup(true);
    const commandId = 'cmd_failed_once';
    let firstError: Error | null = null;
    try {
      await app.executeCommand(runId, commandId, 'advance_one_step');
    } catch (error) {
      firstError = error as Error;
    }
    expect(firstError).not.toBeNull();

    const rows = store.db.prepare('SELECT status,failure_json FROM application_commands WHERE id=?').all(commandId) as Array<{ status: string; failure_json: string | null }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('failed');
    expect(app.getRun(runId).status).toBe('failed');
    const failure = rows[0]?.failure_json ? JSON.parse(rows[0].failure_json) : null;
    expect(failure?.message).toBe(firstError?.message);

    // Repeat the same command ID: the stored failure is returned, no new row.
    let secondError: Error | null = null;
    try {
      await app.executeCommand(runId, commandId, 'advance_one_step');
    } catch (error) {
      secondError = error as Error;
    }
    expect(secondError?.message).toBe(firstError?.message);
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM application_commands WHERE id=?').get(commandId) as { n: number }).n).toBe(1);
    store.close();
  });

  it('rejects one command ID reused for a different run or action', async () => {
    const { store, app, runId } = await setup();
    const other = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'other' });
    const commandId = 'cmd_conflict';
    await app.executeCommand(runId, commandId, 'pause');
    let conflict: Error | null = null;
    try {
      await app.executeCommand(other.id, commandId, 'pause');
    } catch (error) {
      conflict = error as Error;
    }
    expect((conflict as Error & { code?: string })?.code).toBe('idempotency_conflict');
    let actionConflict: Error | null = null;
    try {
      await app.executeCommand(runId, commandId, 'recover');
    } catch (error) {
      actionConflict = error as Error;
    }
    expect((actionConflict as Error & { code?: string })?.code).toBe('idempotency_conflict');
    // The original command still completed; no unintended action executed.
    expect(app.getRun(runId).status).toBe('paused');
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM application_commands WHERE id=?').get(commandId) as { n: number }).n).toBe(1);
    store.close();
  });
});
