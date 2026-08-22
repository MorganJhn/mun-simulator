import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

describe('roll call per session', () => {
  it('creates roll call for initial and next scheduled session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rc-flow-'));
    const db = new HarnessDatabase(join(dir, 'db.sqlite'));
    const app = new HarnessApplication(db, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(dir, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock' });
    db.db.prepare("UPDATE runs SET phase='conference_reset', status='paused' WHERE id=?").run(run.id);
    const branch = db.timelines.activeBranch(run.id);
    if (branch && !db.timelines.activeScheduledSession(run.id, branch.id)) {
      db.timelines.openScheduledSession({ runId: run.id, branchId: branch.id, definitionId: 'def1', ordinal: 1, title: 'Session 1', blockLimit: 5 });
    }
    const active = branch ? db.timelines.activeScheduledSession(run.id, branch.id) : undefined;
    await app.advanceOneStep(run.id);
    const instanceId = active?.id ?? null;
    const rc = db.rollCall.getOpenForRun(run.id, instanceId);
    expect(rc).toBeDefined();
    const after = db.getRun(run.id)!;
    expect(after.phase).toBe('roll_call');
    expect(after.status).toBe('paused');
  });
});
