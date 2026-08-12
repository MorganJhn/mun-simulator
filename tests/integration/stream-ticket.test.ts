/**
 * §F2 stream-ticket regression (Phase A; revised §14): operator-only
 * stream tickets.
 *
 * The public/spectator mode was REMOVED (§14) — there is no public
 * audience, no anonymous live stream, and no user-selectable view. The
 * live edge requires an operator principal or a signed OPERATOR ticket.
 * Tickets are scoped to run + expiry + audience='operator': the ticket
 * body is `<runId>.<exp>.operator` (3 dot-parts; a legacy 2-part body is
 * also an operator ticket). The mint response carries no audience/view
 * fields — the audience is always operator, and a request that asks for a
 * 'public' audience is NOT silently honored (the ticket stays
 * operator-scoped). Tampered, expired, and wrong-run tickets are hard
 * 403s — the stream never silently downgrades.
 */
import { expect, test } from 'vitest';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

process.env.MUN_OPERATOR_TOKEN = 'scratch-operator-token';

/** Mirrors the server's ticket-secret resolution (§audit SEC-01): the
 * stream-ticket secret never falls back to a hard-coded default — with no
 * configured secret it falls back to the operator token. */
function signTicketBody(body: string): string {
  const secret = process.env.MUN_STREAM_TICKET_SECRET ?? process.env.MUN_OPERATOR_TOKEN;
  if (secret === undefined) throw new Error('no stream-ticket secret configured');
  return createHmac('sha256', secret).update(body).digest('base64url');
}

test('stream tickets: operator-only mint, operator or ticket live access, tamper/expiry/wrong-run rejected', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'mun-ticket-'));
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
  const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'ticket' });
  const otherRun = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path', seed: 'ticket-other' });
  const server = buildServer(app);
  await server.listen({ host: '127.0.0.1', port: 0 });
  const port = (server.server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    // 1. Mint is operator-only and carries no audience or view field —
    //    the ticket IS the operator audience; there is no user-selectable
    //    mode left after §14.
    const denied = await fetch(`${base}/api/v1/runs/${run.id}/stream-ticket`, { method: 'POST' });
    expect(denied.status).toBe(403);
    const granted = await fetch(`${base}/api/v1/runs/${run.id}/stream-ticket`, { method: 'POST', headers: { Authorization: 'Bearer scratch-operator-token' } });
    if (granted.status !== 200) console.log('TICKET BODY:', await granted.text());
    expect(granted.status).toBe(200);
    const minted = (await granted.json()) as { ticket: string; expiresAt: string; audience?: unknown; view?: unknown };
    expect(minted.expiresAt).toBeTruthy();
    expect(minted.view).toBeUndefined();
    expect(minted.audience).toBeUndefined();
    const ticket = minted.ticket;
    // The ticket is `<signed-body>.<signature>`; the BODY encodes
    // `<runId>.<exp>.<audience>` (3 dot-parts when decoded).
    const ticketParts = ticket.split('.');
    expect(ticketParts).toHaveLength(2);
    const decodedBody = Buffer.from(ticketParts[0]!, 'base64url').toString('utf8');
    const bodyParts = decodedBody.split('.');
    expect(bodyParts).toHaveLength(3);
    expect(bodyParts[0]).toBe(run.id);
    expect(Number(bodyParts[1])).toBeGreaterThan(Date.now());
    expect(bodyParts[2]).toBe('operator');

    // 2. The live stream requires operator auth or a valid ticket; there is
    //    no public stream. Anonymous is a hard 403.
    const anonymousLive = await fetch(`${base}/api/v2/runs/${run.id}/live`, { signal: AbortSignal.timeout(5_000) });
    expect(anonymousLive.status).toBe(403);

    // An omniscient event is delivered to operator-authenticated and
    // ticket-authenticated streams alike.
    app.spine.emit({ runId: run.id, eventType: 'technical.probe', authority: 'observational', visibility: 'omniscient', channel: 'technical', summary: 'secret', payload: { secret: true } });
    const expected = app.spine.latestSeq(run.id);

    // The reader drains until it has the target count or the safety abort
    // fires (the connection stays open).
    const readStream = async (url: string, target: number, headers?: Record<string, string>): Promise<number[]> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      try {
        const init: RequestInit = { signal: controller.signal };
        if (headers !== undefined) init.headers = headers;
        const response = await fetch(url, init);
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

    const operatorIds = await readStream(`${base}/api/v2/runs/${run.id}/live`, expected, { Authorization: 'Bearer scratch-operator-token' });
    expect(operatorIds).toContain(expected); // omniscient probe delivered to the operator.
    const ticketIds = await readStream(`${base}/api/v2/runs/${run.id}/live?ticket=${encodeURIComponent(ticket)}`, expected);
    expect(ticketIds).toContain(expected); // and to the operator-ticket bearer.

    // 2b. §14: a request that ASKS for a 'public' audience is not silently
    //     honored — there is no public audience left; the minted ticket is
    //     still an operator ticket (body 3-part with '.operator'), and the
    //     omniscient probe is delivered through it.
    const publicAsk = await fetch(`${base}/api/v1/runs/${run.id}/stream-ticket`, {
      method: 'POST', headers: { Authorization: 'Bearer scratch-operator-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ audience: 'public' }),
    });
    expect(publicAsk.status).toBe(200);
    const publicMinted = (await publicAsk.json()) as { ticket: string; audience?: unknown };
    expect(publicMinted.audience).toBeUndefined();
    const publicBody = Buffer.from(publicMinted.ticket.split('.')[0]!, 'base64url').toString('utf8');
    expect(publicBody.split('.')[2]).toBe('operator');
    const publicIds = await readStream(`${base}/api/v2/runs/${run.id}/live?ticket=${encodeURIComponent(publicMinted.ticket)}`, expected);
    expect(publicIds).toContain(expected);

    // 3. Tampered, expired, and wrong-run tickets are hard 403s — the
    //    stream never silently downgrades.
    const tampered = `${ticket.slice(0, -1)}x`;
    const tamperedResponse = await fetch(`${base}/api/v2/runs/${run.id}/live?ticket=${encodeURIComponent(tampered)}`, { signal: AbortSignal.timeout(5_000) });
    expect(tamperedResponse.status).toBe(403);
    // An expired ticket: valid signature over an expired `<runId>.<exp>`
    // body (2 dot-parts) — rejected at the expiry check.
    const expiredBody = Buffer.from(`${run.id}.${Date.now() - 1000}`, 'utf8').toString('base64url');
    const expiredTicket = `${expiredBody}.${signTicketBody(expiredBody)}`;
    const expiredResponse = await fetch(`${base}/api/v2/runs/${run.id}/live?ticket=${encodeURIComponent(expiredTicket)}`, { signal: AbortSignal.timeout(5_000) });
    expect(expiredResponse.status).toBe(403);
    // A valid-format ticket signed for a DIFFERENT run — rejected at the
    // run-scope check.
    const wrongRunBody = Buffer.from(`${otherRun.id}.${Date.now() + 60_000}`, 'utf8').toString('base64url');
    const wrongRunTicket = `${wrongRunBody}.${signTicketBody(wrongRunBody)}`;
    const wrongRunResponse = await fetch(`${base}/api/v2/runs/${run.id}/live?ticket=${encodeURIComponent(wrongRunTicket)}`, { signal: AbortSignal.timeout(5_000) });
    expect(wrongRunResponse.status).toBe(403);
  } finally {
    await server.close();
  }
  store.close();
});
