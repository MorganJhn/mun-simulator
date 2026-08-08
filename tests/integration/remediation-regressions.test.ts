/**
 * Phase 0 remediation gate regression matrix (§12.3 of the Phase 0
 * remediation-gate spec).
 *
 * Replaces the frozen known-defect suite: every row of the matrix is now an
 * enforced invariant, not an expected failure.
 *
 * Covered groups:
 *  - §2/§12.1 recovery: stale control pointers converge to paused; a clean
 *    run recovers as pause_only; recovery never clears a live worker.
 *  - §3 attempt-scoped durability: a late staged write from an abandoned
 *    attempt is never folded into session history.
 *  - §4 commit-time fencing: lease takeover fences the stale worker; an open
 *    trace node at commit time fences the attempt; parallel direct advances
 *    single-win; the active-attempt pointer is authoritative for an
 *    attempt's whole flight.
 *  - §6 collision-safe identity: run-scoped uniqueness constraints fire and
 *    allow cross-run reuse.
 *  - §10/§E3 append-only spine: runtime events stay byte-identical across
 *    reopen; step_committed payload ranges stay zero (resolution_steps owns
 *    the authoritative range); SSE replay pages a backlog beyond the legacy
 *    2000-event cap without gaps; subscription listener disposal works.
 *  - §16 control plane: coordinator loops use distinct worker owners; manual
 *    step budget is consumed only by committed results; stop_now is cleared
 *    between attempts and never advances the run.
 *  - §17 export audience: exports default to operator_audit and are excluded
 *    from public listings.
 *  - §15 create-run reservation: reserved → completed/failed lifecycle with
 *    lease expiry and release semantics.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { RunCoordinator } from '../../packages/application/src/coordinator.js';
import { SimulationEngine } from '../../packages/engine/src/index.js';
import { DeterministicMockAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult, type TokenCountMethod } from '../../packages/providers/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

/** Provider that blocks every call until released (for mid-attempt mutation). */
class GatedProvider implements ProviderAdapter {
  readonly id = 'gated-mock';
  private gate: Promise<void> | null = null;
  private releaseGate: (() => void) | null = null;
  constructor(private readonly inner: ProviderAdapter) {}
  block(): void { const { promise, resolve } = Promise.withResolvers<void>(); this.gate = promise; this.releaseGate = resolve; }
  unblock(): void { const release = this.releaseGate; this.gate = null; this.releaseGate = null; release?.(); }
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> { if (this.gate) await this.gate; return this.inner.complete(input); }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return this.inner.countTokens(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

async function setup(gated = false) {
  const root = mkdtempSync(join(tmpdir(), 'mun-regression-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const inner = new GatedProvider(new DeterministicMockAdapter('happy_path'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'), undefined, gated ? { engineFactory: () => new SimulationEngine(store, inner) } : undefined);
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'regression' });
  return { store, app, run, provider: inner, dbPath: join(root, 'db.sqlite') };
}

/** Await the spine's step_attempt.started event (attempt is in flight). */
async function waitForActiveAttempt(app: HarnessApplication, runId: string): Promise<string> {
  const already = app.controlView(runId).activeAttemptId;
  if (already) return already;
  const { promise, resolve } = Promise.withResolvers<string>();
  const off = app.spine.subscribe((event) => {
    if (event.eventType === 'step_attempt.started' && event.runId === runId && event.stepAttemptId) resolve(event.stepAttemptId);
  });
  try {
    return await promise;
  } finally {
    off();
  }
}

function acquire(app: HarnessApplication, runId: string, owner: string, ttlMs = 30_000): number {
  const lease = app.leases.acquire({ runId, owner, ttlMs, now: new Date().toISOString() });
  if (!lease.ok) throw new Error('expected lease acquisition');
  return lease.epoch;
}

