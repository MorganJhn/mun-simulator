/**
 * Live SSE hardening (§7.3-§7.6 of the overnight implementation plan).
 *
 * - §7.3: a client cursor beyond the durable tail is rejected with an
 *   explicit 409 stream_cursor_ahead (never silently clamped).
 * - §7.4: the per-connection reorder buffer is bounded; overflow closes
 *   the connection so the client reconnects from its last emitted id.
 * - §7.5: keepalive comment frames are emitted on quiet connections.
 * - §7.6: a large contiguous backlog replays in order, exactly once, and
 *   the frames are written with backpressure awareness.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import type { NewRuntimeEvent } from '../../packages/domain/src/runtime-event.js';

const OPERATOR_TOKEN = 'live-sse-hardening-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-sse-hard-'));
  const apiStore = new HarnessDatabase(join(root, 'db.sqlite'));
  // Default poll interval (150ms): a 0 interval would busy-loop the event
  // loop and starve the SSE handler in-process.
  // Slow anti-entropy poll: a 150ms poller re-running projector syncTo
  // during an emit storm turns the test into O(n^2) projection work.
  const apiApp = new HarnessApplication(apiStore, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 60_000 });
  const run = await apiApp.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'sse-hard' });
  const server = buildServer(apiApp);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const address = server.server.address() as { port: number };
  return { apiApp, run, server, base: `http://127.0.0.1:${address.port}` };
}

function synthetic(runId: string, streamSeq: number): NewRuntimeEvent {
  return { runId, eventType: 'test.synthetic', authority: 'observational', visibility: 'system', channel: 'technical', summary: `synthetic ${streamSeq}`, payload: { seq: streamSeq } };
}

interface SseResult {
  frames: Array<{ id: number; event: string; data: string }>;
  comments: string[];
  closed: boolean;
}

/**
 * Read SSE blocks until `until` returns true (then abort) or the server
 * closes the connection or the timeout fires.
 */
async function readSse(
  base: string,
  runId: string,
  opts: { lastEventId?: number; after?: number; until: (state: SseResult) => boolean; timeoutMs?: number },
): Promise<SseResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000);
  const headers: Record<string, string> = { accept: 'text/event-stream', authorization: `Bearer ${OPERATOR_TOKEN}` };
  if (opts.lastEventId !== undefined) headers['last-event-id'] = String(opts.lastEventId);
  let url = `${base}/api/v2/runs/${runId}/live`;
  if (opts.after !== undefined) url += `?after=${opts.after}`;
  const state: SseResult = { frames: [], comments: [], closed: false };
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        state.closed = true;
        return state;
      }
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (block === ': keepalive') {
          state.comments.push(block);
        } else {
          const idLine = block.split('\n').find((line) => line.startsWith('id: '));
          const eventLine = block.split('\n').find((line) => line.startsWith('event: '));
          const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
          if (idLine && eventLine) {
            state.frames.push({ id: Number(idLine.slice(4)), event: eventLine.slice(7), data: dataLine?.slice(6) ?? '' });
          }
        }
        if (opts.until(state)) {
          controller.abort();
          return state;
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'AbortError')) throw error;
    return state;
  } finally {
    clearTimeout(timeout);
  }
}

