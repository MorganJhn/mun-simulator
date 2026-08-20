/**
 * §audit SEC-01: provider credentials are bound to approved origins.
 *
 * Proves:
 * - an approved origin receives the server-held credential;
 * - a caller-supplied HTTPS origin never inherits the server credential;
 * - credentialSource 'none' sends no Authorization header;
 * - redirects never forward a privileged credential to another origin;
 * - tokenless/public callers cannot run provider probes or create
 *   provider-backed runs;
 * - mock mode remains unaffected (no credential, no allowlist requirement).
 */
import { describe, expect, it, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import { OpenCodeGoAdapter, type ProviderCallInput } from '../../packages/providers/src/index.js';
import { assertProviderBaseUrlAllowed, resolveProviderProfile } from '../../packages/providers/src/origin-policy.js';

const OPERATOR_TOKEN = 'provider-origin-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

const envBackup = new Map<string, string | undefined>();
function setEnv(key: string, value: string | undefined): void {
  if (!envBackup.has(key)) envBackup.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const [key, value] of envBackup) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  envBackup.clear();
});

/** A minimal chat-completions fake server; records the last Authorization
 * header and supports a configurable responder. */
function chatServer(options: {
  onRequest?: (headers: Record<string, string | string[] | undefined>) => void;
  respond?: () => { status: number; body: string; redirectTo?: string };
} = {}): Promise<{ server: Server; port: number }> {
  return new Promise((done) => {
    const server = createServer((request, response) => {
      void (async () => {
      options.onRequest?.(request.headers);
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      void Buffer.concat(chunks);
      const responder = options.respond;
      if (responder) {
        const result = responder();
        if (result.redirectTo) {
          response.statusCode = result.status;
          response.setHeader('location', result.redirectTo);
          response.end();
          return;
        }
        response.statusCode = result.status;
        response.setHeader('content-type', 'application/json');
        response.end(result.body);
        return;
      }
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      })();
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('fake server did not listen');
      done({ server, port: address.port });
    });
  });
}

const closeServer = (server: Server): Promise<void> =>
  new Promise((done, fail) => server.close((error) => (error ? fail(error) : done())));

const basicInput = (runSeed = 'sec01'): ProviderCallInput => ({
  runSeed,
  delegateId: 'del_1',
  country: 'Testland',
  reason: 'motion_intent',
  continuation: 0,
  opportunityId: 'opp_1',
  signal: new AbortController().signal,
  deadlineAt: Date.now() + 30_000,
  perRequestTimeoutMs: 10_000,
});

describe('generic provider base URL policy', () => {
  it('allows and normalizes custom loopback HTTP independently', () => {
    expect(assertProviderBaseUrlAllowed('http://127.0.0.1:11434/v1/')).toBe('http://127.0.0.1:11434/v1');
    expect(assertProviderBaseUrlAllowed('http://[::1]:11434/v1/')).toBe('http://[::1]:11434/v1');
  });

  it('allows and normalizes external HTTPS independently', () => {
    expect(assertProviderBaseUrlAllowed('https://Models.Example:443/v1/')).toBe('https://models.example/v1');
  });

  it('rejects non-HTTP protocols and embedded URL credentials', () => {
    expect(() => assertProviderBaseUrlAllowed('ftp://models.example/v1')).toThrow('HTTP or HTTPS');
    expect(() => assertProviderBaseUrlAllowed('https://user:secret@models.example/v1')).toThrow('embedded credentials');
  });

  it('requires an explicit insecure-provider opt-in for external HTTP', () => {
    expect(() => assertProviderBaseUrlAllowed('http://models.example/v1')).toThrow('explicitly allowed');
    expect(assertProviderBaseUrlAllowed('http://models.example/v1/', { allowInsecureHttp: true })).toBe('http://models.example/v1');
  });
});

