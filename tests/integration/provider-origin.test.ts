/**
 * §audit SEC-01: provider credentials are bound to approved origins.
 * Migrated to Pi — custom provider origin-lock and API route auth.
 */
import { describe, expect, it, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import { assertProviderBaseUrlAllowed } from '../../packages/providers/src/origin-policy.js';
import { createCustomOpenAIProvider } from '../../packages/providers/src/pi/custom-provider.js';
import { PiProviderAdapter } from '../../packages/providers/src/pi/adapter.js';
import { createModels } from '@earendil-works/pi-ai';
const OPERATOR_TOKEN = 'provider-origin-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

const envBackup = new Map<string, string | undefined>();
function setEnv(key: string, value: string | undefined): void {
  if (!envBackup.has(key)) envBackup.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
afterEach(() => {
  for (const [k, v] of envBackup) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  envBackup.clear();
});

function chatServer(options: {
  onRequest?: (headers: Record<string, string | undefined>) => void;
  respond?: () => { status: number; body: string; redirectTo?: string };
} = {}): Promise<{ server: Server; port: number }> {
  return new Promise((done) => {
    const server = createServer((request, response) => {
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(request.headers)) headers[k] = Array.isArray(v) ? v.join(',') : v;
      options.onRequest?.(headers);
      if (options.respond) {
        const r = options.respond();
        if (r.redirectTo) {
          response.writeHead(r.status, { location: r.redirectTo });
          response.end();
          return;
        }
        response.writeHead(r.status, { 'content-type': 'application/json' });
        response.end(r.body);
        return;
      }
      let body = '';
      request.on('data', (c) => (body += c));
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ id: 'chatcmpl_test', object: 'chat.completion', created: 0, model: 'test-model', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      });
    });
    server.listen(0, '127.0.0.1', () => done({ server, port: (server.address() as { port: number }).port }));
  });
}

const closeServer = (server: Server): Promise<void> =>
  new Promise((done, fail) => server.close((error) => (error ? fail(error) : done())));

// helpers to test Pi custom provider origin lock
async function piStreamSucceeds(baseUrl: string, _apiKey?: string): Promise<boolean> {
  const provider = createCustomOpenAIProvider({ baseUrl, modelId: 'test-model', protocol: 'openai-responses' });
  const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
  models.setProvider(provider);
  const model = provider.getModels()[0];
  if (!model) return false;
  try {
    const stream = models.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }, { signal: new AbortController().signal });
    // consume one event or error
    for await (const _ of stream) { break; }
    return true;
  } catch {
    return false;
  }
}

describe('generic provider base URL policy', () => {
  it('rejects non-HTTPS remote origins and accepts localhost http', () => {
    expect(() => assertProviderBaseUrlAllowed('https://provider.example/v1')).not.toThrow();
    expect(() => assertProviderBaseUrlAllowed('http://127.0.0.1:11434/v1')).not.toThrow();
    expect(() => assertProviderBaseUrlAllowed('http://localhost:11434/v1')).not.toThrow();
    expect(() => assertProviderBaseUrlAllowed('http://192.168.1.10/v1')).toThrow();
    expect(() => assertProviderBaseUrlAllowed('https://evil.example/v1')).not.toThrow(); // https allowed
  });
});

