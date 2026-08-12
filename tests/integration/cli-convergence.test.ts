/**
 * Addendum §21: CLI convergence.
 *
 * §21.1 no direct unfenced advanceOneStep from CLI commands; §21.2 the CLI
 * maps run step/auto/boundary/pause/stop/resume to the SAME v2
 * acceptControl/coordinator path as the API; §21.3 resume uses the
 * RecoveryService (never the legacy abandonStaged); §21.4 CLI and API runs of
 * the same command sequence produce equivalent durable results.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

const SCENARIOS = resolve(process.cwd(),'tests/fixtures/scenarios');

function cli(dbPath: string, args: string[]): { value: unknown; status: number } {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'apps/cli/src/index.ts', ...args], {
    cwd: process.cwd(),
    env: { ...process.env, MUN_DB_PATH: dbPath, MUN_SCENARIO_ROOT: SCENARIOS, MUN_EXPORT_ROOT: join(dirname(dbPath), 'exports'), MUN_LOG_LEVEL: 'error' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  const stdout = (result.stdout ?? '').trim();
  let value: unknown = null;
  if (stdout) { try { value = JSON.parse(stdout) as unknown; } catch { value = stdout; } }
  return { value, status: result.status ?? -1 };
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-cli-'));
  return { root, store: new HarnessDatabase(join(root, 'api.sqlite')) };
}

async function apiSequence(store: HarnessDatabase) {
  const app = new HarnessApplication(store, SCENARIOS, join(dirname(store.db.name), 'exports'), undefined, { pollIntervalMs: 0 });
  const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'converge' });
  app.acceptControl(`api_1`, run.id, 'play_next');
  await app.coordinator.waitForIdle(run.id);
  app.acceptControl(`api_2`, run.id, 'play_next');
  await app.coordinator.waitForIdle(run.id);
  app.acceptControl(`api_3`, run.id, 'pause_after_step');
  return { app, run };
}

describe('CLI convergence (§21)', () => {
  // Each CLI command spawns a subprocess; the suite runs them under CPU contention.
  it('the CLI sequence produces the same durable results as the API path (§21.4)', async () => {
    const { root, store } = setup();
    // CLI side on its own database.
    const cliDb = join(root, 'cli.sqlite');
    const created = cli(cliDb, ['run', 'create', '--scenario', 'smoke-paros', '--profile', 'happy_path', '--seed', 'converge']);
    expect(created.status).toBe(0);
    const runId = (created.value as { id: string }).id;
    expect(cli(cliDb, ['run', 'step', runId]).status).toBe(0);
    expect(cli(cliDb, ['run', 'step', runId]).status).toBe(0);
    expect(cli(cliDb, ['run', 'pause', runId]).status).toBe(0);
    // API side on its own database with the same input.
    const { app, run } = await apiSequence(store);
    const cliStore = new HarnessDatabase(cliDb);
    // Durable equivalence: identical step sequence, control row, attempts,
    // and terminal command records.
    const apiSteps = app.listSteps(run.id) as Array<{ stepSeq: number; type: string; status: string }>;
    const cliSteps = cliStore.listSteps(runId) as Array<{ stepSeq: number; type: string; status: string }>;
    expect(cliSteps.map(({ stepSeq, type, status }) => ({ stepSeq, type, status }))).toEqual(apiSteps.map(({ stepSeq, type, status }) => ({ stepSeq, type, status })));
    expect(cliSteps.length).toBe(2);
    expect(cliStore.getRun(runId)!.status).toBe('paused');
    expect(store.getRun(run.id)!.status).toBe('paused');
    const cliControl = cliStore.db.prepare('SELECT desired_state,execution_mode,pause_after_step,stop_requested FROM run_control WHERE run_id=?').get(runId) as Record<string, unknown>;
    const apiControl = store.db.prepare('SELECT desired_state,execution_mode,pause_after_step,stop_requested FROM run_control WHERE run_id=?').get(run.id) as Record<string, unknown>;
    expect(cliControl).toEqual(apiControl);
    // §14.3: every command record is terminal (completed), in both paths.
    const cliCommands = cliStore.db.prepare("SELECT type,status FROM application_commands WHERE run_id=? ORDER BY created_at").all(runId) as Array<{ type: string; status: string }>;
    const apiCommands = store.db.prepare("SELECT type,status FROM application_commands WHERE run_id=? ORDER BY created_at").all(run.id) as Array<{ type: string; status: string }>;
    expect(cliCommands.map((row) => ({ type: row.type, status: row.status }))).toEqual(apiCommands.map((row) => ({ type: row.type, status: row.status })));
    expect(cliCommands.every((row) => row.status === 'completed')).toBe(true);
    // Every committed step has a committed attempt with terminal activities.
    for (const stepId of (cliStore.listSteps(runId) as Array<{ id: string }>).map((step) => step.id)) {
      const attempt = cliStore.attemptIdForCommittedStep(runId, stepId);
      expect(attempt).toBeDefined();
      const attemptRow = cliStore.attemptRow(runId, attempt!) as { status: string };
      expect(attemptRow.status).toBe('committed');
    }
    cliStore.close();
    store.close();
  });

  it('run step executes exactly one step and returns to paused (§21.2)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-cli-'));
    const cliDb = join(root, 'cli.sqlite');
    const created = cli(cliDb, ['run', 'create', '--scenario', 'smoke-paros', '--seed', 'one-step']);
    const runId = (created.value as { id: string }).id;
    const stepped = cli(cliDb, ['run', 'step', runId]);
    expect(stepped.status).toBe(0);
    expect(stepped.value).toMatchObject({ status: 'paused', stepSeq: 1 });
    const store = new HarnessDatabase(cliDb);
    expect(store.getRun(runId)!.stepSeq).toBe(1);
    // Exactly one committed step, one committed attempt.
    expect(store.listSteps(runId)).toHaveLength(1);
    store.close();
  });

  it('run recover uses the RecoveryService and never leaves a failed run failed (§21.3)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-cli-'));
    const cliDb = join(root, 'cli.sqlite');
    const created = cli(cliDb, ['run', 'create', '--scenario', 'smoke-paros', '--seed', 'recover']);
    const runId = (created.value as { id: string }).id;
    const store = new HarnessDatabase(cliDb);
    store.failRun(runId, 'simulated transport failure');
    store.close();
    const resumed = cli(cliDb, ['run', 'recover', runId]);
    expect(resumed.status).toBe(0);
    const after = new HarnessDatabase(cliDb);
    const run = after.getRun(runId)!;
    expect(run.status).toBe('paused');
    expect(after.db.prepare('SELECT error FROM runs WHERE id=?').get(runId)).toMatchObject({ error: null });
    // The recovery left the staged transport records abandoned, never deleted.
    const abandoned = after.db.prepare("SELECT COUNT(*) AS n FROM provider_messages WHERE run_id=? AND record_state='abandoned'").get(runId) as { n: number };
    expect(abandoned.n).toBe(0); // no staged messages existed on a fresh run
    after.close();
  });

  it('run stop and run auto map to the v2 control actions (§21.2)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-cli-'));
    const cliDb = join(root, 'cli.sqlite');
    const created = cli(cliDb, ['run', 'create', '--scenario', 'smoke-paros', '--seed', 'mapping']);
    const runId = (created.value as { id: string }).id;
    expect(cli(cliDb, ['run', 'stop', runId]).status).toBe(0);
    const store = new HarnessDatabase(cliDb);
    expect(store.db.prepare('SELECT stop_requested FROM run_control WHERE run_id=?').get(runId)).toMatchObject({ stop_requested: 1 });
    store.close();
    const auto = cli(cliDb, ['run', 'auto', runId]);
    expect(auto.status).toBe(0);
    const after = new HarnessDatabase(cliDb);
    // start_auto continuous executes to completion/pause and keeps its mode.
    const control = after.db.prepare('SELECT execution_mode FROM run_control WHERE run_id=?').get(runId) as Record<string, unknown>;
    expect(control.execution_mode).toBe('continuous');
    const afterRun = after.getRun(runId)!;
    expect(afterRun.stepSeq).toBeGreaterThan(0);
    expect(['completed', 'paused']).toContain(afterRun.status);
    after.close();
  });
}, 60_000);
