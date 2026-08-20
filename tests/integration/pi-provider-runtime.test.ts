import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PiProviderRuntime } from '../../packages/application/src/provider-runtime/pi-provider-runtime.js';
import { createCoreExtensionRegistry } from '../../packages/extensions/src/core.js';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import type { ProviderCallInput } from '../../packages/providers/src/types.js';

interface RecordedRequest {
  path: string;
  authorization: string | undefined;
  body: Record<string, unknown>;
}

const servers: ReturnType<typeof createServer>[] = [];
const stores: HarnessDatabase[] = [];
let originalCustomEnvironmentKey: string | undefined;
let originalOpenAIEnvironmentKey: string | undefined;

beforeEach(() => {
  originalCustomEnvironmentKey = process.env.MUN_CUSTOM_OPENAI_API_KEY;
  originalOpenAIEnvironmentKey = process.env.OPENAI_API_KEY;
  delete process.env.MUN_CUSTOM_OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
});

afterEach(async () => {
  if (originalCustomEnvironmentKey === undefined) delete process.env.MUN_CUSTOM_OPENAI_API_KEY;
  else process.env.MUN_CUSTOM_OPENAI_API_KEY = originalCustomEnvironmentKey;
  if (originalOpenAIEnvironmentKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = originalOpenAIEnvironmentKey;
  for (const store of stores.splice(0)) {
    if (store.db.open) store.close();
  }
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  })));
});

