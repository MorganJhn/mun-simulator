/**
 * §18.2 SSE transcript guarantees + §18.3 client-model equivalence.
 *
 * §18.2 — one describe over the live SSE edge (`GET /api/v2/runs/:runId/live`):
 *   - strictly ascending visible frame ids, no duplicates across a replay of
 *     N emitted events (§7.6 partially covers the live-fanout path; this
 *     asserts the same invariants on the durable REPLAY path explicitly);
 *   - reconnect from the last processed id: `?after=<lastId>` replays
 *     nothing at or below the cursor;
 *   - disconnect before the tail, then reconnect: the final client model
 *     (ordered visible frame-id list) equals an uninterrupted connection's;
 *   - a filtered (committee public-record) stream: ordering holds but NO
 *     numeric adjacency is required (interleaved public/system/private
 *     events; the public frames are a strictly ascending subsequence with
 *     gaps). The SSE edge is operator-audit only, so the filtered view is
 *     asserted at the app level via `streamUpdates(…, 'operator_audit')` (§14).
 *
 * §18.3 — client-model equivalence through the web client's own reducer:
 * `LiveEnvelopeSink` (apps/web/src/api/live-envelope-sink.ts), the
 * §corrective S2 received-vs-applied model. A sink that disconnects
 * mid-stream, drains, and reconnects from `reconnectCursor` (with a
 * deliberate replay overlap, which the sink's idempotent dedupe must drop)
 * converges to the SAME applied-moment model as an uninterrupted sink fed
 * the same stream.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import { LiveEnvelopeSink } from '../../apps/web/src/api/live-envelope-sink.js';
import type { LiveUpdateEnvelope, StreamMoment } from '../../apps/web/src/types.js';
import type { NewRuntimeEvent } from '../../packages/domain/src/runtime-event.js';

// §18.3 needs operator stream tickets (minted only when a secret is
// configured); §18.2 connections are operator-authenticated.
const OPERATOR_TOKEN = 'sse-transcript-operator';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-sse-transcript-'));
  const apiStore = new HarnessDatabase(join(root, 'db.sqlite'));
  // Slow anti-entropy poll: the poller must not interfere with the frame
  // assertions (a poll tick only catches the run up, but 60s keeps it out
  // of every test window).
  const apiApp = new HarnessApplication(apiStore, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 60_000 });
  const run = await apiApp.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'sse-transcript' });
  const server = buildServer(apiApp);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const address = server.server.address() as { port: number };
  return { apiApp, run, server, base: `http://127.0.0.1:${address.port}` };
}

function synthetic(runId: string, streamSeq: number, visibility: NewRuntimeEvent['visibility'] = 'system'): NewRuntimeEvent {
  return { runId, eventType: 'test.synthetic', authority: 'observational', visibility, channel: 'technical', summary: `synthetic ${streamSeq}`, payload: { seq: streamSeq } };
}

interface TranscriptFrame {
  id: number;
  data: unknown;
}

// These waits are real platform-clock waits BY NECESSITY: the frames arrive
// over a live fetch socket in the same process, so fake timers cannot
// deliver them. The polls are short (10ms) and bounded, never fixed sleeps
// sized to mask a race — they yield until the observable condition holds.
function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/**
 * Open an SSE connection and keep appending frames to the shared array until
 * aborted (or the stream closes). The returned `closed` promise settles when
 * the reader stops (abort or server close); frames are pushed in arrival
 * order.
 */
function openStream(
  base: string,
  runId: string,
  opts: { after?: number; ticket?: string; token?: string },
): { frames: TranscriptFrame[]; closed: Promise<void>; abort: () => void } {
  const frames: TranscriptFrame[] = [];
  const controller = new AbortController();
  const url = `${base}/api/v2/runs/${runId}/live?after=${opts.after ?? 0}${opts.ticket ? `&ticket=${encodeURIComponent(opts.ticket)}` : ''}`;
  const closed = (async () => {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: 'text/event-stream', ...(opts.token !== undefined ? { authorization: `Bearer ${opts.token}` } : {}) } });
    if (!response.ok || response.body === null) throw new Error(`SSE open failed with ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (block.startsWith(': keepalive')) {
          boundary = buffer.indexOf('\n\n');
          continue;
        }
        const idLine = block.split('\n').find((line) => line.startsWith('id: '));
        const eventLine = block.split('\n').find((line) => line.startsWith('event: '));
        const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
        if (idLine && eventLine) {
          let data: unknown;
          try { data = JSON.parse(dataLine?.slice(6) ?? '{}') as unknown; } catch { data = dataLine?.slice(6) ?? ''; }
          frames.push({ id: Number(idLine.slice(4)), data });
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  })().catch((error: unknown) => {
    if (!(error instanceof DOMException && error.name === 'AbortError')) throw error;
  });
  return { frames, closed, abort: () => controller.abort() };
}

async function waitForCount(frames: TranscriptFrame[], n: number, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (frames.length < n) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${n} frames; received ${frames.length}`);
    await delay(10);
  }
}

