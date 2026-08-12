/**
 * Addendum §11: cross-process live delivery.
 *
 * §11.1-§11.3 the durable event store is polled by each API process, so a
 * separate worker process's appends reach the API process's SSE clients;
 * §11.4 clients and server publication deduplicate by streamSeq;
 * §11.5.1-6 subscribe, write from another process, receive, restart from
 * Last-Event-ID, and verify no lost or duplicate event.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import type { NewRuntimeEvent } from '../../packages/domain/src/runtime-event.js';

const OPERATOR_TOKEN = 'cross-process-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-xproc-'));
  const dbPath = join(root, 'db.sqlite');
  // "API process": fast polling so the test does not wait long.
  const apiStore = new HarnessDatabase(dbPath);
  const apiApp = new HarnessApplication(apiStore, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 20 });
  const run = await apiApp.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'xproc' });
  const server = buildServer(apiApp);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const address = server.server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  return { root, dbPath, apiStore, apiApp, run, server, base };
}

/**
 * Read SSE blocks until `expected` runtime-event messages arrive.
 *
 * Each runtime event produces TWO blocks on the wire: a moment delta
 * (stream.moment_added/updated) and the named event block. §11.4 deduplication
 * is per (streamSeq, event name) — the test collects the NAMED event blocks
 * and skips moment deltas and the synthetic run.status_changed catch-up ping.
 */
async function readSse(base: string, runId: string, lastEventId: number, expected: number, timeoutMs = 10_000): Promise<Array<{ id: number; event: string; data: string }>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { accept: 'text/event-stream', authorization: `Bearer ${OPERATOR_TOKEN}` };
    if (lastEventId > 0) headers['last-event-id'] = String(lastEventId);
    const response = await fetch(`${base}/api/v2/runs/${runId}/live`, { headers, signal: controller.signal });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const seen: Array<{ id: number; event: string; data: string }> = [];
    while (seen.length < expected) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const idLine = block.split('\n').find((line) => line.startsWith('id: '));
        const eventLine = block.split('\n').find((line) => line.startsWith('event: '));
        const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
        const name = eventLine?.slice(7) ?? '';
        if (idLine && eventLine && !name.startsWith('stream.moment_') && name !== 'run.status_changed') {
          seen.push({ id: Number(idLine.slice(4)), event: name, data: dataLine?.slice(6) ?? '' });
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
    controller.abort();
    return seen;
  } finally {
    clearTimeout(timeout);
  }
}

function workerEvents(runId: string): NewRuntimeEvent[] {
  return [
    { runId, eventType: 'control.play_next_requested', authority: 'observational', visibility: 'system', channel: 'control', summary: 'worker tick 1', payload: { action: 'play_next', requestId: 'w1' } },
    { runId, eventType: 'control.play_next_requested', authority: 'observational', visibility: 'system', channel: 'control', summary: 'worker tick 2', payload: { action: 'play_next', requestId: 'w2' } },
    { runId, eventType: 'control.play_next_requested', authority: 'observational', visibility: 'system', channel: 'control', summary: 'worker tick 3', payload: { action: 'play_next', requestId: 'w3' } },
  ];
}

