import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

describe('attendance type cannot abstain', () => {
  it('present_and_voting cannot abstain in substantive_voting', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rc-abstain-'));
    const db = new HarnessDatabase(join(dir, 'db.sqlite'));
    const app = new HarnessApplication(db, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(dir, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock' });
    const delegate = db.delegates(run.id)[0]!;
    // submit roll call as present_and_voting
    app.rollCall.submit(run.id, delegate.id, 'present_and_voting');
    // put run into substantive_voting phase
    db.db.prepare("UPDATE runs SET phase='substantive_voting' WHERE id=?").run(run.id);
    await expect(app.castVote(run.id, { delegateId: delegate.id, choice: 'abstain' })).rejects.toThrow(/abstain_not_allowed/);
  });
});