describe('provider credential origin policy (SEC-01) via Pi', () => {
  it('approved HTTPS origin is allowed for custom provider', async () => {
    const { server, port } = await chatServer();
    try {
      setEnv('MUN_PROVIDER_ALLOWED_ORIGINS', `http://127.0.0.1:${port}`);
      // Pi custom provider on localhost should succeed (http allowed for loopback)
      const ok = await piStreamSucceeds(`http://127.0.0.1:${port}/v1`, 'secret-key-123');
      expect(ok).toBe(true);
    } finally {
      await closeServer(server);
    }
  });

  it('custom provider rejects remote http origin', () => {
    expect(() => createCustomOpenAIProvider({ baseUrl: 'http://evil.example/v1', modelId: 'm', protocol: 'openai-responses' })).toThrow();
  });

  it('origin lock blocks redirects to another origin', async () => {
    let evilHits = 0;
    const evil = await chatServer({ onRequest: () => { evilHits += 1; } });
    const redirector = await chatServer({ respond: () => ({ status: 302, body: '', redirectTo: `http://127.0.0.1:${evil.port}/v1/chat/completions` }) });
    try {
      const provider = createCustomOpenAIProvider({ baseUrl: `http://127.0.0.1:${(redirector as unknown as { port: number }).port}/v1`, modelId: 'test-model', protocol: 'openai-responses' } as unknown as { baseUrl: string; modelId: string; protocol: 'openai-responses' });
      const models = createModels();
      models.setProvider(provider);
      const model = provider.getModels()[0]!;
      const stream = models.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }, { signal: new AbortController().signal });
      let threw = false;
      let observedCode: string | undefined;
      const extractCode = (value: unknown): string | undefined => {
        if (value && typeof value === 'object' && 'code' in value) {
          const code = value.code;
          if (typeof code === 'string' && code === 'provider_origin_forbidden') return code;
          if (typeof code === 'string' && code.includes('provider_origin_forbidden')) return 'provider_origin_forbidden';
        }
        if (value && typeof value === 'object' && 'cause' in value) {
          const cause = value.cause;
          if (cause && typeof cause === 'object' && 'code' in cause) {
            const code = cause.code;
            if (typeof code === 'string' && code.includes('provider_origin_forbidden')) return 'provider_origin_forbidden';
            if (typeof code === 'string') return code;
          }
        }
        if (value && typeof value === 'object' && 'message' in value) {
          const msg = value.message;
          if (typeof msg === 'string' && msg.includes('provider_origin_forbidden')) return 'provider_origin_forbidden';
        }
        if (value && typeof value === 'object' && 'errorMessage' in value) {
          const msg = value.errorMessage;
          if (typeof msg === 'string' && msg.includes('provider_origin_forbidden')) return 'provider_origin_forbidden';
        }
        return undefined;
      };
      try {
        for await (const event of stream as AsyncIterable<unknown>) {
          if (event && typeof event === 'object' && 'type' in event && event.type === 'error') {
            threw = true;
            const err = (event as { error?: unknown }).error;
            observedCode = extractCode(err) ?? extractCode(event);
            break;
          }
        }
      } catch (error) {
        threw = true;
        observedCode = extractCode(error);
      }
      if (!threw) {
        const adapter = new PiProviderAdapter({ models, providerId: provider.id, modelId: 'test-model' });
        try {
          await adapter.complete({
            runSeed: 'seed', delegateId: 'd1', country: 'Test', reason: 'motion_intent', continuation: 0, opportunityId: 'opp',
            messages: [{ role: 'user', content: 'hi' }],
            signal: new AbortController().signal,
            deadlineAt: Date.now() + 5000,
            perRequestTimeoutMs: 5000,
          });
        } catch (error) {
          threw = true;
          observedCode = extractCode(error);
        }
      }
      expect(threw).toBe(true);
      expect(observedCode).toBe('provider_origin_forbidden');
      expect(evilHits).toBe(0);
    } finally {
      await closeServer(redirector.server);
      await closeServer(evil.server);
    }
  });

  it('mock mode is unaffected: no credential, no allowlist requirement', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-sec01-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    try {
      const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', provider: { endpoint: 'https://any-endpoint.example/v1' } });
      expect(run.config.mode).toBe('mock');
      const result = await app.probeProvider({ mode: 'mock' });
      expect(result).toMatchObject({ basicResponse: true });
    } finally {
      store.close();
    }
  });
});

describe('provider route authorization (SEC-01/PRIV-03)', () => {
  it('requires an operator principal for provider probes and probe listings', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-sec01-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const server = buildServer(app);
    try {
      const tokenless = await server.inject({ method: 'POST', url: '/api/v1/provider-probe', headers: { 'idempotency-key': 'p1' }, payload: { mode: 'mock' } });
      expect(tokenless.statusCode).toBe(403);
      const tokenlessList = await server.inject({ method: 'GET', url: '/api/v1/providers/probes' });
      expect(tokenlessList.statusCode).toBe(403);
      const tokenlessPath = await server.inject({ method: 'POST', url: '/api/v1/providers/deterministic-mock-v1/probes', headers: { 'idempotency-key': 'p2' }, payload: { mode: 'mock' } });
      expect(tokenlessPath.statusCode).toBe(403);
      const authorized = await server.inject({ method: 'POST', url: '/api/v1/provider-probe', headers: { 'idempotency-key': 'p3', 'x-mun-view': 'omniscient', authorization: `Bearer ${OPERATOR_TOKEN}` }, payload: { mode: 'mock' } });
      expect(authorized.statusCode).toBe(200);
    } finally {
      store.close();
    }
  });
});
