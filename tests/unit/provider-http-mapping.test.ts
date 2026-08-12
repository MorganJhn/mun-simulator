/**
 * §corrective S7: the provider adapter maps HTTP outcomes to a
 * deterministic failure taxonomy — HTTP 4xx → `provider_request_rejected`
 * (no retry), transport/network → `provider_transport` (502 analog),
 * per-request timeout → `provider_timeout` (504 analog).
 */
import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { OpenCodeGoAdapter, type ProviderCallInput } from '../../packages/providers/src/index.js';

const baseInput = (perRequestTimeoutMs = 5000): ProviderCallInput => ({
  runSeed: 'map-test',
  delegateId: 'del_1',
  country: 'Test',
  reason: 'motion_intent',
  continuation: 0,
  opportunityId: 'opp_map',
  messages: [{ role: 'user', content: 'Respond.' }],
  signal: new AbortController().signal,
  deadlineAt: Date.now() + 120_000,
  perRequestTimeoutMs,
});

function serverWith(status: number, body = '{"error":"rejected"}'): Promise<{ server: Server; port: number }> {
  return new Promise((done) => {
    const server = createServer((_request, response) => {
      response.statusCode = status;
      response.setHeader('content-type', 'application/json');
      response.end(body);
    });
    server.listen(0, '127.0.0.1', () => {
      done({ server, port: (server.address() as { port: number }).port });
    });
  });
}

async function close(server: Server): Promise<void> {
  await new Promise((resolve) => server.close(resolve));
}

describe('provider HTTP failure taxonomy (§corrective S7)', () => {
  it('maps an HTTP 4xx rejection to the deterministic taxonomy without retrying', async () => {
    const { server, port } = await serverWith(401);
    try {
      let requests = 0;
      const adapter = new OpenCodeGoAdapter('key', `http://127.0.0.1:${port}`, 'test-model');
      const original = globalThis.fetch;
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        requests += 1;
        return original(input, init);
      });
      try {
        // §17: 401/403 classify as provider_configuration (not the generic
        // provider_request_rejected) — either way they never retry.
        await expect(adapter.complete(baseInput())).rejects.toMatchObject({ code: 'provider_configuration' });
        expect(requests).toBe(1); // 4xx is NOT retried.
      } finally {
        globalThis.fetch = original;
      }
    } finally {
      await close(server);
    }
  });

  // §5: transport failures now retry to the base budget (3 attempts with
  // the real exponential backoff), so this test needs room beyond the
  // default 5s timeout.
  it('maps a transport failure (connection refused) to provider_transport', async () => {
    const adapter = new OpenCodeGoAdapter('key', 'http://127.0.0.1:1/v1', 'test-model');
    await expect(adapter.complete(baseInput())).rejects.toMatchObject({ code: 'provider_transport' });
  }, 15_000);

  it('maps a per-request timeout to provider_timeout (504 analog)', async () => {
    // A server that never answers; the per-request AbortSignal.timeout fires.
    const server = createServer(() => { /* hang */ });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const adapter = new OpenCodeGoAdapter('key', `http://127.0.0.1:${port}`, 'test-model');
      await expect(adapter.complete(baseInput(50))).rejects.toMatchObject({ code: 'provider_timeout' });
    } finally {
      await close(server);
    }
  }, 15_000);
});