describe('cross-process live delivery (§11)', () => {
  it('a separate process writing events reaches the API process SSE clients exactly once', async () => {
    const { root, dbPath, apiStore, apiApp, run, server, base } = await setup();
    const tail = apiApp.spine.latestSeq(run.id);
    // "Worker process": its own HarnessApplication on the SAME sqlite file.
    const workerStore = new HarnessDatabase(dbPath);
    const workerApp = new HarnessApplication(workerStore, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
    try {
      // Worker appends WITHOUT the API process emitting anything itself.
      const events = workerApp.spine.emitMany(workerEvents(run.id));
      expect(events.length).toBe(3);
      const received = await readSse(base, run.id, tail, 3);
      expect(received.map((item) => item.id)).toEqual([tail + 1, tail + 2, tail + 3]);
      // §corrective F1: ONE live.update frame per sequence; the control
      // signal rides inside the envelope.
      const signals = received.flatMap((item) => (JSON.parse(item.data) as { signals: string[] }).signals);
      expect(signals.filter((name) => name === 'run.control_updated')).toHaveLength(3);
      // §11.4: no duplicates — the ids are the exact stream seqs, once each.
      expect(new Set(received.map((item) => item.id)).size).toBe(3);
    } finally {
      workerApp.pollingPublisher.stop();
      workerStore.close();
      await server.close();
      apiApp.pollingPublisher.stop();
      apiStore.close();
    }
  });

  it('a restarted API process resumes from Last-Event-ID without loss or duplication', async () => {
    const { root, dbPath, apiStore, apiApp, run, server, base } = await setup();
    const tail = apiApp.spine.latestSeq(run.id);
    const workerStore = new HarnessDatabase(dbPath);
    const workerApp = new HarnessApplication(workerStore, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
    try {
      workerApp.spine.emitMany(workerEvents(run.id));
      // First connection receives events tail+1..tail+3.
      const first = await readSse(base, run.id, tail, 3);
      expect(first.map((item) => item.id)).toEqual([tail + 1, tail + 2, tail + 3]);
      // "Restart the API process": stop the server and its poller, boot a
      // fresh app + server on the same db.
      await server.close();
      apiApp.pollingPublisher.stop();
      apiStore.close();
      const restartedStore = new HarnessDatabase(dbPath);
      const restartedApp = new HarnessApplication(restartedStore, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 20 });
      const restartedServer = buildServer(restartedApp);
      await restartedServer.listen({ host: '127.0.0.1', port: 0 });
      const restartedBase = `http://127.0.0.1:${(restartedServer.server.address() as { port: number }).port}`;
      // Worker writes more events AFTER the restart.
      workerApp.spine.emitMany([
        { runId: run.id, eventType: 'control.play_next_requested', authority: 'observational', visibility: 'system', channel: 'control', summary: 'worker tick 4', payload: { action: 'play_next', requestId: 'w4' } },
        { runId: run.id, eventType: 'control.play_next_requested', authority: 'observational', visibility: 'system', channel: 'control', summary: 'worker tick 5', payload: { action: 'play_next', requestId: 'w5' } },
      ]);
      // Reconnect from Last-Event-ID: must get exactly the post-restart
      // events (tail+4, tail+5) — never a replay of tail+1..tail+3, never a dup.
      const resumed = await readSse(restartedBase, run.id, tail + 3, 2);
      expect(resumed.map((item) => item.id)).toEqual([tail + 4, tail + 5]);
      // No lost or duplicate events across the whole session.
      const all = [...first, ...resumed].map((item) => item.id);
      expect(all).toEqual(Array.from({ length: all.length }, (_, index) => tail + 1 + index));
      await restartedServer.close();
      restartedApp.pollingPublisher.stop();
      restartedStore.close();
    } finally {
      workerApp.pollingPublisher.stop();
      workerStore.close();
    }
  });

  it('the durable store remains authoritative: events are persisted before publication', async () => {
    const { root, dbPath, apiStore, apiApp, run, server, base } = await setup();
    const tail = apiApp.spine.latestSeq(run.id);
    const workerStore = new HarnessDatabase(dbPath);
    const workerApp = new HarnessApplication(workerStore, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
    try {
      const events = workerApp.spine.emitMany(workerEvents(run.id));
      const received = await readSse(base, run.id, tail, 3);
      // The events are durable in the shared DB (both processes see them).
      const stored = apiApp.store.db.prepare('SELECT id,stream_seq FROM runtime_events WHERE run_id=?').all(run.id) as Array<{ id: string; stream_seq: number }>;
      expect(stored.some((row) => row.id === events[0]!.id)).toBe(true);
      // Publication envelopes carry the same stream seqs as the store rows.
      expect(received.map((item) => item.id)).toEqual(stored.filter((row) => row.stream_seq > tail).map((row) => row.stream_seq));
    } finally {
      workerApp.pollingPublisher.stop();
      workerStore.close();
      await server.close();
      apiApp.pollingPublisher.stop();
      apiStore.close();
    }
  });
});
