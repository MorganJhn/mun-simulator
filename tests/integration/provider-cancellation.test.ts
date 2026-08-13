/**
 * Phase 2 (remediation directive §5): provider cancellation and absolute
 * deadlines.
 *
 * - a blocked provider call receives the abort when stop_now is requested
 *   and the control flow returns without waiting for the provider timeout;
 * - retry backoff is clamped to the absolute opportunity deadline and no
 *   request starts after the deadline;
 * - backoff sleeps are abortable and no next request starts after abort.
 */
import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { DeterministicMockAdapter, OpenCodeGoAdapter, type ProviderAdapter, type ProviderCallInput, type ProviderCallResult, type TokenCountMethod } from '../../packages/providers/src/index.js';
import { OpportunityDeadlineExceededError } from '../../packages/domain/src/cancellation.js';

/** Provider that holds every call until its input signal aborts. */
class SignalGatedProvider implements ProviderAdapter {
  readonly id = 'signal-gated';
  aborted = false;
  constructor(private readonly inner: ProviderAdapter) {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    await new Promise<void>((_resolve, reject) => {
      if (input.signal.aborted) { this.aborted = true; reject(new DOMException('The step attempt was aborted.', 'AbortError')); return; }
      input.signal.addEventListener('abort', () => { this.aborted = true; reject(new DOMException('The step attempt was aborted.', 'AbortError')); }, { once: true });
    });
    return this.inner.complete(input);
  }
  countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> { return this.inner.countTokens(input); }
  probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>> { return this.inner.probe(input); }
}

async function waitForActiveAttempt(app: HarnessApplication, runId: string): Promise<string> {
  for (let index = 0; index < 300; index += 1) {
    const active = app.controlView(runId).activeAttemptId;
    if (active) return active;
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));
  }
  throw new Error('No active attempt appeared.');
}

describe('provider cancellation and deadlines', () => {
  it('stop_now aborts a blocked provider call and cancels the attempt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-cancel-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const provider = new SignalGatedProvider(new DeterministicMockAdapter('happy_path'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { engineFactory: () => new SimulationEngine(store, provider) });
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'cancel' });
    const started = Date.now();
    app.applyControl(run.id, 'play_next');
    const active = await waitForActiveAttempt(app, run.id);
    app.applyControl(run.id, 'stop_now');
    await app.coordinator.waitForIdle(run.id);
    const elapsed = Date.now() - started;
    // The adapter received the abort.
    expect(provider.aborted).toBe(true);
    // The control request cycle did not wait for the provider timeout (120s).
    expect(elapsed).toBeLessThan(10_000);
    // No step committed; the attempt is cancelled.
    expect(app.getRun(run.id).stepSeq).toBe(0);
    const attempt = store.db.prepare('SELECT status FROM step_attempts WHERE id=?').get(active) as { status: string };
    expect(attempt.status).toBe('cancelled');
    expect(app.controlView(run.id)).toMatchObject({ stopRequested: false, desiredState: 'paused', activeAttemptId: null });
    store.close();
  });

  it('never starts a request after the absolute opportunity deadline', async () => {
    const startTimes: number[] = [];
    const requests: number[] = [];
    const server: Server = createServer((_request, response) => {
      startTimes.push(Date.now());
      requests.push(1);
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'retryable' }));
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address() as { port: number };
    try {
      const adapter = new OpenCodeGoAdapter('test-key', `http://127.0.0.1:${address.port}`, 'test-model');
      const deadlineAt = Date.now() + 300;
      const input: ProviderCallInput = {
        runSeed: 'deadline', delegateId: 'del_1', country: 'Test', reason: 'motion_intent', continuation: 0, opportunityId: 'deadline-opp',
        signal: new AbortController().signal, deadlineAt, perRequestTimeoutMs: 5000,
      };
      const started = Date.now();
      await expect(adapter.complete(input)).rejects.toBeInstanceOf(OpportunityDeadlineExceededError);
      const elapsed = Date.now() - started;
      // Total elapsed must not materially exceed the 300ms deadline.
      expect(elapsed).toBeLessThan(1500);
      expect(requests.length).toBeGreaterThan(0);
      // No request may have started after the deadline.
      for (const start of startTimes) expect(start).toBeLessThanOrEqual(deadlineAt + 25);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('aborts a retry backoff without starting the next request', async () => {
    let requests = 0;
    const server: Server = createServer((_request, response) => {
      requests += 1;
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'retryable' }));
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address() as { port: number };
    try {
      const adapter = new OpenCodeGoAdapter('test-key', `http://127.0.0.1:${address.port}`, 'test-model');
      const controller = new AbortController();
      const input: ProviderCallInput = {
        runSeed: 'backoff', delegateId: 'del_1', country: 'Test', reason: 'motion_intent', continuation: 0, opportunityId: 'backoff-opp',
        signal: controller.signal, deadlineAt: Date.now() + 5000, perRequestTimeoutMs: 5000,
      };
      const promise = adapter.complete(input);
      for (let index = 0; index < 200 && requests < 1; index += 1) await new Promise((resolveTick) => setTimeout(resolveTick, 10));
      expect(requests).toBe(1);
      // Abort during the retry backoff: the abort reason propagates.
      controller.abort(new Error('stop_now'));
      await expect(promise).rejects.toThrow('stop_now');
      await new Promise((resolveTick) => setTimeout(resolveTick, 60));
      expect(requests).toBe(1);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('times out a streaming response that sends only empty keep-alives', async () => {
    const server: Server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const keepAlive = setInterval(() => response.write(': keep-alive\n\n'), 50);
      response.on('close', () => clearInterval(keepAlive));
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address() as { port: number };
    try {
      const adapter = new OpenCodeGoAdapter('test-key', `http://127.0.0.1:${address.port}`, 'test-model');
      const started = Date.now();
      await expect(adapter.complete({
        runSeed: 'idle', delegateId: 'del_1', country: 'Test', reason: 'preparation_research', continuation: 0, opportunityId: 'idle-opp',
        signal: new AbortController().signal, deadlineAt: Date.now() + 5_000, perRequestTimeoutMs: 5_000, maxAttempts: 1, streamingIdleTimeoutMs: 50,
        onEvent: () => undefined,
      })).rejects.toThrow('Provider stream became idle.');
      expect(Date.now() - started).toBeLessThan(2_500);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