describe('provider credential origin policy (SEC-01)', () => {
  it('sends the server-held credential to an approved origin', async () => {
    let receivedAuth: string | undefined;
    const { server, port } = await chatServer({ onRequest: (headers) => { receivedAuth = headers.authorization as string | undefined; } });
    try {
      setEnv('MUN_PROVIDER_ALLOWED_ORIGINS', `http://127.0.0.1:${port}`);
      setEnv('OPENCODE_GO_API_KEY', 'secret-key-123');
      const profile = resolveProviderProfile({ endpoint: `http://127.0.0.1:${port}`, credentialSource: 'opencode_go' });
      expect(profile.apiKey).toBe('secret-key-123');
      const adapter = new OpenCodeGoAdapter(profile.apiKey, profile.endpoint, 'test-model');
      await adapter.complete(basicInput());
      expect(receivedAuth).toBe('Bearer secret-key-123');
    } finally {
      await closeServer(server);
    }
  });

  it('refuses to send the server-held credential to a caller-supplied HTTPS origin', () => {
    setEnv('OPENCODE_GO_API_KEY', 'secret-key-123');
    expect(() => resolveProviderProfile({ endpoint: 'https://evil.example/v1', credentialSource: 'opencode_go' })).toThrowError(
      expect.objectContaining({ code: 'provider_credential_origin_forbidden' }),
    );
  });

  it('rejects provider-mode run creation and probes against unapproved origins before any network I/O', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-sec01-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    try {
      setEnv('OPENCODE_GO_API_KEY', 'secret-key-123');
      await expect(app.createRun({ scenarioId: 'smoke-paros', mode: 'provider', provider: { endpoint: 'https://evil.example/v1' } })).rejects.toMatchObject({ code: 'provider_credential_origin_forbidden' });
      await expect(app.probeProvider({ mode: 'provider', endpoint: 'https://evil.example/v1' })).rejects.toMatchObject({ code: 'provider_credential_origin_forbidden' });
    } finally {
      store.close();
    }
  });

  it("sends no Authorization header when credentialSource is 'none'", async () => {
    let receivedAuth: string | undefined;
    const { server, port } = await chatServer({ onRequest: (headers) => { receivedAuth = headers.authorization as string | undefined; } });
    try {
      setEnv('OPENCODE_GO_API_KEY', 'secret-key-123');
      const profile = resolveProviderProfile({ endpoint: `http://127.0.0.1:${port}`, credentialSource: 'none' });
      expect(profile.apiKey).toBeUndefined();
      const adapter = new OpenCodeGoAdapter(profile.apiKey, profile.endpoint, 'test-model');
      await adapter.complete(basicInput());
      expect(receivedAuth).toBeUndefined();
    } finally {
      await closeServer(server);
    }
  });

  it('rejects redirects so a privileged credential cannot be forwarded to a different origin', async () => {
    let evilHits = 0;
    const evil = await chatServer({ onRequest: () => { evilHits += 1; } });
    const { server: redirector, port } = await chatServer({ respond: () => ({ status: 302, body: '', redirectTo: `http://127.0.0.1:${evil.port}/chat/completions` }) });
    try {
      setEnv('MUN_PROVIDER_ALLOWED_ORIGINS', `http://127.0.0.1:${port}`);
      setEnv('OPENCODE_GO_API_KEY', 'secret-key-123');
      const profile = resolveProviderProfile({ endpoint: `http://127.0.0.1:${port}`, credentialSource: 'opencode_go' });
      const adapter = new OpenCodeGoAdapter(profile.apiKey, profile.endpoint, 'test-model');
      await expect(adapter.complete(basicInput())).rejects.toThrow();
      expect(evilHits).toBe(0);
    } finally {
      await closeServer(redirector);
      await closeServer(evil.server);
    }
  });

  it('allows explicit_dev credentials on loopback origins only', async () => {
    let receivedAuth: string | undefined;
    const { server, port } = await chatServer({ onRequest: (headers) => { receivedAuth = headers.authorization as string | undefined; } });
    try {
      const profile = resolveProviderProfile({ endpoint: `http://127.0.0.1:${port}`, credentialSource: 'explicit_dev', apiKey: 'dev-key-abc' });
      expect(profile.apiKey).toBe('dev-key-abc');
      const adapter = new OpenCodeGoAdapter(profile.apiKey, profile.endpoint, 'test-model');
      await adapter.complete(basicInput());
      expect(receivedAuth).toBe('Bearer dev-key-abc');
      // explicit_dev against a remote origin is refused even with a key.
      expect(() => resolveProviderProfile({ endpoint: 'https://remote.example/v1', credentialSource: 'explicit_dev', apiKey: 'dev-key-abc' })).toThrowError(
        expect.objectContaining({ code: 'provider_credential_origin_forbidden' }),
      );
      // explicit_dev without a key is a request error.
      expect(() => resolveProviderProfile({ endpoint: `http://127.0.0.1:${port}`, credentialSource: 'explicit_dev' })).toThrowError(
        expect.objectContaining({ code: 'invalid_request' }),
      );
    } finally {
      await closeServer(server);
    }
  });

  it('mock mode is unaffected: no credential, no allowlist requirement, custom endpoints accepted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-sec01-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    try {
      setEnv('OPENCODE_GO_API_KEY', 'secret-key-123');
      const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', provider: { endpoint: 'https://any-endpoint.example/v1' } });
      expect(run.config.mode).toBe('mock');
      expect(run.config.provider.endpoint).toBe('https://any-endpoint.example/v1');
      // Mock probe needs no operator credential and never touches the network.
      const result = await app.probeProvider({ mode: 'mock' });
      expect(result).toMatchObject({ basicResponse: true, toolCall: true });
    } finally {
      store.close();
    }
  });
});

