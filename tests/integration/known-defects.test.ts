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
  it('pause does not compete for the worker lease and can interrupt a running command', async () => {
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

  it('a worker whose lease expired cannot commit after a takeover', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-defect-lease-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros' });
    // Worker A acquires a short run_control lease (epoch 1).
    const first = app.leases.acquire({ runId: run.id, owner: 'worker-a', ttlMs: 1000, now: new Date().toISOString() });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected acquisition');
    // The lease expires while A is still doing provider work.
    store.db.prepare("UPDATE run_control SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE run_id=?").run(run.id);
    // Worker B takes over with a fresh lease (epoch 2).
    const takeover = app.leases.acquire({ runId: run.id, owner: 'worker-b', ttlMs: 30_000, now: new Date().toISOString() });
    expect(takeover.ok).toBe(true);
    if (!takeover.ok) throw new Error('expected takeover');
    // Worker A's stale commit is rejected at the fencing check; the attempt
    // is abandoned, the run is unchanged, and B continues (§4.1, §7.6).
    const result = await app.advanceOneStep(run.id, { workerOwner: 'worker-a', workerEpoch: first.epoch });
    expect(result).toMatchObject({ outcome: 'fenced', retainedStepSeq: 0, retainedPhase: 'preparation' });
    expect(app.getRun(run.id).status).toBe('paused');
    const attempts = store.db.prepare('SELECT status FROM step_attempts WHERE run_id=? ORDER BY started_at DESC LIMIT 1').get(run.id) as { status: string };
    expect(attempts.status).toBe('abandoned');
    // The current owner (B) can still commit.
    const second = await app.advanceOneStep(run.id, { workerOwner: 'worker-b', workerEpoch: takeover.epoch });
    expect(second).toMatchObject({ outcome: 'committed' });
    store.close();
  });

  it('a late staged write from an abandoned attempt is not swept into the next commit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-defect-late-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros' });
    await app.advanceOneStep(run.id); // step 1 commits (del_1 preparation).
    // A failed parallel branch writes its provider message AFTER the commit
    // transaction ran (late completion). It remains record_state='staged'.
    const delegate = store.delegates(run.id)[0]!;
    const session = store.activeSessionInfo(run.id, delegate.id, 'preparation')!;
    store.db
      .prepare("INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run('late-write', run.id, session.id, null, 0, 'assistant', 'late write from abandoned attempt', '{"role":"assistant","content":"late write from abandoned attempt"}', '{}', '{}', 'staged', new Date().toISOString());
    // Step 2 commits with an attempt-scoped sweep; the orphan (no attempt
    // link) must NOT be swept into the session history.
    await app.advanceOneStep(run.id);
    const history = store.activeSessionInfo(run.id, delegate.id, 'preparation')!.history;
    expect(history.some((message) => message.content === 'late write from abandoned attempt')).toBe(false);
    const orphan = store.db.prepare("SELECT record_state AS recordState FROM provider_messages WHERE id=?").get('late-write') as { recordState: string };
    expect(orphan.recordState).toBe('staged');
    store.close();
  });
});
