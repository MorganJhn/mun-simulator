/**
 * Phase 0 freeze: defect tests that reproduce the known structural problems
 * this revision must resolve (revision directive §23.1 / §23.2, §0).
 *
 * Each test documents CURRENT behavior and is expected to fail until the
 * corresponding phase lands (vitest `it.fails`). When a phase fixes the
 * defect, flip the test to a normal `it` and keep it as a regression test.
 *
 * - pause vs lease:   Phase 6 (persistent control plane) fixes this.
 * - lease expiry:     Phase 6 (worker fencing) fixes this.
 * - late write sweep: Phase 3 (attempt-scoped commits) fixes this.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

describe('known defects (frozen as expected failures)', () => {
  it.fails('pause competes for the same lease as a running command and cannot interrupt it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-defect-pause-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros' });
    // A long-running command holds the lease, like run_to_pause does.
    expect(store.acquireLease(run.id, 'long-running-command')).toBe(true);
    // Pause must be able to interrupt it; today it fails with run_busy.
    await expect(app.executeCommand(run.id, 'pause-command', 'pause')).resolves.toMatchObject({ status: 'paused' });
    store.close();
  });

  it.fails('a worker whose lease expired can still commit after a takeover', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-defect-lease-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros' });
    // Worker A acquires a short lease.
    expect(store.acquireLease(run.id, 'worker-a', 1)).toBe(true);
    // The lease expires while A is still doing provider work.
    store.db.prepare("UPDATE command_leases SET expires_at='2000-01-01T00:00:00.000Z' WHERE run_id=?").run(run.id);
    // Worker B takes over with a fresh lease.
    expect(store.acquireLease(run.id, 'worker-b', 30)).toBe(true);
    // Worker A's stale commit must be rejected; today it commits anyway.
    await expect(app.advanceOneStep(run.id)).rejects.toThrow();
    store.close();
  });

  it('a late staged write from an abandoned attempt is not swept into the next commit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-defect-late-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros' });
    await app.advanceOneStep(run.id); // step 1 commits (del_1 preparation).
    // A failed parallel branch writes its provider message AFTER the commit
    // transaction ran (late completion). It remains staged=1.
    const delegate = store.delegates(run.id)[0]!;
    const session = store.activeSessionInfo(run.id, delegate.id, 'preparation')!;
    store.db
      .prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,staged,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('late-write', run.id, session.id, null, 0, 'assistant', 'late write from abandoned attempt', '{"role":"assistant","content":"late write from abandoned attempt"}', '{}', '{}', 1, new Date().toISOString());
    // Step 2 commits with an attempt-scoped sweep; the orphan (no attempt
    // link) must NOT be swept into the session history.
    await app.advanceOneStep(run.id);
    const history = store.activeSessionInfo(run.id, delegate.id, 'preparation')!.history;
    expect(history.some((message) => message.content === 'late write from abandoned attempt')).toBe(false);
    const orphan = store.db.prepare('SELECT staged FROM provider_messages WHERE id=?').get('late-write') as { staged: number };
    expect(orphan.staged).toBe(1);
    store.close();
  });
});
