/**
 * §corrective F1: the live SSE edge emits ONE envelope per durable runtime
 * sequence (unique, monotonically increasing SSE ids), resumes from an
 * explicit ?after= cursor, and rejects invalid tickets with 403 instead of
 * silently downgrading to public.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

const OPERATOR_TOKEN = 'live-envelope-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mun-live-env-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'), undefined, { pollIntervalMs: 0 });
  const server = buildServer(app);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
  return { store, app, server, base };
}

/** Read SSE frames until `count` frames (or the abort fires). */
async function readSse(url: string, count: number, signal: AbortSignal, headers: Record<string, string> = {}): Promise<Array<{ id: number; event: string; data: unknown }>> {
  const response = await fetch(url, { signal, headers });
  const frames: Array<{ id: number; event: string; data: unknown }> = [];
  if (!response.ok || response.body === null) return frames;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (frames.length < count) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let separator: number;
    while ((separator = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      const lines = block.split('\n');
      const id = Number(lines.find((line) => line.startsWith('id: '))?.slice(4) ?? NaN);
      const event = lines.find((line) => line.startsWith('event: '))?.slice(7) ?? '';
      const dataLine = lines.find((line) => line.startsWith('data: '))?.slice(6) ?? '{}';
      if (Number.isFinite(id)) {
        let data: unknown = {};
        try { data = JSON.parse(dataLine) as unknown; } catch { data = dataLine; }
        frames.push({ id, event, data });
      }
    }
  }
  return frames;
}

describe('live envelope (§corrective F1)', () => {
  it('every live.update frame carries a unique, monotonically increasing sequence id', async () => {
    const { app, server, base } = await setup();
    try {
      const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'env-monotonic' });
      const controller = new AbortController();
      const reading = readSse(`${base}/api/v2/runs/${run.id}/live`, 25, controller.signal, { authorization: `Bearer ${OPERATOR_TOKEN}` });
      // Advance the run so the stream has live content to emit.
      await (app.applyControl(run.id, 'start_auto', 'boundary'), app.coordinator.waitForIdle(run.id));
      const frames = await reading;
      controller.abort();
      expect(frames.length).toBeGreaterThan(5);
      const ids = frames.map((frame) => frame.id);
      // Strictly increasing, no duplicates: a reconnect from id N replays
      // exactly the consequences of events AFTER N, never skipping or
      // duplicating a sequence.
      for (let index = 1; index < ids.length; index += 1) expect(ids[index]!).toBeGreaterThan(ids[index - 1]!);
      expect(new Set(ids).size).toBe(ids.length);
      // Every frame is the canonical envelope with a signals array.
      for (const frame of frames) {
        expect(frame.event).toBe('live.update');
        const envelope = frame.data as { runId?: string; streamSeq?: number; signals?: unknown[] };
        expect(envelope.runId).toBe(run.id);
        expect(envelope.streamSeq).toBe(frame.id);
        expect(Array.isArray(envelope.signals)).toBe(true);
      }
    } finally {
      await server.close();
    }
  });

  it('a step commit is a single envelope whose signals include step.committed', async () => {
    const { app, server, base } = await setup();
    try {
      const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'env-commit' });
      const controller = new AbortController();
      const reading = readSse(`${base}/api/v2/runs/${run.id}/live`, 60, controller.signal, { authorization: `Bearer ${OPERATOR_TOKEN}` });
      await (app.applyControl(run.id, 'start_auto', 'boundary'), app.coordinator.waitForIdle(run.id));
      const frames = await reading;
      controller.abort();
      const commits = frames.filter((frame) => {
        const envelope = frame.data as { signals?: string[] };
        return (envelope.signals ?? []).includes('step.committed');
      });
      expect(commits.length).toBeGreaterThan(0);
      // Each commit sequence appears exactly ONCE — one envelope per sequence.
      expect(new Set(commits.map((frame) => frame.id)).size).toBe(commits.length);
    } finally {
      await server.close();
    }
  });

  it('?after=N resumes at the first sequence strictly greater than N', async () => {
    const { app, server, base } = await setup();
    try {
      const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'env-after' });
      // Establish a baseline tail, then emit more events.
      await (app.applyControl(run.id, 'start_auto', 'boundary'), app.coordinator.waitForIdle(run.id));
      const tail = app.spine.latestSeq(run.id);
      const controller = new AbortController();
      const reading = readSse(`${base}/api/v2/runs/${run.id}/live?after=${tail}`, 10, controller.signal, { authorization: `Bearer ${OPERATOR_TOKEN}` });
      await (app.applyControl(run.id, 'start_auto', 'boundary'), app.coordinator.waitForIdle(run.id));
      const frames = await reading;
      controller.abort();
      expect(frames.length).toBeGreaterThan(0);
      expect(frames[0]!.id).toBeGreaterThan(tail);
    } finally {
      await server.close();
    }
  });

  it('an invalid ticket is a hard 403 and never public data', async () => {
    const { app, server, base } = await setup();
    try {
      const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'env-ticket' });
      const response = await fetch(`${base}/api/v2/runs/${run.id}/live?ticket=garbage.invalid.token`, { signal: AbortSignal.timeout(5_000) });
      expect(response.status).toBe(403);
      const body = (await response.json()) as { error?: { code?: string } };
      // §Phase A: a ticketless request must carry an operator principal; a
      // supplied-but-invalid ticket is rejected with the same code — never a
      // silent downgrade to public data.
      expect(body.error?.code).toBe('principal_required');
    } finally {
      await server.close();
    }
  });

  it('a valid ticket streams operator-audit content including private activity deltas', async () => {
    const { app, server, base } = await setup();
    try {
      const run = await app.createRun({ scenarioId: 'smoke-paros', mockProfile: 'happy_path', seed: 'env-ticket-ok' });
      const ticketResponse = await fetch(`${base}/api/v1/runs/${run.id}/stream-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${OPERATOR_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(ticketResponse.status).toBe(200);
      const { ticket } = (await ticketResponse.json()) as { ticket: string };
      const controller = new AbortController();
      const reading = readSse(`${base}/api/v2/runs/${run.id}/live?after=0&ticket=${encodeURIComponent(ticket)}`, 30, controller.signal);
      await (app.applyControl(run.id, 'start_auto', 'boundary'), app.coordinator.waitForIdle(run.id));
      const frames = await reading;
      controller.abort();
      // Private (operator-audit) activity moments reach the operator stream.
      const withDelta = frames.filter((frame) => {
        const envelope = frame.data as { momentDelta?: unknown };
        return envelope.momentDelta !== undefined;
      });
      expect(withDelta.length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });
});
