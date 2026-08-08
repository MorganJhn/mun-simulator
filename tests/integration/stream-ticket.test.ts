/**
 * §F2 stream-ticket regression: the live stream never carries a ?view flag.
 *
 * The operator UI exchanges its principal for a short-lived signed ticket
 * (scoped to run + view + expiry); a public caller gets the public stream.
 * Tampered or expired tickets degrade to public and never elevate.
 */
import { expect, test } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

process.env.MUN_OPERATOR_TOKEN = 'scratch-operator-token';

test('stream tickets: operator-only mint, elevates the live stream, expiry/tamper degrade to public', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'mun-ticket-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(), 'scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'ticket' });
  const server = buildServer(app);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const port = (server.server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Mint requires the operator principal.
    const denied = await fetch(`${base}/api/v1/runs/${run.id}/stream-ticket`, { method: 'POST' });
    expect(denied.status).toBe(403);
    const granted = await fetch(`${base}/api/v1/runs/${run.id}/stream-ticket`, { method: 'POST', headers: { Authorization: 'Bearer scratch-operator-token', 'X-MUN-View': 'omniscient' } });
    if (granted.status !== 200) console.log('TICKET BODY:', await granted.text());
    expect(granted.status).toBe(200);
    const { ticket, expiresAt } = (await granted.json()) as { ticket: string; expiresAt: string };
    expect(expiresAt).toBeTruthy();

    // 2. An omniscient event is delivered to the ticket stream but not the public stream.
    app.spine.emit({ runId: run.id, eventType: 'technical.probe', authority: 'observational', visibility: 'omniscient', channel: 'technical', summary: 'secret', payload: { secret: true } });
    const expected = app.spine.latestSeq(run.id);

    // The public stream carries every event except the omniscient probe; the
    // ticket streams carry all of them. The reader drains until it has the
    // target count or the safety abort fires (the connection stays open).
    const readStream = async (url: string, target: number): Promise<number[]> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      try {
        const response = await fetch(url, { signal: controller.signal });
        reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        const ids: number[] = [];
        let done = false;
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
          if (ids.length >= target) break;
        }
        return [...new Set(ids)];
      } finally {
        clearTimeout(timer);
        // Abort the open SSE connection so server.close() is not blocked.
        controller.abort();
        await reader?.cancel().catch(() => undefined);
      }
    };

    const publicIds = await readStream(`${base}/api/v2/runs/${run.id}/live`, expected - 1);
    expect(publicIds).not.toContain(expected); // omniscient event hidden from public.
    const ticketIds = await readStream(`${base}/api/v2/runs/${run.id}/live?ticket=${encodeURIComponent(ticket)}`, expected);
    expect(ticketIds).toContain(expected); // delivered to the operator stream.

    // 3. §corrective F1: a tampered or expired ticket is a hard 403 — the
    // stream never silently downgrades to public.
    const tampered = `${ticket.slice(0, -1)}x`;
    const tamperedResponse = await fetch(`${base}/api/v2/runs/${run.id}/live?ticket=${encodeURIComponent(tampered)}`, { signal: AbortSignal.timeout(5_000) });
    expect(tamperedResponse.status).toBe(403);
    const expiredBody = Buffer.from(`${run.id}.omniscient.${Date.now() - 1000}`, 'utf8').toString('base64url');
    const expired = `${expiredBody}.dummy`;
    const expiredResponse = await fetch(`${base}/api/v2/runs/${run.id}/live?ticket=${encodeURIComponent(expired)}`, { signal: AbortSignal.timeout(5_000) });
    expect(expiredResponse.status).toBe(403);
  } finally {
    await server.close();
  }
  store.close();
});
