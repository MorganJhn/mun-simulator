import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
describe('RollCallRepository', () => {
  it('creates session and response', () => {
    const db = new HarnessDatabase(join(mkdtempSync(join(tmpdir(),'rc-')), 'db.sqlite'));
    db.db.prepare("INSERT INTO scenario_snapshots(id, scenario_id, content_json, hash, created_at) VALUES(?,?,?,?,?)").run('snap','test','{}','h',new Date().toISOString());
    const runId = 'run_test'; db.db.prepare("INSERT INTO runs(id, scenario_snapshot_id, mode, seed, status, phase, step_seq, config_json, state_json, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(runId,'snap','mock','seed','paused','conference_reset',0,'{}','{}',new Date().toISOString(), new Date().toISOString());
    // need delegate for FK if present after implementation
    try { db.db.prepare("INSERT INTO run_delegates(id, run_id, country, roster_position) VALUES(?,?,?,?)").run('del_1', runId, 'Testland', 1); } catch {}
    const sid = db.rollCall.createSession(runId, null, 'step1');
    db.rollCall.addResponse(sid, 'del_1', 'present', 'step1');
    expect(db.rollCall.listResponses(sid)).toHaveLength(1);
  });
  it('getOpenForRun and closeSession', () => {
    const db = new HarnessDatabase(join(mkdtempSync(join(tmpdir(),'rc2-')), 'db.sqlite'));
    db.db.prepare("INSERT INTO scenario_snapshots(id, scenario_id, content_json, hash, created_at) VALUES(?,?,?,?,?)").run('snap','test','{}','h',new Date().toISOString());
    const runId = 'run_test2'; db.db.prepare("INSERT INTO runs(id, scenario_snapshot_id, mode, seed, status, phase, step_seq, config_json, state_json, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(runId,'snap','mock','seed','paused','conference_reset',0,'{}','{}',new Date().toISOString(), new Date().toISOString());
    const sid = db.rollCall.createSession(runId, null, 'step1');
    expect(db.rollCall.getOpenForRun(runId, null)).toBeDefined();
    db.rollCall.closeSession(sid, 'step2');
    expect(db.rollCall.getOpenForRun(runId, null)).toBeUndefined();
  });
});
