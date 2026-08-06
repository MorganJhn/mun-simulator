/**
 * §Phase-7 unit coverage: procedural Chair control.
 *
 * Chair commands are a SEPARATE transport from execution control: accepted
 * with expectations, claimed by the engine at the next advance, executed as
 * a normal resolution (one chair_ruling activity), and completed atomically
 * with the owning step. Capabilities are server-computed.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';
import { SimulationEngine } from '../../packages/engine/src/index.js';
import { DeterministicMockAdapter } from '../../packages/providers/src/index.js';
import type { ChairCapabilities, ChairCommandRequest, ChairCommandView, ProceduralPhase, RunView } from '../../packages/contracts/src/index.js';
import { sha256Canonical } from '../../packages/domain/src/canonical-json.js';

const SCENARIOS = resolve(process.cwd(), 'scenarios');

async function freshRun(seed = 'chair-unit'): Promise<{ store: HarnessDatabase; app: HarnessApplication; run: RunView }> {
  const root = mkdtempSync(join(tmpdir(), 'mun-chair-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'motion-matrix', seed, mode: 'mock', mockProfile: 'no_action' });
  return { store, app, run };
}

function expectationsFor(app: HarnessApplication, run: RunView): { expectedStepSeq: number; expectedPhase: ProceduralPhase; expectedControlRevision: number; expectedActiveSessionId: string | null } {
  const capabilities = app.chairCapabilities(run.id);
  return { expectedStepSeq: capabilities.stepSeq, expectedPhase: capabilities.phase, expectedControlRevision: capabilities.controlRevision, expectedActiveSessionId: capabilities.activeSessionId };
}

describe('chair commands', () => {
  it('opens a session, closes it, and adjourns — each as a normal committed resolution', async () => {
    const { store, app, run } = await freshRun();
    // Drive preparation to the motion window (the mock is no_action; the
    // motion window falls back to the scenario caucus, so we need the chair
    // to open the session BEFORE the fallback fires).
    for (let i = 0; i < 40 && app.getRun(run.id).phase !== 'motion_window'; i += 1) {
      const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
      await leasedAdvance(store, engine, run.id);
    }
    expect(app.getRun(run.id).phase).toBe('motion_window');

    // Open an unmoderated caucus by Chair order.
    const openRequest: ChairCommandRequest = { command: { action: 'open_unmoderated_caucus', purpose: 'Draft the verification annex', totalDurationSeconds: 300 }, ...expectationsFor(app, app.getRun(run.id)) };
    const accepted = app.submitChairCommand(run.id, 'chair-open-1', openRequest) as ChairCommandView;
    expect(accepted.status).toBe('accepted');
    expect(accepted.commandType).toBe('open_unmoderated_caucus');
    // A repeat with the same command id replays the same view (idempotent).
    const replayed = app.submitChairCommand(run.id, 'chair-open-1', openRequest) as ChairCommandView;
    expect(replayed.id).toBe(accepted.id);

    const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
    await leasedAdvance(store, engine, run.id);
    let current = app.getRun(run.id);
    expect(current.phase).toBe('session_execution');
    const sessionRow = store.db.prepare('SELECT session_kind, origin_type, origin_ref_id FROM committee_sessions WHERE run_id=? ORDER BY created_at DESC LIMIT 1').get(run.id) as { session_kind: string; origin_type: string; origin_ref_id: string };
    expect(sessionRow.session_kind).toBe('unmoderated_caucus');
    expect(sessionRow.origin_type).toBe('chair_command');
    expect(sessionRow.origin_ref_id).toBe('chair-open-1');
    const completed = store.chairCommandRow('chair-open-1') as Record<string, unknown>;
    expect(completed.status).toBe('completed');
    expect(completed.acceptedStepId).toMatch(/^run_/);

    // Close the active session by Chair order.
    const closeRequest: ChairCommandRequest = { command: { action: 'close_active_session', reason: 'Time is nearly exhausted.' }, ...expectationsFor(app, current) };
    const close = app.submitChairCommand(run.id, 'chair-close-1', closeRequest) as ChairCommandView;
    expect(close.status).toBe('accepted');
    await leasedAdvance(store, engine, run.id);
    current = app.getRun(run.id);
    expect(current.phase).toBe('motion_window');
    expect((store.chairCommandRow('chair-close-1') as Record<string, unknown>).status).toBe('completed');

    // Adjourn from the motion window; the run completes.
    const adjournRequest: ChairCommandRequest = { command: { action: 'adjourn_committee', reason: 'The agenda is exhausted.' }, ...expectationsFor(app, current) };
    const adjourn = app.submitChairCommand(run.id, 'chair-adjourn-1', adjournRequest) as ChairCommandView;
    expect(adjourn.status).toBe('accepted');
    await leasedAdvance(store, engine, run.id);
    current = app.getRun(run.id);
    expect(current.status).toBe('completed');
    expect(current.phase).toBe('run_complete');
    expect((store.chairCommandRow('chair-adjourn-1') as Record<string, unknown>).status).toBe('completed');
    const adjournEvent = store.db.prepare("SELECT type FROM trace_events WHERE run_id=? AND type='committee.adjourned'").get(run.id) as { type: string } | undefined;
    expect(adjournEvent).toBeDefined();
    store.close();
  });

  it('rejects stale expectations and invalid context at accept time', async () => {
    const { store, app, run } = await freshRun('chair-stale');
    const capabilities = app.chairCapabilities(run.id);
    // Wrong phase expectation.
    const wrong = app.submitChairCommand.bind(app, run.id, 'chair-bad-1', {
      command: { action: 'open_unmoderated_caucus', purpose: 'x', totalDurationSeconds: 300 },
      expectedStepSeq: capabilities.stepSeq,
      expectedPhase: 'session_execution',
      expectedControlRevision: capabilities.controlRevision,
      expectedActiveSessionId: null,
    } satisfies ChairCommandRequest);
    expect(wrong).toThrow(/expectations do not match/);
    // Drive to the motion window, then test contextual validation.
    for (let i = 0; i < 40 && app.getRun(run.id).phase !== 'motion_window'; i += 1) {
      const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
      await leasedAdvance(store, engine, run.id);
    }
    expect(app.getRun(run.id).phase).toBe('motion_window');
    // Invalid duration (outside the scenario bounds).
    const badDuration = app.submitChairCommand.bind(app, run.id, 'chair-bad-2', {
      command: { action: 'open_unmoderated_caucus', purpose: 'x', totalDurationSeconds: 999_999 },
      ...expectationsFor(app, app.getRun(run.id)),
    } satisfies ChairCommandRequest);
    expect(badDuration).toThrow(/duration/);
    // Reject while a session is active.
    const openRequest: ChairCommandRequest = { command: { action: 'open_unmoderated_caucus', purpose: 'Drafting', totalDurationSeconds: 300 }, ...expectationsFor(app, app.getRun(run.id)) };
    const accepted = app.submitChairCommand(run.id, 'chair-stale-open', openRequest) as ChairCommandView;
    expect(accepted.status).toBe('accepted');
    const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
    await leasedAdvance(store, engine, run.id);
    const current = app.getRun(run.id);
    expect(current.phase).toBe('session_execution');
    // close_active_session with wrong expectedActiveSessionId → stale.
    const staleClose: ChairCommandRequest = { command: { action: 'close_active_session', reason: 'x' }, ...expectationsFor(app, current), expectedActiveSessionId: null };
    expect(app.submitChairCommand.bind(app, run.id, 'chair-stale-close', staleClose)).toThrow(/expectations do not match/);
    store.close();
  });

  it('computes capabilities from committed state only', async () => {
    const { store, app, run } = await freshRun('chair-caps');
    // In preparation, session-opening commands are disabled; adjourn is not.
    let caps = app.chairCapabilities(run.id) as ChairCapabilities;
    expect(caps.runId).toBe(run.id);
    let byAction = new Map(caps.actions.map((entry) => [entry.action, entry]));
    expect(byAction.get('open_unmoderated_caucus')!.enabled).toBe(false);
    expect(byAction.get('open_unmoderated_caucus')!.reason).toMatch(/motion window/);
    expect(byAction.get('adjourn_committee')!.enabled).toBe(true);
    expect(byAction.get('close_active_session')!.enabled).toBe(false);
    // After the preparation window the Chair may open a session.
    for (let i = 0; i < 40 && app.getRun(run.id).phase !== 'motion_window'; i += 1) {
      const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
      await leasedAdvance(store, engine, run.id);
    }
    caps = app.chairCapabilities(run.id) as ChairCapabilities;
    byAction = new Map(caps.actions.map((entry) => [entry.action, entry]));
    expect(byAction.get('open_unmoderated_caucus')!.enabled).toBe(true);
    const open = byAction.get('open_unmoderated_caucus')!;
    expect(open.constraints).toMatchObject({ minTotalSeconds: expect.any(Number), maxTotalSeconds: expect.any(Number) });
    // The capabilities carry no mutable state — they describe committed facts.
    expect(caps.activeSessionId).toBe(null);
    store.close();
  });

  it('records the canonical request hash for audit', async () => {
    const { store, app, run } = await freshRun('chair-hash');
    for (let i = 0; i < 40 && app.getRun(run.id).phase !== 'motion_window'; i += 1) {
      const engine = new SimulationEngine(store, new DeterministicMockAdapter('no_action', {}));
      await leasedAdvance(store, engine, run.id);
    }
    expect(app.getRun(run.id).phase).toBe('motion_window');
    const request: ChairCommandRequest = { command: { action: 'open_consultation_of_whole', topic: 'Transparency', totalDurationSeconds: 120, turnDurationSeconds: 20 }, ...expectationsFor(app, app.getRun(run.id)) };
    app.submitChairCommand(run.id, 'chair-hash-1', request);
    const row = store.chairCommandRow('chair-hash-1') as Record<string, unknown>;
    expect(row.requestHash).toBe(sha256Canonical(request));
    expect(row.commandType).toBe('open_consultation_of_whole');
    store.close();
  });
});
