/**
 * Pi HTTP failure taxonomy — Pi maps transport, auth, rate-limit and timeout
 * to deterministic ProviderHttpError codes. Replaces §corrective S7 OpenCodeGoAdapter mapping.
 */
import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createModels } from '@earendil-works/pi-ai';
import { createCustomOpenAIProvider } from '../../packages/providers/src/pi/custom-provider.js';
import { PiProviderAdapter } from '../../packages/providers/src/pi/adapter.js';
import type { ProviderCallInput } from '../../packages/providers/src/types.js';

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


function piAdapterForBaseUrl(baseUrl: string): PiProviderAdapter {
  // Use custom provider so Pi actually fetches the test server
  const provider = createCustomOpenAIProvider({ baseUrl, modelId: 'test-model', protocol: 'openai-responses' });
  const models = createModels();
  models.setProvider(provider);
  return new PiProviderAdapter({ models, providerId: provider.id, modelId: 'test-model' });
}

function serverWith(status: number, body = '{"error":"rejected"}'): Promise<{ server: Server; port: number }> {
  return new Promise((done) => {
    const server = createServer((_request, response) => {
      response.statusCode = status;
      response.setHeader('content-type', 'application/json');
      response.end(body);
    });
    server.listen(0, '127.0.0.1', () => {
      done({ server, port: (server.address() as AddressInfo).port });
    });
  });
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeAllConnections();
}

describe('Pi HTTP failure taxonomy', () => {
  it('maps an HTTP 401/403 rejection to provider_configuration without leaking body', async () => {
    const { server, port } = await serverWith(401, JSON.stringify({ error: { message: 'SENTINEL_SECRET_BODY' } }));
    try {
      const adapter = piAdapterForBaseUrl(`http://127.0.0.1:${port}/v1`);
      const error = await adapter.complete(baseInput()).catch((e: unknown) => e) as { code?: string; status?: number };
      expect(error.code).toBe('provider_configuration');
      expect(error.status).toBe(401);
      expect(JSON.stringify(error)).not.toContain('SENTINEL_SECRET_BODY');
    } finally {
      await close(server);
    }
  });

  it('maps a transport failure (connection refused) to provider_transport', async () => {
    const adapter = piAdapterForBaseUrl('http://127.0.0.1:1/v1');
    const error = await adapter.complete({ ...baseInput(), maxAttempts: 1 }).catch((e: unknown) => e) as { code?: string };
    expect(error.code).toBe('provider_transport');
  }, 15_000);

  it('maps a per-request timeout to provider_timeout', async () => {
    const server = createServer(() => { /* hang */ });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const adapter = piAdapterForBaseUrl(`http://127.0.0.1:${port}/v1`);
      const error = await adapter.complete(baseInput(50)).catch((e: unknown) => e) as { code?: string };
      expect(error.code).toBe('provider_timeout');
    } finally {
      await close(server);
    }
  }, 15_000);

  it('preserves request-id and retry-after without leaking headers', async () => {
    const { server, port } = await serverWith(429, JSON.stringify({ error: 'rate' }));
    // Replace handler to add retry-after and request-id
    server.removeAllListeners('request');
    server.on('request', (_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'x-request-id': 'rid-123', 'retry-after': '7', 'x-secret-header': 'SENTINEL' });
      res.end(JSON.stringify({ error: 'rate' }));
    });
    try {
      const adapter = piAdapterForBaseUrl(`http://127.0.0.1:${port}/v1`);
      const error = await adapter.complete({ ...baseInput(), maxAttempts: 1 }).catch((e: unknown) => e) as { providerRequestId?: string; retryAfterSeconds?: number };
      expect(error.providerRequestId).toBe('rid-123');
      expect(error.retryAfterSeconds).toBe(7);
      expect(JSON.stringify(error)).not.toContain('SENTINEL');
    } finally {
      await close(server);
    }
  });
});