function database(path = join(mkdtempSync(join(tmpdir(), 'mun-pi-runtime-')), 'db.sqlite')): HarnessDatabase {
  const store = new HarnessDatabase(path);
  stores.push(store);
  return store;
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

async function fakeProvider(
  handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
): Promise<{ baseUrl: string }> {
  const server = createServer((request, response) => void handler(request, response));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fake provider did not bind a TCP port.');
  return { baseUrl: `http://127.0.0.1:${address.port}/v1` };
}

function writeResponsesStream(response: ServerResponse, text: string, requestId = 'resp_test'): void {
  const events = [
    { type: 'response.created', response: { id: requestId, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_test', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_test', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] } },
    { type: 'response.completed', response: { id: requestId, status: 'completed', output: [], usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } },
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': requestId });
  response.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`);
}

function providerInput(overrides: Partial<ProviderCallInput> = {}): ProviderCallInput {
  return {
    runSeed: 'runtime-test',
    delegateId: 'delegate-1',
    country: 'Kenya',
    reason: 'motion_intent',
    continuation: 0,
    opportunityId: 'opportunity-1',
    messages: [{ role: 'user', content: 'Respond.' }],
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 5_000,
    perRequestTimeoutMs: 2_000,
    maxAttempts: 1,
    ...overrides,
  };
}

function causeChainText(value: unknown): string {
  const seen = new Set<unknown>();
  const messages: string[] = [];
  let current = value;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    messages.push(current.message);
    current = current.cause;
  }
  return messages.join('\n');
}

describe('application-owned Pi provider runtime', () => {
  it('restores credential status and provider state from real SQLite after an application restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-pi-restart-'));
    const path = join(root, 'db.sqlite');
    const firstStore = database(path);
    const first = new PiProviderRuntime(firstStore, createCoreExtensionRegistry());
    await first.ready();

    await first.setCredential('openai', 'settings-openai-key');
    const persisted = firstStore.setting('provider.credential.openai');
    expect(persisted).toBeDefined();
    expect(await first.credentialStatus('openai')).toEqual({
      configured: true,
      source: 'settings',
      updatedAt: persisted?.updatedAt,
    });
    expect(first.credentialRevision('openai')).toBe(persisted?.updatedAt);
    firstStore.close();

    const secondStore = database(path);
    const second = new PiProviderRuntime(secondStore, createCoreExtensionRegistry());
    await second.ready();
    const providers = await second.listProviders();

    expect(await second.credentialStatus('openai')).toEqual({
      configured: true,
      source: 'settings',
      updatedAt: persisted?.updatedAt,
    });
    expect(providers.find(({ id }) => id === 'openai')).toMatchObject({
      id: 'openai',
      kind: 'builtin',
      credential: { configured: true, source: 'settings', updatedAt: persisted?.updatedAt },
      modelCount: expect.any(Number),
    });
    expect(providers.find(({ id }) => id === 'custom-openai')).toMatchObject({
      id: 'custom-openai',
      kind: 'custom',
      credential: { configured: false, source: 'none' },
      modelCount: 0,
    });
    expect(JSON.stringify(providers)).not.toContain('settings-openai-key');
  });

  it('resolves the environment credential before every request without rewriting the stored key', async () => {
    const requests: RecordedRequest[] = [];
    const provider = await fakeProvider(async (request, response) => {
      requests.push({
        path: request.url ?? '',
        authorization: request.headers.authorization,
        body: await readJson(request),
      });
      writeResponsesStream(response, 'ok', `resp_${requests.length}`);
    });
    const store = database();
    const runtime = new PiProviderRuntime(store, createCoreExtensionRegistry());
    await runtime.ready();
    await runtime.configureCustomProvider({
      baseUrl: provider.baseUrl,
      modelId: 'responses-model',
      protocol: 'openai-responses',
      apiKey: 'settings-custom-key',
    });
    const storedBefore = store.setting('provider.credential.custom-openai');
    process.env.MUN_CUSTOM_OPENAI_API_KEY = 'environment-custom-key';
    expect(await runtime.credentialStatus('custom-openai')).toEqual({
      configured: true,
      source: 'environment',
      updatedAt: storedBefore?.updatedAt,
    });

    const adapter = runtime.createAdapter('custom-openai', 'responses-model');
    const environmentResult = await adapter.complete(providerInput());
    delete process.env.MUN_CUSTOM_OPENAI_API_KEY;
    expect(await runtime.credentialStatus('custom-openai')).toEqual({
      configured: true,
      source: 'settings',
      updatedAt: storedBefore?.updatedAt,
    });
    const settingsResult = await adapter.complete(providerInput({ opportunityId: 'opportunity-2' }));

    expect(requests.map(({ path, authorization }) => ({ path, authorization }))).toEqual([
      { path: '/v1/responses', authorization: 'Bearer environment-custom-key' },
      { path: '/v1/responses', authorization: 'Bearer settings-custom-key' },
    ]);
    expect(store.setting('provider.credential.custom-openai')).toEqual(storedBefore);
    expect(store.setting('provider.custom-openai.config')?.value).not.toContain('settings-custom-key');
    const audit = JSON.stringify([environmentResult.rawRequest, environmentResult.rawResponse, settingsResult.rawRequest, settingsResult.rawResponse]);
    expect(audit).not.toContain('environment-custom-key');
    expect(audit).not.toContain('settings-custom-key');
    expect(audit).not.toContain('custom-openai-keyless-runtime');
  });

  it('fails a built-in provider without a credential before opening a paid request', async () => {
    const runtime = new PiProviderRuntime(database(), createCoreExtensionRegistry());
    await runtime.ready();
    const model = (await runtime.listModels('openai'))[0];
    if (model === undefined) throw new Error('The curated OpenAI provider needs a model fixture.');

    await expect(runtime.createAdapter('openai', model.id).complete(providerInput())).rejects.toMatchObject({
      code: 'provider_configuration',
    });
  });

  it('maps a real Pi HTTP failure from response metadata without retaining its body', async () => {
    const responseBodySecret = 'SENTINEL_RUNTIME_RESPONSE_BODY';
    const provider = await fakeProvider(async (request, response) => {
      await readJson(request);
      response.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '7',
        'x-request-id': 'request-runtime-rate-limit',
      });
      response.end(JSON.stringify({ error: { message: responseBodySecret } }));
    });
    const runtime = new PiProviderRuntime(database(), createCoreExtensionRegistry());
    await runtime.ready();
    await runtime.configureCustomProvider({
      baseUrl: provider.baseUrl,
      modelId: 'rate-limit-model',
      protocol: 'openai-responses',
    });

    const error = await runtime.createAdapter('custom-openai', 'rate-limit-model')
      .complete(providerInput())
      .catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: 'provider_rate_limited',
      status: 429,
      providerRequestId: 'request-runtime-rate-limit',
      retryAfterSeconds: 7,
    });
    expect((error as Error).message).not.toContain(responseBodySecret);
    expect(JSON.stringify(error)).not.toContain(responseBodySecret);
    expect(error).not.toHaveProperty('cause');
    expect(causeChainText(error)).not.toContain(responseBodySecret);
  });

  it('replaces and restores custom non-secret configuration while preserving its separate credential', async () => {
    const firstProvider = await fakeProvider(async (request, response) => {
      await readJson(request);
      writeResponsesStream(response, 'first');
    });
    const secondProvider = await fakeProvider(async (request, response) => {
      await readJson(request);
      writeResponsesStream(response, 'second');
    });
    const root = mkdtempSync(join(tmpdir(), 'mun-pi-custom-restart-'));
    const path = join(root, 'db.sqlite');
    const firstStore = database(path);
    const first = new PiProviderRuntime(firstStore, createCoreExtensionRegistry());
    await first.ready();
    await first.configureCustomProvider({
      baseUrl: firstProvider.baseUrl,
      modelId: 'first-model',
      modelName: 'First model',
      protocol: 'openai-responses',
      apiKey: 'persistent-custom-key',
    });
    await first.configureCustomProvider({
      baseUrl: secondProvider.baseUrl,
      modelId: 'second-model',
      modelName: 'Second model',
      protocol: 'openai-responses',
    });
    const credentialRow = firstStore.setting('provider.credential.custom-openai');
    const configRow = firstStore.setting('provider.custom-openai.config');
    expect(JSON.parse(configRow?.value ?? 'null')).toEqual({
      baseUrl: secondProvider.baseUrl,
      modelId: 'second-model',
      modelName: 'Second model',
      protocol: 'openai-responses',
    });
    expect(configRow?.value).not.toContain('persistent-custom-key');
    firstStore.close();

    const secondStore = database(path);
    const second = new PiProviderRuntime(secondStore, createCoreExtensionRegistry());
    await second.ready();
    const result = await second.createAdapter('generic-openai', 'second-model').complete(providerInput());

    expect(result.content).toBe('second');
    expect(secondStore.setting('provider.credential.custom-openai')).toEqual(credentialRow);
    expect(await second.customProviderConfiguration()).toEqual({
      baseUrl: secondProvider.baseUrl,
      modelId: 'second-model',
      modelName: 'Second model',
      protocol: 'openai-responses',
    });
    expect(await second.listModels('generic-openai')).toEqual([expect.objectContaining({
      id: 'second-model',
      name: 'Second model',
      api: 'openai-responses',
    })]);
  });

  it('canonicalizes legacy aliases and reads model-specific Pi reasoning levels', async () => {
    const runtime = new PiProviderRuntime(database(), createCoreExtensionRegistry());
    await runtime.ready();

    const models = await runtime.listModels('opencode-go-v1');
    const levels = await runtime.listReasoningLevels('opencode-go-v1', 'minimax-m3');
    const adapter = runtime.createAdapter('opencode-go-v1', 'minimax-m3');

    expect(models[0]).toEqual({
      id: 'minimax-m3',
      name: 'MiniMax-M3',
      api: 'anthropic-messages',
      contextWindow: 1_000_000,
      maxTokens: 131_072,
      reasoning: true,
    });
    expect(levels).toEqual(['off', 'minimal', 'low', 'medium', 'high']);
    expect(adapter.id).toBe('opencode-go');
  });

  it('keeps the custom provider origin lock when the adapter passes a caller fetch', async () => {
    let redirectTargetHits = 0;
    const target = await fakeProvider((_request, response) => {
      redirectTargetHits += 1;
      writeResponsesStream(response, 'unsafe');
    });
    const redirector = await fakeProvider(async (request, response) => {
      await readJson(request);
      response.writeHead(307, { location: `${target.baseUrl}/responses` });
      response.end();
    });
    const runtime = new PiProviderRuntime(database(), createCoreExtensionRegistry());
    await runtime.ready();
    await runtime.configureCustomProvider({
      baseUrl: redirector.baseUrl,
      modelId: 'redirect-model',
      protocol: 'openai-responses',
    });
    let delegatedFetches = 0;
    const delegate: typeof fetch = async (input, init) => {
      delegatedFetches += 1;
      return globalThis.fetch(input, init);
    };
    const adapter = runtime.createAdapter('custom-openai', 'redirect-model', { fetch: delegate });

    await expect(adapter.complete(providerInput())).rejects.toMatchObject({ code: 'provider_request_rejected' });
    expect(delegatedFetches).toBe(1);
    expect(redirectTargetHits).toBe(0);
  });
});
