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
    definitionId: 'def_gsl_pct',
    ordinal: 1,
    title: 'Session pct',
    blockLimit: 8,
  });
}

function setGslConfig(db: HarnessDatabase, runId: string, gsl: Record<string, unknown>) {
  const scenario = db.scenario(runId) as unknown as Record<string, unknown>;
  const proc = scenario.procedure as Record<string, unknown>;
  proc.gsl = gsl;
  db.db.prepare('UPDATE scenario_snapshots SET content_json=? WHERE id=(SELECT scenario_snapshot_id FROM runs WHERE id=?)')
    .run(JSON.stringify(scenario), runId);
}

describe('GSL thresholds percent vs fixed', () => {
  it('fixed threshold is independent of approved count', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsl-fixed-'));
    const db = new HarnessDatabase(join(dir, 'db.sqlite'));
    const app = new HarnessApplication(db, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(dir, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock' });
    // set explicit fixed:5
    setGslConfig(db, run.id, { mode: 'fixed', fixed: 5, chairCanOverride: true });
    const instance = ensureScheduledSession(db, run.id);
    const queueId = app.gsl.ensureQueue(run.id, instance.id);
    const delegates = db.delegates(run.id);
    // no entries yet -> threshold 5
    expect(app.gsl.thresholdFor(run.id, instance.id)).toBe(5);
    // add 2 approved
    for (let i = 0; i < 2; i++) {
      const d = delegates[i]!;
      const e = db.gsl.request(queueId, d.id, `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`);
      db.gsl.approve(e, i + 1, `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`);
    }
    expect(app.gsl.thresholdFor(run.id, instance.id)).toBe(5);
    // mark one spoken -> still 5
    const entries = db.gsl.listEntries(queueId) as Array<{ id: string; status: string }>;
    const approved = entries.find(e => e.status === 'approved')!;
    db.gsl.setSpoken(approved.id, `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`);
    expect(app.gsl.thresholdFor(run.id, instance.id)).toBe(5);
    expect(app.gsl.canOpenFloor(run.id, instance.id)).toBe(false); // 1 < 5
    // after 5 spoken would open floor
    db.close(); app.close();
  });

  it('percent threshold scales with roster and approved count and respects roster when zero', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsl-percent-'));
    const db = new HarnessDatabase(join(dir, 'db.sqlite'));
    const app = new HarnessApplication(db, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(dir, 'exports'));
    // use paros-2024 for 5 delegates to better exercise percent
    const run = await app.createRun({ scenarioId: 'paros-2024', mode: 'mock' });
    setGslConfig(db, run.id, { mode: 'percent', percent: 50, chairCanOverride: true });
    const instance = ensureScheduledSession(db, run.id);
    const queueId = app.gsl.ensureQueue(run.id, instance.id);
    const roster = db.delegates(run.id).length; // 5
    // with 0 approved, threshold = ceil(50% * roster) = 3
    expect(app.gsl.thresholdFor(run.id, instance.id)).toBe(Math.ceil(0.5 * roster));
    // create 4 approved entries
    const delegates = db.delegates(run.id);
    for (let i = 0; i < 4; i++) {
      const e = db.gsl.request(queueId, delegates[i]!.id, `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`);
      db.gsl.approve(e, i + 1, `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`);
    }
    // approvedCount 4 -> ceil(50%*4)=2
    expect(app.gsl.thresholdFor(run.id, instance.id)).toBe(2);
    // threshold 0 approved path already tested; confirm percent 0 edge still at least 1
    db.close(); app.close();
  });

  it('percent threshold with 0 approved uses roster length, not treated as 0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsl-percent-zero-'));
    const db = new HarnessDatabase(join(dir, 'db.sqlite'));
    const app = new HarnessApplication(db, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(dir, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock' });
    setGslConfig(db, run.id, { mode: 'percent', percent: 30, chairCanOverride: true });
    const instance = ensureScheduledSession(db, run.id);
    app.gsl.ensureQueue(run.id, instance.id);
    const roster = db.delegates(run.id).length; // 3
    // 30% of 3 = 0.9 ceil 1
    expect(app.gsl.thresholdFor(run.id, instance.id)).toBe(Math.ceil(0.3 * roster));
    expect(app.gsl.thresholdFor(run.id, instance.id)).toBeGreaterThanOrEqual(1);
    db.close(); app.close();
  });

  it('min/max clamp applies to both modes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsl-clamp-'));
    const db = new HarnessDatabase(join(dir, 'db.sqlite'));
    const app = new HarnessApplication(db, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(dir, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock' });
    setGslConfig(db, run.id, { mode: 'fixed', fixed: 10, minSpeakers: 2, maxSpeakers: 3, chairCanOverride: true });
    const instance = ensureScheduledSession(db, run.id);
    app.gsl.ensureQueue(run.id, instance.id);
    // 10 clamped to max 3
    expect(app.gsl.thresholdFor(run.id, instance.id)).toBe(3);
    // min clamp
    setGslConfig(db, run.id, { mode: 'fixed', fixed: 1, minSpeakers: 4, chairCanOverride: true });
    expect(app.gsl.thresholdFor(run.id, instance.id)).toBe(4);
    db.close(); app.close();
  });

  it('canOpenFloor requires spoken >= threshold', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gsl-floor-'));
    const db = new HarnessDatabase(join(dir, 'db.sqlite'));
    const app = new HarnessApplication(db, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(dir, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock' });
    setGslConfig(db, run.id, { mode: 'fixed', fixed: 2, chairCanOverride: true });
    const instance = ensureScheduledSession(db, run.id);
    const queueId = app.gsl.ensureQueue(run.id, instance.id);
    const delegates = db.delegates(run.id);
    for (let i = 0; i < 2; i++) {
      const e = db.gsl.request(queueId, delegates[i]!.id, `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`);
      db.gsl.approve(e, i + 1, `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`);
    }
    expect(app.gsl.canOpenFloor(run.id, instance.id)).toBe(false);
    // speak one -> 1/2 not enough
    let entries = db.gsl.listEntries(queueId) as Array<{ id:string }>;
    db.gsl.setSpoken(entries[0]!.id, `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`);
    expect(app.gsl.canOpenFloor(run.id, instance.id)).toBe(false);
    entries = db.gsl.listEntries(queueId) as Array<{ id:string }>;
    const remaining = entries.find(e => {
      const row = db.db.prepare('SELECT status FROM gsl_entries WHERE id=?').get(e.id) as {status:string};
      return row.status === 'approved';
    })!;
    db.gsl.setSpoken(remaining.id, `${run.id}_step_${String(db.getRun(run.id)!.stepSeq + 1).padStart(6, '0')}`);
    expect(app.gsl.canOpenFloor(run.id, instance.id)).toBe(true);
    db.close(); app.close();
  });
});
