import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

const SCENARIOS = resolve(process.cwd(), 'scenarios');
const OPERATOR_TOKEN = 'ctrl-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

async function freshRun(seed: string) {
  const root = mkdtempSync(join(tmpdir(), 'mun-ctrl-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, SCENARIOS, join(root, 'exports'));
  await app.createRun({ scenarioId: 'motion-matrix', seed, mode: 'mock', mockProfile: 'no_action' });
  const runId = (store.db.prepare('SELECT id FROM runs').all() as Array<{ id: string }>)[0]!.id;
  const delegateId = store.delegates(runId)[0]!.id;
  return { store, app, runId, delegateId, root };
}

describe('§11 controller transitions (CTRL-01)', () => {
  it('agent → human transitions atomically with exactly one effective assignment', async () => {
    const { store, app, runId, delegateId } = await freshRun('ctrl-agent-human');
    const step = app.getRun(runId).stepSeq;
    const assignment = app.changeDelegateController(runId, delegateId, 'human', step, 'principal-1');
    expect(assignment).not.toBeNull();
    expect(app.delegateControl(runId).controllerTypeOf(runId, delegateId)).toBe('human');
    const rows = store.db.prepare('SELECT * FROM delegate_control_assignments WHERE run_id=? AND delegate_id=?').all(runId, delegateId) as Array<Record<string, unknown>>;
    const effective = rows.filter((row) => row.status === 'active' || row.status === 'scheduled');
    expect(effective).toHaveLength(1);
    expect(effective[0]).toMatchObject({ controller_type: 'human', principal_id: 'principal-1', status: 'active' });
    // History: nothing was ended because there was nothing to end.
    expect(rows.filter((row) => row.status === 'ended')).toHaveLength(0);
    store.close();
  });

  it('human → agent ends the human assignment and preserves history', async () => {
    const { store, app, runId, delegateId } = await freshRun('ctrl-human-agent');
    const step = app.getRun(runId).stepSeq;
    const human = app.changeDelegateController(runId, delegateId, 'human', step, 'principal-1')!;
    const back = app.changeDelegateController(runId, delegateId, 'agent', step);
    expect(back).not.toBeNull();
    expect(app.delegateControl(runId).controllerTypeOf(runId, delegateId)).toBe('agent');
    const ended = store.db.prepare('SELECT * FROM delegate_control_assignments WHERE run_id=? AND delegate_id=? AND status=?').all(runId, delegateId, 'ended') as Array<Record<string, unknown>>;
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ id: human.id, controller_type: 'human', active_through_step_seq: step });
    store.close();
  });

  it('agent → agent is a no-op (no redundant rows)', async () => {
    const { store, app, runId, delegateId } = await freshRun('ctrl-noop');
    const result = app.changeDelegateController(runId, delegateId, 'agent', app.getRun(runId).stepSeq);
    expect(result).toBeNull();
    const rows = store.db.prepare('SELECT COUNT(*) AS n FROM delegate_control_assignments WHERE run_id=? AND delegate_id=?').get(runId, delegateId) as { n: number };
    expect(rows.n).toBe(0);
    store.close();
  });

  it('stale expectedStepSeq is rejected without mutating anything', async () => {
    const { store, app, runId, delegateId } = await freshRun('ctrl-stale');
    const run = app.getRun(runId);
    app.changeDelegateController(runId, delegateId, 'human', run.stepSeq, 'principal-1');
    const before = store.db.prepare('SELECT COUNT(*) AS n FROM delegate_control_assignments WHERE run_id=?').get(runId) as { n: number };
    expect(() => app.changeDelegateController(runId, delegateId, 'assisted', run.stepSeq - 1)).toThrowError(/Stale controller transition/);
    const after = store.db.prepare('SELECT COUNT(*) AS n FROM delegate_control_assignments WHERE run_id=?').get(runId) as { n: number };
    expect(after.n).toBe(before.n);
    expect(app.delegateControl(runId).controllerTypeOf(runId, delegateId)).toBe('human');
    store.close();
  });

  it('assisted transitions carry the principal and respect the exactly-one invariant', async () => {
    const { store, app, runId, delegateId } = await freshRun('ctrl-assisted');
    const step = app.getRun(runId).stepSeq;
    app.changeDelegateController(runId, delegateId, 'assisted', step, 'principal-7');
    expect(app.delegateControl(runId).controllerTypeOf(runId, delegateId)).toBe('assisted');
    app.changeDelegateController(runId, delegateId, 'human', step, 'principal-8');
    const rows = store.db.prepare('SELECT controller_type,status,principal_id FROM delegate_control_assignments WHERE run_id=? AND delegate_id=?').all(runId, delegateId) as Array<Record<string, unknown>>;
    expect(rows.filter((row) => row.status === 'active' || row.status === 'scheduled')).toHaveLength(1);
    expect(rows.filter((row) => row.status === 'ended')).toHaveLength(1);
    expect(app.delegateControl(runId).controllerTypeOf(runId, delegateId)).toBe('human');
    store.close();
  });

  it('API route transitions, rejects stale, and 403s anonymous callers', async () => {
    const { app, runId, delegateId } = await freshRun('ctrl-api');
    const server = await buildServer(app);
    try {
      const step = app.getRun(runId).stepSeq;
      const ok = await server.inject({ method: 'POST', url: `/api/v2/runs/${runId}/delegates/${delegateId}/controller`, payload: { controllerType: 'human', expectedStepSeq: step, principalId: 'principal-api' }, headers: { authorization: 'Bearer ' + OPERATOR_TOKEN } });
      expect(ok.statusCode).toBe(200);
      const body = ok.json() as { changed: boolean; assignment: { controllerType: string; status: string } | null };
      expect(body.changed).toBe(true);
      expect(body.assignment).toMatchObject({ controllerType: 'human', status: 'active' });
      const stale = await server.inject({ method: 'POST', url: `/api/v2/runs/${runId}/delegates/${delegateId}/controller`, payload: { controllerType: 'assisted', expectedStepSeq: step - 1 }, headers: { authorization: 'Bearer ' + OPERATOR_TOKEN } });
      expect(stale.statusCode).toBe(409);
      const anonymous = await server.inject({ method: 'POST', url: `/api/v2/runs/${runId}/delegates/${delegateId}/controller`, payload: { controllerType: 'human', expectedStepSeq: step }, headers: {} });
      expect([403, 400]).toContain(anonymous.statusCode);
    } finally {
      await server.close();
    }
  });
});