describe('remediation regressions (§12.3 matrix)', () => {
  it('pause does not compete for the worker lease and succeeds while a command holds it', async () => {
    const { store, app, run } = await setup();
    // A long-running command holds the lease, like run_to_pause does.
    const lease = app.leases.acquire({ runId: run.id, owner: 'long-running-command', ttlMs: 30_000, now: new Date().toISOString() });
    expect(lease.ok).toBe(true);
    // Pause is a control-plane write, not a worker action: it must not fail
    // with run_busy while another worker holds the lease.
    const result = await app.executeCommand(run.id, 'pause-command', 'pause');
    expect(result).toMatchObject({ status: 'paused' });
    expect(app.controlView(run.id).desiredState).toBe('paused');
    store.close();
  });

  it('a worker whose lease expired cannot commit after a takeover; the new owner can', async () => {
    const { store, app, run } = await setup();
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
    // Worker A's stale commit is rejected at the fencing gate; the attempt
    // is abandoned, the run is unchanged, and B continues (§4, §7.6).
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
    const { store, app, run } = await setup();
    await app.advanceOneStep(run.id); // step 1 commits (preparation).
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

  it('recovery converges a stale active-attempt pointer to paused (clear_stale_control)', async () => {
    const { store, app, run } = await setup();
    const decisions: string[] = [];
    const off = app.spine.subscribe((event) => {
      if (event.eventType === 'technical.recovery_completed') decisions.push(String((event.payload as { decision?: unknown }).decision));
    });
    // A control row pointing at an attempt that has already reached a
    // terminal state (the engine died between terminalization and the
    // pointer clear). The FK forbids a truly dangling pointer, so this is
    // the reachable stale-control case.
    const now = new Date().toISOString();
    store.insertAttempt('stale_attempt', run.id, null, 1, 'preparation', 'research_assignment', 'failed', 'dead-worker', 1, 1, null, now, now, '{}', null, 1);
    store.db.prepare("UPDATE run_control SET active_attempt_id='stale_attempt',desired_state='running',worker_owner='dead-worker',worker_epoch=1,lease_expires_at=NULL WHERE run_id=?").run(run.id);
    const runView = await app.resumeRun(run.id);
    off();
    expect(runView.status).toBe('paused');
    const control = app.controlView(run.id);
    expect(control.activeAttemptId).toBeNull();
    expect(control.desiredState).toBe('paused');
    expect(control.workerOwner).toBeNull();
    expect(decisions).toContain('clear_stale_control');
    store.close();
  });

  it('recovery on a clean paused run is pause_only with no abandonment', async () => {
    const { store, app, run } = await setup();
    const decisions: string[] = [];
    const abandoned: string[] = [];
    const off = app.spine.subscribe((event) => {
      if (event.eventType === 'technical.recovery_completed') decisions.push(String((event.payload as { decision?: unknown }).decision));
      if (event.eventType === 'step_attempt.abandoned') abandoned.push(event.eventType);
    });
    await app.resumeRun(run.id);
    off();
    expect(decisions).toContain('pause_only');
    expect(abandoned).toHaveLength(0);
    expect(app.getRun(run.id).status).toBe('paused');
    store.close();
  });

  it('two coordinator loops use distinct worker owners', async () => {
    const { store, app, run } = await setup();
    const owners: string[] = [];
    const off = app.spine.subscribe((event) => {
      if (event.eventType === 'technical.worker_acquired') owners.push(String((event.payload as { owner?: unknown }).owner));
    });
    await app.runToPause(run.id); // loop 1: boundary execution.
    await app.acceptControl('ctl-second-loop', run.id, 'play_next'); // loop 2: one step, budget 1.
    await app.coordinator.waitForIdle(run.id);
    off();
    // Each loop acquires with a fresh random owner (§16.2).
    expect(owners.length).toBeGreaterThanOrEqual(2);
    expect(new Set(owners).size).toBeGreaterThanOrEqual(2);
    store.close();
  });

  it('a fenced result consumes no manual step budget; a committed one does', async () => {
    const { store, app, run } = await setup();
    // Fenced: the attempt never commits, so budget stays at 1 and the run
    // pauses without decrementing.
    const fencedCoord = new RunCoordinator(store, app.control, app.leases, async () => ({ outcome: 'fenced', attemptId: '', retainedStepSeq: 0, retainedPhase: 'preparation' }));
    app.control.apply(run.id, 'play_next');
    fencedCoord.ensureRunning(run.id);
    await fencedCoord.waitForIdle(run.id);
    expect(app.controlView(run.id).remainingStepBudget).toBe(1);
    expect(app.controlView(run.id).desiredState).toBe('paused');
    // Committed: budget 1 is consumed, then the run pauses on budget 0.
    const commitCoord = new RunCoordinator(store, app.control, app.leases, async () => ({ outcome: 'committed', stepId: 'x', stepSeq: 2, retainedStepSeq: 1, retainedPhase: 'preparation' }));
    app.control.apply(run.id, 'play_next');
    commitCoord.ensureRunning(run.id);
    await commitCoord.waitForIdle(run.id);
    expect(app.controlView(run.id).remainingStepBudget).toBe(0);
    expect(app.controlView(run.id).desiredState).toBe('paused');
    store.close();
  });

  it('a cancelled result consumes no budget and stop_now is cleared between attempts', async () => {
    const { store, app, run } = await setup();
    let advanced = false;
    const coord = new RunCoordinator(store, app.control, app.leases, async (runId) => {
      // The active attempt observes stop_now mid-step and returns cancelled.
      if (!advanced) { advanced = true; app.control.update(runId, { stopRequested: true }); }
      return { outcome: 'cancelled', attemptId: '', retainedStepSeq: 0, retainedPhase: 'preparation' };
    });
    app.control.apply(run.id, 'play_next');
    coord.ensureRunning(run.id);
    await coord.waitForIdle(run.id);
    const view = app.controlView(run.id);
    expect(view.remainingStepBudget).toBe(1); // nothing committed → nothing consumed.
    expect(view.stopRequested).toBe(false); // §16.4: stop flag cleared on the checkpoint.
    expect(view.desiredState).toBe('paused');
    store.close();
  });

  it('a leftover stop_requested between attempts is cleared by the next loop without advancing', async () => {
    const { store, app, run } = await setup();
    await app.acceptControl('ctl-step-1', run.id, 'play_next');
    await app.coordinator.waitForIdle(run.id);
    expect(app.getRun(run.id).stepSeq).toBe(1);
    // Stop was requested while paused with no attempt in flight.
    app.control.update(run.id, { desiredState: 'running', stopRequested: true });
    app.coordinator.ensureRunning(run.id);
    await app.coordinator.waitForIdle(run.id);
    const view = app.controlView(run.id);
    expect(view.stopRequested).toBe(false);
    expect(view.desiredState).toBe('paused');
    expect(app.getRun(run.id).stepSeq).toBe(1); // nothing advanced.
    store.close();
  });

  it('an open trace node at commit time fences the attempt', async () => {
    const { store, app, run, provider } = await setup(true);
    const epoch = acquire(app, run.id, 'worker-a');
    provider.block();
    const advancing = app.advanceOneStep(run.id, { workerOwner: 'worker-a', workerEpoch: epoch }).then((value) => value, (error) => error);
    const active = await waitForActiveAttempt(app, run.id);
    // A node the engine does not know about stays 'running' at commit time.
    const activity = store.db.prepare('SELECT id FROM activities WHERE step_attempt_id=? LIMIT 1').get(active) as { id: string };
    const root = store.rootNodeId(activity.id)!;
    store.insertTraceNode(`tn_open_${active}`, run.id, activity.id, root, 99, 'provider_invocation', 'running', 'orphan', null, null, null, '{}', new Date().toISOString(), null);
    provider.unblock();
    const result = await advancing;
    expect(result).toMatchObject({ outcome: 'fenced' });
    expect(app.getRun(run.id).status).toBe('paused');
    expect(app.getRun(run.id).stepSeq).toBe(0);
    store.close();
  });

  it('the active-attempt pointer is set for the whole flight and cleared after commit', async () => {
    const { store, app, run, provider } = await setup(true);
    provider.block();
    const advancing = app.advanceOneStep(run.id).then((value) => value, (error) => error);
    const active = await waitForActiveAttempt(app, run.id);
    const attempt = store.attemptRow(run.id, active) as { worker_owner: string; worker_epoch: number; status: string };
    const control = app.controlView(run.id);
    expect(control.activeAttemptId).toBe(active);
    expect(attempt.worker_owner).toBe(control.workerOwner);
    expect(attempt.worker_epoch).toBe(control.workerEpoch);
    expect(attempt.status).toBe('running');
    provider.unblock();
    const result = await advancing;
    expect(result).toMatchObject({ outcome: 'committed' });
    expect(app.controlView(run.id).activeAttemptId).toBeNull();
    store.close();
  });

  it('parallel direct advances single-win', async () => {
    const { store, app, run } = await setup();
    const settled = await Promise.allSettled([app.advanceOneStep(run.id), app.advanceOneStep(run.id)]);
    const fulfilled = settled.filter((item) => item.status === 'fulfilled');
    const rejected = settled.filter((item) => item.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((fulfilled[0] as PromiseFulfilledResult<unknown>).value).toMatchObject({ outcome: 'committed' });
    const failure = (rejected[0] as PromiseRejectedResult).reason as Error & { code?: string };
    expect(['run_busy', 'run_worker_alive']).toContain(failure.code);
    store.close();
  });

  it('runtime events are append-only: byte-identical across reopen, ranges on resolution_steps', async () => {
    const { store, app, run, dbPath } = await setup();
    await app.advanceOneStep(run.id);
    const snapshot = store.db.prepare('SELECT stream_seq,event_type,authority,visibility,channel,committed_step_id,summary,payload_json,occurred_at FROM runtime_events WHERE run_id=? ORDER BY stream_seq').all(run.id);
    const step = store.db.prepare('SELECT id,first_stream_seq AS firstStreamSeq,last_stream_seq AS lastStreamSeq FROM resolution_steps WHERE run_id=? AND step_seq=1').get(run.id) as { id: string; firstStreamSeq: number | null; lastStreamSeq: number | null };
    // §E1: the step_committed payload is written once with zero ranges; the
    // authoritative range lives on resolution_steps (no post-append UPDATEs).
    const commitEvent = store.db.prepare("SELECT payload_json FROM runtime_events WHERE run_id=? AND event_type='proceeding.step_committed'").get(run.id) as { payload_json: string };
    const commitPayload = JSON.parse(commitEvent.payload_json) as { firstStreamSeq: number; lastStreamSeq: number };
    expect(commitPayload.firstStreamSeq).toBe(0);
    expect(commitPayload.lastStreamSeq).toBe(0);
    const range = store.db.prepare('SELECT COALESCE(MIN(stream_seq),0) AS firstSeq,COALESCE(MAX(stream_seq),0) AS lastSeq FROM runtime_events WHERE run_id=? AND committed_step_id=?').get(run.id, step.id) as { firstSeq: number; lastSeq: number };
    expect(range.firstSeq).toBe(step.firstStreamSeq);
    expect(range.lastSeq).toBe(step.lastStreamSeq);
    expect(step.lastStreamSeq!).toBeGreaterThanOrEqual(step.firstStreamSeq!);
    expect(range.firstSeq).toBeGreaterThan(0);
    store.close();
    // Reopen: every byte of every event row is unchanged.
    const reopened = new HarnessDatabase(dbPath);
    const after = reopened.db.prepare('SELECT stream_seq,event_type,authority,visibility,channel,committed_step_id,summary,payload_json,occurred_at FROM runtime_events WHERE run_id=? ORDER BY stream_seq').all(run.id);
    expect(after).toEqual(snapshot);
    reopened.close();
  });

  it('SSE replay pages a backlog beyond the legacy 2000-event cap without gaps', async () => {
    const { store, app, run } = await setup();
    app.spine.emitMany(Array.from({ length: 4500 }, (_, index) => ({ runId: run.id, eventType: 'technical.polled', authority: 'observational' as const, visibility: 'system' as const, channel: 'technical' as const, summary: 'poll', payload: { index } })));
    const expected = app.spine.latestSeq(run.id);
    expect(expected).toBeGreaterThan(2000);
    const server = buildServer(app);
    await server.listen({ host: '127.0.0.1', port: 0 });
    const port = (server.server.address() as { port: number }).port;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/runs/${run.id}/stream`, { signal: controller.signal });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let done = false;
      const ids: number[] = [];
      while (!done) {
        const { value, done: chunkDone } = await reader.read();
        if (chunkDone) { done = true; break; }
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const idLine = block.split('\n').find((line) => line.startsWith('id: '));
          if (idLine) ids.push(Number(idLine.slice(4)));
          boundary = buffer.indexOf('\n\n');
        }
        if (ids.length >= expected) break;
      }
      controller.abort();
      expect(ids.length).toBeGreaterThanOrEqual(expected);
      const unique = [...new Set(ids)].sort((a, b) => a - b);
      expect(unique).toEqual(Array.from({ length: expected }, (_, index) => index + 1));
    } finally {
      clearTimeout(timeout);
      await server.close();
    }
    store.close();
  });

  it('the v2 live replay covers the same backlog with deduplicated stream_seq ids', async () => {
    const { store, app, run } = await setup();
    app.spine.emitMany(Array.from({ length: 4500 }, (_, index) => ({ runId: run.id, eventType: 'activity.completed', authority: 'observational' as const, visibility: 'system' as const, channel: 'ambient' as const, summary: 'poll', payload: { activityType: 'research', index } })));
    const expected = app.spine.latestSeq(run.id);
    const server = buildServer(app);
    await server.listen({ host: '127.0.0.1', port: 0 });
    const port = (server.server.address() as { port: number }).port;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/v2/runs/${run.id}/live`, { signal: controller.signal });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let done = false;
      const ids: number[] = [];
      while (!done) {
        const { value, done: chunkDone } = await reader.read();
        if (chunkDone) { done = true; break; }
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const idLine = block.split('\n').find((line) => line.startsWith('id: '));
          if (idLine) ids.push(Number(idLine.slice(4)));
          boundary = buffer.indexOf('\n\n');
        }
        if (ids.length >= expected) break;
      }
      controller.abort();
      const unique = [...new Set(ids)].sort((a, b) => a - b);
      expect(unique).toEqual(Array.from({ length: expected }, (_, index) => index + 1));
    } finally {
      clearTimeout(timeout);
      await server.close();
    }
    store.close();
  });

  it('subscription listener disposal stops delivery', async () => {
    const { store, app, run } = await setup();
    const received: string[] = [];
    const off = app.spine.subscribe((event) => { received.push(event.eventType); });
    app.spine.emit({ runId: run.id, eventType: 'technical.probe', authority: 'observational', visibility: 'system', channel: 'technical', payload: {} });
    expect(received).toContain('technical.probe');
    const count = received.length;
    off();
    app.spine.emit({ runId: run.id, eventType: 'technical.probe', authority: 'observational', visibility: 'system', channel: 'technical', payload: {} });
    expect(received.length).toBe(count);
    store.close();
  });

  it('exports default to operator_audit and are excluded from public listings', async () => {
    const { store, app, run } = await setup();
    await app.advanceOneStep(run.id);
    app.createExports(run.id);
    const all = app.listExports(run.id) as Array<{ audience: string; path: string }>;
    expect(all.length).toBeGreaterThan(0);
    for (const row of all) expect(row.audience).toBe('operator_audit');
    expect(app.listExports(run.id, 'public')).toEqual([]);
    expect(app.listExports(run.id, 'operator_audit')).toHaveLength(all.length);
    const artifact = all[0]!.path;
    expect(app.readExport(run.id, artifact).length).toBeGreaterThan(0);
    store.close();
  });

  it('create-run reservation follows reserved → completed/failed with fenced lease semantics', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-reservation-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const now = () => new Date().toISOString();
    const acquired = store.reserveCreateRequest('req-1', 'hash-1', 'token-a', now(), 30_000);
    expect(acquired.acquired).toBe(true);
    if (!acquired.acquired) throw new Error('expected acquisition');
    const second = store.reserveCreateRequest('req-1', 'hash-2', 'token-b', now(), 30_000);
    expect(second.acquired).toBe(false); // already reserved.
    const reserved = store.getCreateRequest('req-1')!;
    expect(reserved.status).toBe('reserved');
    expect(reserved.leaseExpiresAt).not.toBeNull();
    expect(reserved.holderToken).toBe('token-a');
    expect(reserved.generation).toBe(0);
    // Only the current holder may complete.
    expect(store.completeCreateRequest({ ...acquired.lease, holderToken: 'stale-token' }, { ok: true })).toBe(false);
    expect(store.completeCreateRequest(acquired.lease, { ok: true })).toBe(true);
    const completed = store.getCreateRequest('req-1')!;
    expect(completed.status).toBe('completed');
    expect(completed.leaseExpiresAt).toBeNull();
    expect(completed.result).toEqual({ ok: true });
    // A completed reservation is never taken over.
    const takeover = store.takeOverExpiredCreateRequest('req-1', 'hash-1', 'token-a', 0, 'token-c', now(), 30_000);
    expect(takeover).toBeNull();
    // Failed reservations record the failure under the holder's fence.
    store.reserveCreateRequest('req-2', 'hash-2', 'token-d', now(), 30_000);
    expect(store.failCreateRequest({ commandId: 'req-2', requestHash: 'hash-2', holderToken: 'token-d', generation: 0, leaseExpiresAt: '' }, { message: 'boom' })).toBe(true);
    const failed = store.getCreateRequest('req-2')!;
    expect(failed.status).toBe('failed');
    expect(failed.failure).toEqual({ message: 'boom' });
    store.close();
  });

  it('an expired reservation is taken over by CAS and bumps the generation once', () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-takeover-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const past = new Date(Date.now() - 5_000).toISOString();
    // Seed an expired reservation directly (as a dead holder would leave it).
    store.reserveCreateRequest('req-x', 'hash-x', 'token-dead', past, 1);
    const observed = store.getCreateRequest('req-x')!;
    expect(observed.leaseExpiresAt).not.toBeNull();
    const winner = store.takeOverExpiredCreateRequest('req-x', 'hash-x', observed.holderToken, observed.generation, 'token-alive', new Date().toISOString(), 30_000);
    expect(winner).not.toBeNull();
    expect(winner!.generation).toBe(observed.generation + 1);
    // The loser's takeover (with the OLD observation) must fail.
    const loser = store.takeOverExpiredCreateRequest('req-x', 'hash-x', observed.holderToken, observed.generation, 'token-loser', new Date().toISOString(), 30_000);
    expect(loser).toBeNull();
    // The old holder cannot complete or fail the new holder's reservation.
    expect(store.completeCreateRequest({ commandId: 'req-x', requestHash: 'hash-x', holderToken: 'token-dead', generation: 0, leaseExpiresAt: past }, { id: 'run' })).toBe(false);
    expect(store.failCreateRequest({ commandId: 'req-x', requestHash: 'hash-x', holderToken: 'token-dead', generation: 0, leaseExpiresAt: past }, { message: 'stale' })).toBe(false);
    expect(store.getCreateRequest('req-x')!.status).toBe('reserved');
    // Renewal is fenced: only the current holder can extend the lease.
    expect(store.renewCreateRequestLease({ commandId: 'req-x', requestHash: 'hash-x', holderToken: 'token-dead', generation: 0, leaseExpiresAt: past }, new Date().toISOString(), 30_000)).toBeNull();
    const renewed = store.renewCreateRequestLease(winner!, new Date(Date.now() + 1_000).toISOString(), 30_000);
    expect(renewed).not.toBeNull();
    expect(renewed!.leaseExpiresAt > winner!.leaseExpiresAt).toBe(true);
    // The request hash survives the takeover (same-key different-body still conflicts).
    const hashConflict = store.takeOverExpiredCreateRequest('req-x', 'other-hash', renewed!.holderToken, renewed!.generation, 'token-x', new Date(Date.now() + 60_000).toISOString(), 30_000);
    expect(hashConflict).toBeNull();
    store.close();
  });

  it('uniqueness constraints are run-scoped and fire on duplicates', async () => {
    const { store, app, run } = await setup();
    const other = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'other-run' });
    const now = new Date().toISOString();
    // run_delegates: UNIQUE(run_id, roster_position).
    const delegate = store.db.prepare('INSERT INTO run_delegates(id,run_id,country,roster_position,speaking_count) VALUES(?,?,?,?,0)');
    delegate.run('dup_del_1', run.id, 'X', 0);
    expect(() => delegate.run('dup_del_2', run.id, 'Y', 0)).toThrow();
    delegate.run('dup_del_3', other.id, 'Y', 0); // same position, other run → allowed.
    // runtime_events: UNIQUE(run_id, stream_seq).
    const event = store.db.prepare("INSERT INTO runtime_events(id,run_id,stream_seq,event_type,authority,visibility,channel,payload_json,occurred_at) VALUES(?,?,?,?,?,?,?,?,?)");
    event.run('dup_ev_1', run.id, 99999, 'technical.probe', 'observational', 'system', 'technical', '{}', now);
    expect(() => event.run('dup_ev_2', run.id, 99999, 'technical.probe', 'observational', 'system', 'technical', '{}', now)).toThrow();
    event.run('dup_ev_3', other.id, 99999, 'technical.probe', 'observational', 'system', 'technical', '{}', now);
    // tool_calls: UNIQUE(invocation_id, provider_call_id) — a provider call
    // id is scoped to its invocation, never global to the run or the system.
    const delegateId = store.delegates(run.id)[0]!.id;
    const otherDelegate = store.delegates(other.id)[0]!.id;
    store.upsertInvocation('inv_dup_a', run.id, delegateId, 'research', 'validated', null, null, '{}', now);
    store.upsertInvocation('inv_dup_b', other.id, otherDelegate, 'research', 'validated', null, null, '{}', now);
    const call = store.db.prepare('INSERT INTO tool_calls(id,run_id,invocation_id,provider_call_id,name,arguments_json,result_json,status,idempotency_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
    call.run('dup_tc_1', run.id, 'inv_dup_a', 'call-dup', 'read_research_bank', '{}', '{}', 'completed', 'h1', now);
    expect(() => call.run('dup_tc_2', run.id, 'inv_dup_a', 'call-dup', 'read_research_bank', '{}', '{}', 'completed', 'h2', now)).toThrow();
    call.run('dup_tc_3', other.id, 'inv_dup_b', 'call-dup', 'read_research_bank', '{}', '{}', 'completed', 'h3', now);
    store.close();
  });
});
