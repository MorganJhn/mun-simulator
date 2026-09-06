/**
 * §remediation: ONE command-replay decision. Every application_commands
 * writer (v2 control route, executeCommand, chair commands, and the
 * acceptance itself) asks the same helper: same key + same run/type/hash →
 * replay or in-flight no-op; anything else → idempotency_conflict.
 *
 * Pinned here:
 *  - direct acceptControl repeat is an idempotent no-op (was a raw SQLite
 *    UNIQUE 500 — the guard now lives inside the acceptance)
 *  - direct acceptControl with a reused id + different request conflicts
 *  - the helper's replay/conflict decision drives chair commands and
 *    executeCommand unchanged (existing behavior)
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

const SCENARIOS = resolve(process.cwd(), 'tests/fixtures/scenarios');

async function boot() {
  const root = mkdtempSync(join(tmpdir(), 'mun-cmd-replay-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'), undefined, { pollIntervalMs: 0 });
  const run = await app.createRun({ scenarioId: 'smoke-paros', seed: 'cmd-replay', mode: 'mock' });
  return { store, app, runId: run.id };
}

describe('one command-replay decision (application_commands)', () => {
  it('direct acceptControl repeat with the same id + request is an idempotent no-op (was a raw UNIQUE 500)', async () => {
    const { app, runId } = await boot();
    app.acceptControl('ctl-direct-1', runId, 'play_next');
    // Repeat: same id, same request shape — must not throw, must not
    // re-apply the control (a second play_next would bump the budget again).
    const before = app.getRun(runId);
    app.acceptControl('ctl-direct-1', runId, 'play_next');
    expect(app.getRun(runId).stepSeq).toBe(before.stepSeq);
    const events = app.store.db.prepare("SELECT COUNT(*) AS n FROM runtime_events WHERE run_id=? AND event_type='control.play_next_requested'").get(runId) as { n: number };
    expect(events.n).toBe(1);
  });

  it('direct acceptControl with a reused id + different action conflicts', async () => {
    const { app, runId } = await boot();
    app.acceptControl('ctl-direct-2', runId, 'play_next');
    expect(() => app.acceptControl('ctl-direct-2', runId, 'pause_after_step')).toThrowError(expect.objectContaining({ code: 'idempotency_conflict' }));
  });

  it('executeCommand replay is unchanged by the shared helper', async () => {
    const { app, runId } = await boot();
    app.store.startCommand('cmd-exec-1', runId, 'pause', { runId, type: 'pause' });
    app.store.completeCommand('cmd-exec-1', { action: 'pause', status: 'accepted' });
    const replay = await app.executeCommand(runId, 'cmd-exec-1', 'pause');
    expect(replay).toEqual({ action: 'pause', status: 'accepted' });
    await expect(app.executeCommand(runId, 'cmd-exec-1', 'recover')).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });
});