describe('live SSE hardening (§7.3-§7.6)', () => {
  it('§7.3 rejects a future ?after= cursor with 409 stream_cursor_ahead before hijacking', async () => {
    const { apiApp, run, server, base } = await setup();
    try {
      const tail = apiApp.spine.latestSeq(run.id);
      const response = await fetch(`${base}/api/v2/runs/${run.id}/live?after=${tail + 5}`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } });
      expect(response.status).toBe(409);
      const body = (await response.json()) as { error: { code: string; details: { requested: number; latest: number } } };
      expect(body.error.code).toBe('stream_cursor_ahead');
      expect(body.error.details).toEqual({ requested: tail + 5, latest: tail });
    } finally {
      await server.close();
    }
  });

  it('§7.3 rejects a future Last-Event-ID cursor the same way', async () => {
    const { apiApp, run, server, base } = await setup();
    try {
      const tail = apiApp.spine.latestSeq(run.id);
      const response = await fetch(`${base}/api/v2/runs/${run.id}/live`, { headers: { 'last-event-id': String(tail + 3), authorization: `Bearer ${OPERATOR_TOKEN}` } });
      expect(response.status).toBe(409);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('stream_cursor_ahead');
    } finally {
      await server.close();
    }
  });

  it('§7.3 accepts a cursor exactly at the durable tail', async () => {
    const { apiApp, run, server, base } = await setup();
    try {
      const tail = apiApp.spine.latestSeq(run.id);
      const response = await fetch(`${base}/api/v2/runs/${run.id}/live?after=${tail}`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } });
      expect(response.status).toBe(200);
      await response.body!.cancel();
    } finally {
      await server.close();
    }
  });

  it('§7.5 emits a keepalive comment frame on a quiet connection', async () => {
    const { apiApp, run, server, base } = await setup();
    try {
      const tail = apiApp.spine.latestSeq(run.id);
      const result = await readSse(base, run.id, {
        after: tail,
        timeoutMs: 25_000,
        until: (state) => state.comments.length > 0,
      });
      expect(result.comments).toEqual([': keepalive']);
    } finally {
      await server.close();
    }
  });

  it('§7.4 with a durable gap, later events are buffered and never emitted past the gap', async () => {
    const { apiApp, run, server, base } = await setup();
    try {
      const tail = apiApp.spine.latestSeq(run.id);
      // Plant a durable event far ahead of the client cursor so streamSeq
      // 2..N never exist. The delivery gate (RuntimeEventService
      // published high-water) refuses to fan across the missing lower
      // history, and the connection's reorder buffer holds every
      // out-of-order arrival — no frame may ever carry an id past the gap.
      const gapHead = 201;
      apiApp.store.db.prepare(
        'INSERT INTO runtime_events(id,run_id,stream_seq,event_type,authority,visibility,channel,summary,payload_json,occurred_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      ).run(`gap-${run.id}`, run.id, gapHead, 'test.synthetic', 'observational', 'system', 'technical', 'gap head', '{}', new Date().toISOString());
      apiApp.store.db.prepare('UPDATE run_stream_sequences SET next_stream_seq=? WHERE run_id=?').run(gapHead, run.id);

      const reading = readSse(base, run.id, {
        after: tail,
        timeoutMs: 15_000,
        until: (state) => state.frames.length > 0 || state.comments.length > 0,
      });
      // Wait for the subscription + replay handoff to settle before emitting.
      await new Promise((done) => setTimeout(done, 300));
      for (let index = 0; index < gapHead; index += 1) {
        apiApp.spine.emit(synthetic(run.id, gapHead + 1 + index));
      }
      const result = await reading;
      // Nothing past the gap was ever emitted, in either direction: the
      // buffered events were held, never emitted out of order.
      expect(result.frames.every((frame) => frame.id <= tail)).toBe(true);
    } finally {
      await server.close();
    }
  }, 60_000);

  it('§7.6 replays a large contiguous backlog in order with no duplicates', async () => {
    const { apiApp, run, server, base } = await setup();
    try {
      const tail = apiApp.spine.latestSeq(run.id);
      const total = 1200;
      // Connect first, then append the contiguous backlog; every event
      // fans through the publisher to the connected client.
      const reading = readSse(base, run.id, {
        after: tail,
        timeoutMs: 30_000,
        until: (state) => state.frames.length >= total,
      });
      apiApp.spine.emitMany(Array.from({ length: total }, (_, index) => synthetic(run.id, tail + 1 + index)));
      const result = await reading;
      const ids = result.frames.map((frame) => frame.id);
      expect(ids).toEqual(Array.from({ length: total }, (_, index) => tail + 1 + index));
      expect(new Set(ids).size).toBe(total);
    } finally {
      await server.close();
    }
  });
});