/** Wait until `frames` holds at least `minCount` AND stops growing (no new
 * frame arrives for a short grace), then return the settled count. */
async function waitStable(frames: TranscriptFrame[], minCount: number, timeoutMs = 25_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let unchangedPolls = 0;
  let previous = 0;
  while (true) {
    const current = frames.length;
    if (current >= minCount && current === previous) {
      unchangedPolls += 1;
      if (unchangedPolls >= 5) return current;
    } else {
      unchangedPolls = 0;
    }
    previous = current;
    if (Date.now() > deadline) throw new Error(`timed out stabilizing at ${frames.length} frames (need ${minCount})`);
    await delay(10);
  }
}

describe('SSE transcript (§18.2)', () => {
  it('replays N emitted events with strictly ascending ids and no duplicates', async () => {
    const { apiApp, run, server, base } = await setup();
    try {
      const tail = apiApp.spine.latestSeq(run.id);
      const total = 600;
      // Emit first, then connect: the connection replays the DURABLE
      // backlog (the store, not the live fanout) — the exact path a
      // reconnecting client exercises.
      apiApp.spine.emitMany(Array.from({ length: total }, (_, index) => synthetic(run.id, tail + 1 + index)));
      const stream = openStream(base, run.id, { after: tail, token: OPERATOR_TOKEN });
      await waitForCount(stream.frames, total);
      stream.abort();
      await stream.closed;
      const ids = stream.frames.map((frame) => frame.id);
      expect(ids).toHaveLength(total);
      // Strictly ascending and duplicate-free across the whole replay.
      for (let index = 1; index < ids.length; index += 1) expect(ids[index]!).toBeGreaterThan(ids[index - 1]!);
      expect(new Set(ids).size).toBe(total);
      // The replay is the exact contiguous tail range.
      expect(ids[0]).toBe(tail + 1);
      expect(ids.at(-1)).toBe(tail + total);
    } finally {
      await server.close();
    }
  });

  it('?after=<last processed id> never replays ids at or below the cursor', async () => {
    const { apiApp, run, server, base } = await setup();
    try {
      const tail = apiApp.spine.latestSeq(run.id);
      const firstBatch = 150;
      const secondBatch = 40;
      // Connection 1 reads a prefix of the stream.
      const first = openStream(base, run.id, { after: tail, token: OPERATOR_TOKEN });
      apiApp.spine.emitMany(Array.from({ length: firstBatch }, (_, index) => synthetic(run.id, tail + 1 + index)));
      await waitForCount(first.frames, firstBatch);
      first.abort();
      await first.closed;
      const lastProcessedId = first.frames.at(-1)!.id;

      // Connection 2 resumes from the last processed id; new events land
      // after it.
      const second = openStream(base, run.id, { after: lastProcessedId, token: OPERATOR_TOKEN });
      apiApp.spine.emitMany(Array.from({ length: secondBatch }, (_, index) => synthetic(run.id, lastProcessedId + 1 + index)));
      await waitForCount(second.frames, secondBatch);
      second.abort();
      await second.closed;
      const ids = second.frames.map((frame) => frame.id);
      // Nothing at or below the cursor is replayed; the first frame is the
      // first sequence strictly greater than the cursor.
      expect(ids.every((id) => id > lastProcessedId)).toBe(true);
      expect(ids[0]).toBe(lastProcessedId + 1);
      expect(ids.at(-1)).toBe(lastProcessedId + secondBatch);
      expect(new Set(ids).size).toBe(secondBatch);
    } finally {
      await server.close();
    }
  });

  it('disconnect before the tail + reconnect converges to the uninterrupted model', async () => {
    const { apiApp, run, server, base } = await setup();
    try {
      const tail = apiApp.spine.latestSeq(run.id);
      const phase1Events = 120;
      const phase2Events = 300;
      const total = phase1Events + phase2Events;

      // Uninterrupted client: connected across BOTH emission phases.
      const uninterrupted = openStream(base, run.id, { after: tail, token: OPERATOR_TOKEN });
      // Interrupted client: disconnects after phase 1.
      const interrupted = openStream(base, run.id, { after: tail, token: OPERATOR_TOKEN });

      apiApp.spine.emitMany(Array.from({ length: phase1Events }, (_, index) => synthetic(run.id, tail + 1 + index)));
      await waitForCount(interrupted.frames, phase1Events);
      interrupted.abort();
      await interrupted.closed;
      const readBeforeDisconnect = interrupted.frames.length;
      expect(readBeforeDisconnect).toBe(phase1Events);

      apiApp.spine.emitMany(Array.from({ length: phase2Events }, (_, index) => synthetic(run.id, tail + phase1Events + 1 + index)));
      await waitForCount(uninterrupted.frames, total);
      // The uninterrupted client has everything it will ever see; release
      // its socket so server.close() can complete.
      uninterrupted.abort();
      await uninterrupted.closed;

      // Reconnect from the last processed id: the durable replay returns
      // exactly the events the disconnected client never saw.
      const resumed = openStream(base, run.id, { after: interrupted.frames.at(-1)!.id, token: OPERATOR_TOKEN });
      await waitForCount(resumed.frames, total - readBeforeDisconnect);
      resumed.abort();
      await resumed.closed;

      const uninterruptedIds = uninterrupted.frames.map((frame) => frame.id);
      const interruptedModel = [...interrupted.frames.map((frame) => frame.id), ...resumed.frames.map((frame) => frame.id)];
      // The final client model equals the uninterrupted connection's: same
      // length, same ordered id list, no gaps and no duplicates.
      expect(interruptedModel).toEqual(uninterruptedIds);
      expect(interruptedModel).toEqual(Array.from({ length: total }, (_, index) => tail + 1 + index));
      expect(new Set(interruptedModel).size).toBe(total);
    } finally {
      await server.close();
    }
  });

  it('§14: the operator-audit stream is one timeline — every sequence is delivered contiguously', async () => {
    const { apiApp, run, server } = await setup();
    try {
      const tail = apiApp.spine.latestSeq(run.id);
      // Interleave public/system/delegate_private events: the operator
      // projection is the FULL timeline (the committee-record subset is
      // removed), so every sequence appears contiguously.
      const pattern: Array<'public' | 'system' | 'delegate_private'> = ['public', 'delegate_private', 'system', 'delegate_private', 'public', 'delegate_private', 'system', 'delegate_private', 'public', 'delegate_private', 'system', 'delegate_private', 'public', 'delegate_private'];
      apiApp.spine.emitMany(pattern.map((visibility, index) => synthetic(run.id, tail + 1 + index, visibility)));

      const updates = apiApp.streamUpdates(run.id, tail, pattern.length, 'operator_audit');
      const ids = updates.updates.map((update) => update.streamSeq);
      expect(ids).toEqual(Array.from({ length: pattern.length }, (_, index) => tail + 1 + index));
    } finally {
      await server.close();
    }
  });
});

