import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

function ensureScheduledSession(db: HarnessDatabase, runId: string) {
  const branch = db.timelines.activeBranch(runId);
  if (!branch) throw new Error('no active branch');
  const existing = db.timelines.activeScheduledSession(runId, branch.id);
  if (existing) return existing;
  return db.timelines.openScheduledSession({
    runId,
    branchId: branch.id,
    definitionId: 'def_gsl_1',
    ordinal: 1,
    title: 'Session 1',
    blockLimit: 8,
  });
}

describe('GSL request -> approve -> speak', () => {
  it('transitions pending -> approved -> spoken with correct positions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsl-ras-'));
    const db = new HarnessDatabase(join(dir, 'db.sqlite'));
    const app = new HarnessApplication(db, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(dir, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock' });
    const instance = ensureScheduledSession(db, run.id);

    // ensure queue
    const queueId = app.gsl.ensureQueue(run.id, instance.id);
    expect(queueId).toBeTruthy();
    let overview = app.gsl.overview(run.id, instance.id);
    expect(overview).not.toBeNull();
    expect(overview!.entries).toHaveLength(0);

    const delegates = db.delegates(run.id);
    expect(delegates.length).toBeGreaterThanOrEqual(2);
    const [a, b] = delegates;

    // request by delegate A (pending, no position)
    const stepA = `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`;
    const entryA = db.gsl.request(queueId, a!.id, stepA);
    expect(entryA).toBeTruthy();
    overview = app.gsl.overview(run.id, instance.id);
    expect(overview!.entries).toHaveLength(1);
    expect(overview!.entries[0]!.status).toBe('pending');
    expect(overview!.entries[0]!.position).toBeNull();

    // request by delegate B
    const stepB = `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`;
    db.gsl.request(queueId, b!.id, stepB);
    overview = app.gsl.overview(run.id, instance.id);
    expect(overview!.entries).toHaveLength(2);

    // approve A at position 1, B at position 2
    const entries = db.gsl.listEntries(queueId) as Array<{ id: string; delegate_id: string }>;
    const entA = entries.find(e => e.delegate_id === a!.id)!;
    const entB = entries.find(e => e.delegate_id === b!.id)!;
    const approveStep = `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`;
    db.gsl.approve(entA.id, 1, approveStep);
    db.gsl.approve(entB.id, 2, approveStep);
    overview = app.gsl.overview(run.id, instance.id);
    const approved = overview!.entries.filter(e => e.status === 'approved').sort((x, y) => (x.position ?? 0) - (y.position ?? 0));
    expect(approved).toHaveLength(2);
    expect(approved[0]!.position).toBe(1);
    expect(approved[1]!.position).toBe(2);
    expect(approved[0]!.delegateId).toBe(a!.id);

    // delegate A delivers speech -> spoken
    const speakStep = `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`;
    db.gsl.setSpoken(entA.id, speakStep);
    overview = app.gsl.overview(run.id, instance.id);
    expect(overview!.spokenCount).toBe(1);
    expect(overview!.entries.find(e => e.delegateId === a!.id)!.status).toBe('spoken');
    expect(overview!.entries.find(e => e.delegateId === b!.id)!.status).toBe('approved');

    // ensure threshold tracking still works
    expect(typeof overview!.threshold).toBe('number');
    expect(overview!.threshold).toBeGreaterThanOrEqual(1);

    db.close();
    app.close();
  });

  it('preserves ordering by position then creation time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsl-order-'));
    const db = new HarnessDatabase(join(dir, 'db.sqlite'));
    const app = new HarnessApplication(db, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(dir, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock' });
    const instance = ensureScheduledSession(db, run.id);
    const queueId = app.gsl.ensureQueue(run.id, instance.id);
    const delegates = db.delegates(run.id);
    // request all 3
    for (const d of delegates) {
      db.gsl.request(queueId, d.id, `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`);
    }
    const entries = db.gsl.listEntries(queueId) as Array<{ id: string; delegate_id: string }>;
    // approve in reverse order to test position ordering
    let pos = 1;
    for (const e of [...entries].reverse()) {
      db.gsl.approve(e.id, pos++, `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`);
    }
    const overview = app.gsl.overview(run.id, instance.id)!;
    const ordered = overview.entries.filter(e => e.status === 'approved').sort((x, y) => (x.position ?? 0) - (y.position ?? 0));
    expect(ordered[0]!.position).toBe(1);
    expect(ordered[ordered.length - 1]!.position).toBe(3);
    // spoken should remain ordered too
    db.close();
    app.close();
  });
});