describe('provider route authorization (SEC-01/PRIV-03)', () => {
  it('requires an operator principal for provider probes and probe listings', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-sec01-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const server = buildServer(app);
    try {
      const tokenless = await server.inject({ method: 'POST', url: '/api/v1/provider-probe', headers: { 'idempotency-key': 'p1' }, payload: { mode: 'mock' } });
      expect(tokenless.statusCode).toBe(403);
      const tokenlessList = await server.inject({ method: 'GET', url: '/api/v1/providers/probes' });
      expect(tokenlessList.statusCode).toBe(403);
      const tokenlessPath = await server.inject({ method: 'POST', url: '/api/v1/providers/deterministic-mock-v1/probes', headers: { 'idempotency-key': 'p2' }, payload: { mode: 'mock' } });
      expect(tokenlessPath.statusCode).toBe(403);
      // An authorized mock probe still works (mock mode unaffected).
      const authorized = await server.inject({ method: 'POST', url: '/api/v1/provider-probe', headers: { 'idempotency-key': 'p3', authorization: `Bearer ${OPERATOR_TOKEN}` }, payload: { mode: 'mock' } });
      expect(authorized.statusCode).toBe(200);
      expect(authorized.json()).toMatchObject({ basicResponse: true, toolCall: true });
      const listed = await server.inject({ method: 'GET', url: '/api/v1/providers/probes', headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } });
      expect(listed.statusCode).toBe(200);
      expect(listed.json()).toHaveLength(1);
    } finally {
      await server.close();
      store.close();
    }
  });

  it('requires an operator principal for provider-backed run creation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-sec01-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const server = buildServer(app);
    try {
      const tokenless = await server.inject({ method: 'POST', url: '/api/v1/runs', headers: { 'idempotency-key': 'p4' }, payload: { scenarioId: 'smoke-paros', mode: 'provider' } });
      expect(tokenless.statusCode).toBe(403);
      // An operator-supplied unapproved endpoint is rejected as a policy error, not a network call.
      const operator = await server.inject({ method: 'POST', url: '/api/v1/runs', headers: { 'idempotency-key': 'p5', authorization: `Bearer ${OPERATOR_TOKEN}` }, payload: { scenarioId: 'smoke-paros', mode: 'provider', provider: { endpoint: 'https://evil.example/v1' } } });
      expect(operator.statusCode).toBe(400);
      expect(operator.json()).toMatchObject({ error: { code: 'provider_credential_origin_forbidden' } });
      // Mock run creation still requires an operator principal (no credential involved).
      const mock = await server.inject({ method: 'POST', url: '/api/v1/runs', headers: { 'idempotency-key': 'p6', authorization: `Bearer ${OPERATOR_TOKEN}` }, payload: { scenarioId: 'smoke-paros', mode: 'mock' } });
      expect(mock.statusCode).toBe(201);
    } finally {
      await server.close();
      store.close();
    }
  });

  it('requires an operator principal for execution control and raw state', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-sec01-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros' });
    const server = buildServer(app);
    try {
      const command = await server.inject({ method: 'POST', url: `/api/v1/runs/${run.id}/commands`, headers: { 'idempotency-key': 'p7' }, payload: { commandId: 'p7', type: 'advance_one_step' } });
      expect(command.statusCode).toBe(403);
      const state = await server.inject({ method: 'GET', url: `/api/v1/runs/${run.id}/state` });
      expect(state.statusCode).toBe(403);
      const control = await server.inject({ method: 'GET', url: `/api/v2/runs/${run.id}/control` });
      expect(control.statusCode).toBe(403);
      const opportunities = await server.inject({ method: 'GET', url: `/api/v2/runs/${run.id}/opportunities` });
      expect(opportunities.statusCode).toBe(403);
      // Authorized operator still drives execution.
      const authorized = await server.inject({ method: 'POST', url: `/api/v1/runs/${run.id}/commands`, headers: { 'idempotency-key': 'p8', authorization: `Bearer ${OPERATOR_TOKEN}` }, payload: { commandId: 'p8', type: 'advance_one_step' } });
      expect(authorized.statusCode).toBe(200);
    } finally {
      await server.close();
      store.close();
    }
  });

  describe('credential profiles (§corrective S6)', () => {
    it('an explicit_dev run bound to a credential profile persists only the id and re-resolves the secret after restart', async () => {
      let receivedAuth: string | undefined;
      const { server, port } = await chatServer({ onRequest: (headers) => { receivedAuth = headers.authorization as string | undefined; } });
      const root = mkdtempSync(join(tmpdir(), 'mun-s6-'));
      const dbPath = join(root, 'db.sqlite');
      setEnv('MUN_CREDENTIAL_PROFILE_dev-local', 'profile-secret-456');
      const store = new HarnessDatabase(dbPath);
      const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
      try {
        const run = await app.createRun({
          scenarioId: 'smoke-paros', mode: 'provider',
          provider: { endpoint: `http://127.0.0.1:${port}`, credentialSource: 'explicit_dev', credentialProfileId: 'dev-local', model: 'test-model' },
        });
        // Only the NON-SECRET id is persisted — the secret never touches the config.
        expect(run.config.provider.credentialProfileId).toBe('dev-local');
        expect(JSON.stringify(run.config)).not.toContain('profile-secret-456');
        // The create-time engine resolved the secret from the profile env.
        store.close();
        // §corrective S6: RESTART — a fresh application over the same
        // database rebuilds the engine from the persisted profile id and
        // re-resolves the secret from the environment; the first provider
        // call must carry it. (Pre-fix this threw
        // `explicit_dev requires an explicit apiKey` synchronously.)
        const reopened = new HarnessDatabase(dbPath);
        const app2 = new HarnessApplication(reopened, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
        try {
          await app2.advanceOneStep(run.id).catch(() => undefined); // step outcome irrelevant — the credential IS the contract
          expect(receivedAuth).toBe('Bearer profile-secret-456');
        } finally {
          app2.close();
          reopened.close();
        }
      } finally {
        await closeServer(server);
        store.close();
      }
    });

    it('a raw API key cannot create a persistent run (probe-only); explicit_dev runs need a profile', async () => {
      const root = mkdtempSync(join(tmpdir(), 'mun-s6-'));
      const store = new HarnessDatabase(join(root, 'db.sqlite'));
      const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
      try {
        // Raw key with explicit_dev: rejected — the key cannot be persisted,
        // so a restart-safe run has no way to reconstruct it.
        await expect(app.createRun({
          scenarioId: 'smoke-paros', mode: 'provider',
          provider: { endpoint: 'http://127.0.0.1:1/v1', credentialSource: 'explicit_dev', apiKey: 'dev-key-abc' },
        })).rejects.toMatchObject({ code: 'invalid_request' });
        // explicit_dev WITHOUT a profile (and without a key): rejected too.
        await expect(app.createRun({
          scenarioId: 'smoke-paros', mode: 'provider',
          provider: { endpoint: 'http://127.0.0.1:1/v1', credentialSource: 'explicit_dev' },
        })).rejects.toMatchObject({ code: 'invalid_request' });
        // No run was created by either attempt.
        expect(store.listRuns()).toHaveLength(0);
        // The PROBE path still accepts raw keys (loopback-only).
        const profile = resolveProviderProfile({ endpoint: 'http://127.0.0.1:1/v1', credentialSource: 'explicit_dev', apiKey: 'dev-key-abc' });
        expect(profile.apiKey).toBe('dev-key-abc');
      } finally {
        store.close();
      }
    });

    it('the persisted secret never appears in config, commands, events, exports, or provider traces', async () => {
      let receivedAuth: string | undefined;
      const { server, port } = await chatServer({ onRequest: (headers) => { receivedAuth = headers.authorization as string | undefined; } });
      const root = mkdtempSync(join(tmpdir(), 'mun-s6-hygiene-'));
      const dbPath = join(root, 'db.sqlite');
      const exportsDir = join(root, 'exports');
      setEnv('MUN_CREDENTIAL_PROFILE_hygiene', 'super-secret-token-987');
      const store = new HarnessDatabase(dbPath);
      const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), exportsDir);
      try {
        const run = await app.createRun({
          scenarioId: 'smoke-paros', mode: 'provider',
          provider: { endpoint: `http://127.0.0.1:${port}`, credentialSource: 'explicit_dev', credentialProfileId: 'hygiene', model: 'test-model' },
        });
        // Drive one step so the engine actually calls the provider.
        await app.advanceOneStep(run.id).catch(() => undefined);
        expect(receivedAuth).toBe('Bearer super-secret-token-987');
        // Export everything the operator audit would see.
        app.createExports(run.id, exportsDir, 'operator_audit');
        await app.executeCommand(run.id, 'hygiene-command', 'advance_one_step').catch(() => undefined);
        // Sweep every persisted surface for the secret.
        const tables = ['runs', 'application_commands', 'create_run_requests', 'trace_events', 'runtime_events', 'provider_capability_probes', 'invocations', 'provider_calls', 'run_control', 'run_stream_sequences', 'schema_migrations'];
        let dbText = '';
        for (const table of tables) {
          try { dbText += JSON.stringify(store.db.prepare(`SELECT * FROM ${table}`).all()); } catch { /* table absent in this schema version */ }
        }
        expect(dbText).not.toContain('super-secret-token-987');
        expect(JSON.stringify(run.config)).not.toContain('super-secret-token-987');
        // Export artifacts on disk are clean too.
        const files = store.listExports(run.id, 'operator_audit') as Array<{ path: string }>;
        let exported = '';
        for (const file of files) {
          try { exported += app.readExport(run.id, file.path).toString('utf8'); } catch { /* some artifacts are binary */ }
        }
        expect(exported).not.toContain('super-secret-token-987');
      } finally {
        await closeServer(server);
        store.close();
      }
    });

    it('a named profile without a configured secret fails with provider_credential_profile_unconfigured before any network I/O', async () => {
      const root = mkdtempSync(join(tmpdir(), 'mun-s6-'));
      const store = new HarnessDatabase(join(root, 'db.sqlite'));
      const app = new HarnessApplication(store, resolve(process.cwd(),'tests/fixtures/scenarios'), join(root, 'exports'));
      try {
        await expect(app.createRun({
          scenarioId: 'smoke-paros', mode: 'provider',
          provider: { endpoint: 'http://127.0.0.1:1/v1', credentialSource: 'explicit_dev', credentialProfileId: 'unconfigured' },
        })).rejects.toMatchObject({ code: 'provider_credential_profile_unconfigured' });
      } finally {
        store.close();
      }
    });

    it('rejects malformed profile ids', () => {
      expect(() => resolveProviderProfile({ endpoint: 'http://127.0.0.1:1/v1', credentialSource: 'explicit_dev', credentialProfileId: 'bad id!' })).toThrowError(
        expect.objectContaining({ code: 'invalid_request' }),
      );
    });

    it('opencode_go can bind a named profile instead of the default server key', () => {
      setEnv('OPENCODE_GO_API_KEY', 'default-key');
      setEnv('MUN_CREDENTIAL_PROFILE_go-alt', 'profile-key');
      const profile = resolveProviderProfile({ endpoint: 'https://opencode.ai/zen/go/v1', credentialSource: 'opencode_go', credentialProfileId: 'go-alt' });
      expect(profile.apiKey).toBe('profile-key');
    });
  });
});