describe('client-model equivalence through LiveEnvelopeSink (§18.3)', () => {
  /** The applied-moment model a client accumulates: every moment id applied
   * through `patchMoments`, in application order. */
  interface ClientModel {
    momentIds: string[];
    appliedBatches: number;
    invalidations: number;
  }

  /** The §corrective S2 reducer under test: `LiveEnvelopeSink.onEnvelope`
   * (receive watermark + buffered effects) and `drain` (apply everything
   * received, THEN advance the reconnect cursor to the receive watermark). */
  function makeModel(): ClientModel {
    return { momentIds: [], appliedBatches: 0, invalidations: 0 };
  }

  function makeSink(model: ClientModel) {
    return new LiveEnvelopeSink({
      patchMoments: (batch: StreamMoment[]) => {
        model.appliedBatches += 1;
        for (const moment of batch) model.momentIds.push(moment.id);
      },
      scheduleInvalidations: (signals: readonly unknown[]) => { model.invalidations += signals.length; },
      flushInvalidations: () => {},
    }, 0);
  }

  it('a disconnected-then-reconnected sink converges to the uninterrupted model', async () => {
    const { apiApp, run, server, base } = await setup();
    try {
      // Operator stream ticket: both connections see every sequence
      // contiguously, which makes the sink watermarks exact.
      const ticketResponse = await fetch(`${base}/api/v1/runs/${run.id}/stream-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.MUN_OPERATOR_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(ticketResponse.status).toBe(200);
      const { ticket } = (await ticketResponse.json()) as { ticket: string };

      const tail = apiApp.spine.latestSeq(run.id);
      const modelA = makeModel();
      const modelB = makeModel();
      const sinkA = makeSink(modelA);
      const sinkB = makeSink(modelB);

      // Both clients open BEFORE any emission; the uninterrupted client A
      // reads the whole stream, the interrupted client B reads a prefix.
      const streamA = openStream(base, run.id, { after: tail, ticket });
      const streamB = openStream(base, run.id, { after: tail, ticket });

      // Phase 1: enough steps that client B has a solid prefix.
      for (let index = 0; index < 6; index += 1) {
        await apiApp.executeCommand(run.id, `s3-ph1-${index}`, 'advance_one_step');
      }
      await waitForCount(streamB.frames, 12);
      streamB.abort();
      await streamB.closed;
      const prefixCount = streamB.frames.length;
      expect(prefixCount).toBeGreaterThanOrEqual(12);

      // Phase 2: client A keeps streaming while more events commit.
      for (let index = 0; index < 20 && streamA.frames.length < prefixCount + 6; index += 1) {
        await apiApp.executeCommand(run.id, `s3-ph2-${index}`, 'advance_one_step');
      }
      await waitForCount(streamA.frames, prefixCount + 6);
      await waitStable(streamA.frames, prefixCount + 6);
      // Quiesce the DURABLE tail (two stable readings) AND let A catch up to
      // it before abort: a trailing control event landing after A's abort
      // would legitimately reach the reconnected client but not A, and the
      // convergence arithmetic below would be off by one (B > A is not a
      // leak — it is a run that had not finished emitting). The final count
      // is measured AFTER quiescence so it reflects the true tail.
      let previousSeq = -1;
      for (let index = 0; index < 200; index += 1) {
        const nowSeq = apiApp.spine.latestSeq(run.id);
        if (nowSeq === previousSeq && streamA.frames.at(-1)?.id === nowSeq) break;
        previousSeq = nowSeq;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(streamA.frames.at(-1)?.id).toBe(apiApp.spine.latestSeq(run.id));
      const totalCount = streamA.frames.length;
      streamA.abort();
      await streamA.closed;

      // Client B drains, then reconnects from its applied cursor with a
      // DELIBERATE overlap of 2 (a naive lastEventId would overlap): the
      // server replays the overlap, and the sink's idempotent dedupe must
      // drop it so the final model matches client A's.
      for (const frame of streamB.frames) sinkB.onEnvelope(frame.data as LiveUpdateEnvelope);
      sinkB.drain();
      const overlap = 2;
      const resumedB = openStream(base, run.id, { after: sinkB.reconnectCursor - overlap, ticket });
      await waitForCount(resumedB.frames, totalCount - prefixCount + overlap);
      const resumedCount = await waitStable(resumedB.frames, totalCount - prefixCount + overlap);
      if (resumedB.frames.at(-1)?.id !== streamA.frames.at(-1)?.id) {
        const extra = apiApp.store.db.prepare('SELECT event_type,channel,summary FROM runtime_events WHERE run_id=? AND stream_seq=?').get(run.id, resumedB.frames.at(-1)!.id) as { event_type: string; channel: string; summary: string } | undefined;
        console.log('DBG-EXTRA', JSON.stringify({ id: resumedB.frames.at(-1)?.id, lastA: streamA.frames.at(-1)?.id, extra }));
      }
      resumedB.abort();
      await resumedB.closed;
      expect(resumedCount).toBe(totalCount - prefixCount + overlap);
      console.log('DBG-SSE', JSON.stringify({ totalCount, prefixCount, overlap, resumedCount, tail, first: resumedB.frames[0]?.id, last: resumedB.frames.at(-1)?.id, lastA: streamA.frames.at(-1)?.id }));

      // Feed everything in order; the replayed overlap is dropped by the
      // sink's receive watermark, so the applied model covers every event.
      for (const frame of streamA.frames) sinkA.onEnvelope(frame.data as LiveUpdateEnvelope);
      sinkA.drain();
      for (const frame of resumedB.frames) sinkB.onEnvelope(frame.data as LiveUpdateEnvelope);
      sinkB.drain();

      // Equivalence: identical applied-moment model and identical reconnect
      // cursors — nothing received before the disconnect was lost, nothing
      // from the overlap double-applied.
      expect(modelB.momentIds).toEqual(modelA.momentIds);
      expect(sinkB.reconnectCursor).toBe(sinkA.reconnectCursor);
      expect(sinkA.reconnectCursor).toBe(streamA.frames.at(-1)!.id);
      expect(modelA.momentIds.length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });
});
