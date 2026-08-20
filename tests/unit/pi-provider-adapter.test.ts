import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  InMemoryCredentialStore,
  ModelsError,
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type Models,
  type ModelsSimpleStreamOptions,
  type Provider,
} from '@earendil-works/pi-ai';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import { googleVertexProvider } from '@earendil-works/pi-ai/providers/google-vertex';
import { describe, expect, it, vi } from 'vitest';
import {
  PiAssistantMessageError,
  PiProviderAdapter,
  ProviderHttpError,
  toProviderCallResult,
  type ProviderCallInput,
} from '../../packages/providers/src/index.js';

const MODEL: Model<'openai-responses'> = {
  id: 'test-model',
  name: 'Test model',
  api: 'openai-responses',
  provider: 'test-provider',
  baseUrl: 'https://models.example/v1',
  reasoning: true,
  thinkingLevelMap: { off: null, high: 'high' },
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 32_768,
  maxTokens: 4_096,
};

function message(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    api: 'openai-responses',
    provider: 'test-provider',
    model: 'test-model',
    responseId: 'resp_test',
    usage: {
      input: 11,
      output: 7,
      cacheRead: 3,
      cacheWrite: 0,
      totalTokens: 21,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 0,
    ...overrides,
  };
}

type FakeStream = (
  model: Model<Api>,
  context: Context,
  options: ModelsSimpleStreamOptions | undefined,
) => AssistantMessageEventStream;

function fakeModels(
  streamSimple: FakeStream,
  selectedModel: Model<Api> | null = MODEL,
): Pick<Models, 'getAuth' | 'getModel' | 'getProvider'> {
  const provider: Provider = {
    id: 'test-provider',
    name: 'Test provider',
    auth: {
      apiKey: {
        name: 'Fake test key',
        resolve: async () => ({ auth: { apiKey: 'fake-test-key' }, source: 'fake test auth' }),
      },
    },
    getModels: () => selectedModel === null ? [] : [selectedModel],
    stream: (model, context, options) => streamSimple(model, context, options),
    streamSimple: (model, context, options) => streamSimple(model, context, options),
  };
  return {
    getAuth: async () => ({ auth: { apiKey: 'fake-test-key' }, source: 'fake test auth' }),
    getModel: (providerId, modelId) => providerId === 'test-provider' && modelId === 'test-model' ? selectedModel ?? undefined : undefined,
    getProvider: (providerId) => providerId === provider.id ? provider : undefined,
  };
}

function successfulStream(finalMessage = message()): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'done', reason: 'stop', message: finalMessage });
  return stream;
}

const setupStreams = {
  stream: () => successfulStream(),
  streamSimple: () => successfulStream(),
};

function setupModel(provider: string, api: string): Model<Api> {
  return {
    ...MODEL,
    id: 'setup-model',
    name: 'Setup model',
    provider,
    api,
  };
}

function baseInput(overrides: Partial<ProviderCallInput> = {}): ProviderCallInput {
  return {
    runSeed: 'seed',
    delegateId: 'delegate-1',
    country: 'Kenya',
    reason: 'motion_intent',
    continuation: 0,
    opportunityId: 'opportunity-1',
    messages: [{ role: 'system', content: 'Follow the rules.' }, { role: 'user', content: 'Respond.' }],
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 60_000,
    perRequestTimeoutMs: 30_000,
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

interface LocalFailureServer {
  baseUrl: string;
  close(): Promise<void>;
}

async function startFailureServer(input: {
  status: number;
  requestId: string;
  bodySecret: string;
  headerSecret: string;
  retryAfter?: string;
  delayMs?: number;
}): Promise<LocalFailureServer> {
  const server = createServer((_request, response) => {
    setTimeout(() => {
      response.writeHead(input.status, {
        'content-type': 'application/json',
        'x-request-id': input.requestId,
        'x-private-provider-header': input.headerSecret,
        ...(input.retryAfter === undefined ? {} : { 'retry-after': input.retryAfter }),
      });
      response.end(JSON.stringify({
        error: {
          code: input.status,
          status: 'LOCAL_TEST_FAILURE',
          message: input.bodySecret,
        },
      }));
    }, input.delayMs ?? 0);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => closeServer(server),
  };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

function adapterForLocalProvider(provider: Provider, baseUrl: string): PiProviderAdapter {
  const selected = provider.getModels()[0];
  if (selected === undefined) throw new Error(`Provider ${provider.id} needs a model fixture.`);
  const localModel = { ...selected, baseUrl };
  const localProvider: Provider = {
    ...provider,
    getModels: () => [localModel],
  };
  const models = createModels();
  models.setProvider(localProvider);
  return new PiProviderAdapter({
    models,
    providerId: localProvider.id,
    modelId: localModel.id,
    resolveCredential: async () => 'local-test-key',
  });
}

describe('PiProviderAdapter', () => {
  it('does not pass an incompatible fetch through the real pinned Pi Google transport', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn<typeof fetch>(async () => {
      const event = {
        responseId: 'google-response-id',
        candidates: [{
          content: { role: 'model', parts: [{ text: 'google-ok' }] },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
      };
      return new Response(`data: ${JSON.stringify(event)}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    try {
      const provider = googleProvider();
      const googleModel = provider.getModels()[0];
      if (googleModel === undefined) throw new Error('The pinned Google provider needs a model fixture.');
      const models = createModels();
      models.setProvider(provider);
      const adapter = new PiProviderAdapter({
        models,
        providerId: provider.id,
        modelId: googleModel.id,
        resolveCredential: async () => 'google-test-key',
      });

      const result = await adapter.complete(baseInput({ maxAttempts: 1 }));

      expect(result).toMatchObject({
        content: 'google-ok',
        providerRequestId: 'google-response-id',
        finishReason: 'stop',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('captures concurrent real Google and Vertex HTTP failures without global fetch mutation or context leakage', async () => {
    const servers = await Promise.all([
      startFailureServer({
        status: 401,
        requestId: 'google-auth-request',
        bodySecret: 'SENTINEL_GOOGLE_401_BODY',
        headerSecret: 'SENTINEL_GOOGLE_401_HEADER',
        delayMs: 35,
      }),
      startFailureServer({
        status: 429,
        requestId: 'google-rate-request',
        bodySecret: 'SENTINEL_GOOGLE_429_BODY',
        headerSecret: 'SENTINEL_GOOGLE_429_HEADER',
        retryAfter: '13',
        delayMs: 25,
      }),
      startFailureServer({
        status: 403,
        requestId: 'vertex-auth-request',
        bodySecret: 'SENTINEL_VERTEX_403_BODY',
        headerSecret: 'SENTINEL_VERTEX_403_HEADER',
        delayMs: 15,
      }),
      startFailureServer({
        status: 503,
        requestId: 'vertex-down-request',
        bodySecret: 'SENTINEL_VERTEX_503_BODY',
        headerSecret: 'SENTINEL_VERTEX_503_HEADER',
        retryAfter: '17',
      }),
    ]);
    const originalFetch = globalThis.fetch;
    try {
      const adapters = [
        adapterForLocalProvider(googleProvider(), servers[0].baseUrl),
        adapterForLocalProvider(googleProvider(), servers[1].baseUrl),
        adapterForLocalProvider(googleVertexProvider(), servers[2].baseUrl),
        adapterForLocalProvider(googleVertexProvider(), servers[3].baseUrl),
      ];

      const errors = await Promise.all(adapters.map(async (adapter) => adapter.complete(baseInput({ maxAttempts: 1 }))
        .catch((error: unknown) => error)));

      expect(globalThis.fetch).toBe(originalFetch);
      expect(errors[0]).toMatchObject({
        code: 'provider_configuration',
        status: 401,
        providerRequestId: 'google-auth-request',
      });
      expect(errors[1]).toMatchObject({
        code: 'provider_rate_limited',
        status: 429,
        providerRequestId: 'google-rate-request',
        retryAfterSeconds: 13,
      });
      expect(errors[2]).toMatchObject({
        code: 'provider_configuration',
        status: 403,
        providerRequestId: 'vertex-auth-request',
      });
      expect(errors[3]).toMatchObject({
        code: 'provider_unavailable',
        status: 503,
        providerRequestId: 'vertex-down-request',
        retryAfterSeconds: 17,
      });
      const serialized = JSON.stringify(errors);
      expect(serialized).not.toContain('SENTINEL_');
      for (const error of errors) {
        expect(error).not.toHaveProperty('cause');
        expect(causeChainText(error)).not.toContain('SENTINEL_');
      }
    } finally {
      await Promise.all(servers.map(async (server) => server.close()));
    }
  });

  it('does not reuse an earlier Google HTTP response when its final Pi retry fails at transport', async () => {
    let attempts = 0;
    const server = createServer((_request, response) => {
      attempts += 1;
      if (attempts === 1) {
        response.writeHead(429, {
          'content-type': 'application/json',
          'x-request-id': 'stale-google-request',
        });
        response.end(JSON.stringify({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'SENTINEL_STALE_GOOGLE_BODY',
          },
        }));
        return;
      }
      response.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const adapter = adapterForLocalProvider(googleProvider(), `http://127.0.0.1:${address.port}`);
    try {
      const error = await adapter.complete(baseInput({ maxAttempts: 2 })).catch((caught: unknown) => caught);

      expect(attempts).toBe(2);
      expect(error).toMatchObject({
        code: 'provider_transport',
        status: undefined,
        providerRequestId: undefined,
      });
      expect(error).not.toHaveProperty('cause');
      expect(causeChainText(error)).not.toContain('SENTINEL_STALE_GOOGLE_BODY');
    } finally {
      await closeServer(server);
    }
  });

  it('resolves and refreshes real Pi OAuth auth exactly once per adapter request', async () => {
    const providerId = 'oauth-refresh-provider';
    const model = setupModel(providerId, 'setup-api');
    const credentials = new InMemoryCredentialStore();
    await credentials.modify(providerId, async () => ({
      type: 'oauth',
      refresh: 'refresh-token',
      access: 'expired-access',
      expires: 0,
    }));
    let refreshCalls = 0;
    let toAuthCalls = 0;
    const models = createModels({ credentials });
    models.setProvider(createProvider({
      id: providerId,
      auth: {
        oauth: {
          name: 'Test OAuth',
          login: async () => { throw new Error('Login is not used by this test.'); },
          refresh: async (credential) => {
            refreshCalls += 1;
            return {
              ...credential,
              access: `refreshed-access-${refreshCalls}`,
              expires: Date.now() + 60_000,
            };
          },
          toAuth: async (credential) => {
            toAuthCalls += 1;
            return { apiKey: credential.access };
          },
        },
      },
      models: [model],
      api: setupStreams,
    }));
    const adapter = new PiProviderAdapter({ models, providerId, modelId: model.id });

    await expect(adapter.complete(baseInput())).resolves.toMatchObject({ content: 'ok' });
    await expect(credentials.read(providerId)).resolves.toMatchObject({ access: 'refreshed-access-1' });
    expect(refreshCalls).toBe(1);
    expect(toAuthCalls).toBe(1);
  });

  it('maps a real Pi Models missing-auth setup failure to provider configuration', async () => {
    const providerId = 'missing-auth-provider';
    const model = setupModel(providerId, 'setup-api');
    const models = createModels();
    models.setProvider(createProvider({
      id: providerId,
      auth: { apiKey: { name: 'Missing test key', resolve: async () => undefined } },
      models: [model],
      api: setupStreams,
    }));
    const adapter = new PiProviderAdapter({ models, providerId, modelId: model.id });

    await expect(adapter.complete(baseInput())).rejects.toMatchObject({ code: 'provider_configuration' });
  });

  it('maps a real Pi Models provider setup race to provider configuration', async () => {
    const providerId = 'removed-provider';
    const model = setupModel(providerId, 'setup-api');
    const models = createModels();
    models.setProvider(createProvider({
      id: providerId,
      auth: {
        apiKey: {
          name: 'Test key',
          resolve: async ({ credential }) => credential?.key
            ? { auth: { apiKey: credential.key }, source: 'test key' }
            : undefined,
        },
      },
      models: [model],
      api: setupStreams,
    }));
    const adapter = new PiProviderAdapter({
      models,
      providerId,
      modelId: model.id,
      resolveCredential: async () => {
        models.deleteProvider(providerId);
        return 'test-key';
      },
    });

    await expect(adapter.complete(baseInput())).rejects.toMatchObject({ code: 'provider_configuration' });
  });

  it('maps a real Pi Models missing-API setup failure to request rejection', async () => {
    const providerId = 'missing-api-provider';
    const model = setupModel(providerId, 'missing-api');
    const models = createModels();
    models.setProvider(createProvider({
      id: providerId,
      auth: { apiKey: { name: 'Keyless test', resolve: async () => ({ auth: {}, source: 'keyless' }) } },
      models: [model],
      api: { 'implemented-api': setupStreams },
    }));
    const adapter = new PiProviderAdapter({ models, providerId, modelId: model.id });

    await expect(adapter.complete(baseInput())).rejects.toMatchObject({ code: 'provider_request_rejected' });
  });

  it('preserves only safe terminal fields and diagnostic codes from a real Pi Models stream', async () => {
    const providerId = 'diagnostic-provider';
    const model = setupModel(providerId, 'diagnostic-api');
    const secret = 'SENTINEL_DIAGNOSTIC_BODY';
    const terminal = message({
      api: model.api,
      provider: providerId,
      model: model.id,
      stopReason: 'error',
      rawStopReason: 'MODEL_INVALID',
      errorMessage: secret,
      diagnostics: [{
        type: 'models_setup_failure',
        timestamp: 1,
        error: { name: 'ModelsError', message: secret, stack: secret, code: 'stream' },
        details: { body: secret },
      }],
    });
    const diagnosticStreams = {
      stream: () => {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'error' as const, reason: 'error' as const, error: terminal });
        return stream;
      },
      streamSimple: () => {
        const stream = createAssistantMessageEventStream();
        stream.push({ type: 'error' as const, reason: 'error' as const, error: terminal });
        return stream;
      },
    };
    const models = createModels();
    models.setProvider(createProvider({
      id: providerId,
      auth: { apiKey: { name: 'Keyless test', resolve: async () => ({ auth: {}, source: 'keyless' }) } },
      models: [model],
      api: diagnosticStreams,
    }));
    const result = await models.streamSimple(model, { messages: [] }).result();

    const error = (() => {
      try {
        toProviderCallResult(result);
        return undefined;
      } catch (caught) {
        return caught;
      }
    })();

    expect(error).toBeInstanceOf(PiAssistantMessageError);
    expect(error).toMatchObject({
      api: 'diagnostic-api',
      provider: providerId,
      model: model.id,
      rawStopReason: 'MODEL_INVALID',
      diagnostics: [{ type: 'models_setup_failure', code: 'stream' }],
    });
    expect(JSON.stringify((error as PiAssistantMessageError).diagnostics)).not.toContain(secret);
  });

  it('maps a terminal Models diagnostic code without reading its provider message text', async () => {
    const providerId = 'diagnostic-auth-provider';
    const model = setupModel(providerId, 'diagnostic-auth-api');
    const secret = 'SENTINEL_DIAGNOSTIC_AUTH_BODY';
    const terminal = message({
      api: model.api,
      provider: providerId,
      model: model.id,
      stopReason: 'error',
      errorMessage: secret,
      diagnostics: [{
        type: 'models_setup_failure',
        timestamp: 1,
        error: { name: 'ModelsError', message: secret, code: 'auth' },
      }],
    });
    const errorStream = (): AssistantMessageEventStream => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'error', reason: 'error', error: terminal });
      return stream;
    };
    const models = createModels();
    models.setProvider(createProvider({
      id: providerId,
      auth: { apiKey: { name: 'Keyless test', resolve: async () => ({ auth: {}, source: 'keyless' }) } },
      models: [model],
      api: { stream: errorStream, streamSimple: errorStream },
    }));
    const adapter = new PiProviderAdapter({ models, providerId, modelId: model.id });

    const error = await adapter.complete(baseInput()).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: 'provider_configuration' });
    expect(causeChainText(error)).not.toContain(secret);
  });

  it('selects the configured model and passes one Pi-owned retry budget with a deadline-clamped request', async () => {
    let nowMs = 10_000;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const customFetch = vi.fn<typeof fetch>();
    let selected: Model<Api> | undefined;
    let context: Context | undefined;
    let options: ModelsSimpleStreamOptions | undefined;
    let calls = 0;
    const models = fakeModels((model, requestContext, requestOptions) => {
      calls += 1;
      selected = model;
      context = requestContext;
      options = requestOptions;
      return successfulStream();
    });
    const adapter = new PiProviderAdapter({
      models,
      providerId: 'test-provider',
      modelId: 'test-model',
      resolveCredential: async () => {
        nowMs = 10_100;
        return 'environment-key';
      },
      fetch: customFetch,
    });

    try {
      const result = await adapter.complete(baseInput({
        deadlineAt: 10_450,
        perRequestTimeoutMs: 2_000,
        maxAttempts: 4,
        maxOutputTokens: 321,
        reasoningEffort: 'high',
        correlationId: 'correlation-1',
      }));

      expect(result.content).toBe('ok');
      expect(calls).toBe(1);
      expect(selected).toBe(MODEL);
      expect(context).toMatchObject({ systemPrompt: 'Follow the rules.', messages: [{ role: 'user', content: 'Respond.' }] });
      expect(options).toMatchObject({
        apiKey: 'environment-key',
        reasoning: 'high',
        maxTokens: 321,
        maxRetries: 3,
        timeoutMs: 350,
        sessionId: 'correlation-1',
        fetch: expect.any(Function),
      });
      expect(options?.fetch).not.toBe(customFetch);
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      expect(options?.signal?.aborted).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  it('converts tools, stream events, and the terminal Pi message without reassembling a second result', async () => {
    const events: Array<{ channel: string; content: string }> = [];
    const finalMessage = message({
      content: [
        { type: 'thinking', thinking: 'consider' },
        { type: 'text', text: 'answer' },
        { type: 'toolCall', id: 'call-1', name: 'read_notes', arguments: { scope: 'public' } },
      ],
      stopReason: 'toolUse',
    });
    let context: Context | undefined;
    const models = fakeModels((_model, requestContext) => {
      context = requestContext;
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'text_delta', contentIndex: 1, delta: 'ans', partial: finalMessage });
      stream.push({ type: 'thinking_delta', contentIndex: 0, delta: 'con', partial: finalMessage });
      stream.push({ type: 'toolcall_start', contentIndex: 2, partial: finalMessage });
      stream.push({ type: 'done', reason: 'toolUse', message: finalMessage });
      return stream;
    });
    const adapter = new PiProviderAdapter({ models, providerId: 'test-provider', modelId: 'test-model' });

    const result = await adapter.complete(baseInput({
      onEvent: (event) => events.push(event),
      tools: [{
        type: 'function',
        function: {
          name: 'read_notes',
          description: 'Read notes.',
          strict: true,
          parameters: { type: 'object', properties: { scope: { type: 'string' } }, required: ['scope'] },
        },
      }],
    }));

    expect(context?.tools).toEqual([expect.objectContaining({
      name: 'read_notes',
      constrainedSampling: { type: 'json_schema', strict: 'require' },
    })]);
    expect(events).toEqual([
      { channel: 'output', content: 'ans' },
      { channel: 'reasoning', content: 'con' },
      { channel: 'tool', content: 'read_notes' },
    ]);
    expect(result).toMatchObject({
      content: 'answer',
      toolCalls: [{ id: 'call-1', name: 'read_notes', arguments: { scope: 'public' } }],
      usage: { inputTokens: 11, outputTokens: 7, cachedTokens: 3 },
      finishReason: 'tool_calls',
      providerRequestId: 'resp_test',
      exposedReasoning: 'consider',
    });
  });

  it('aborts the Pi request and closes the iterator when the stream consumer throws', async () => {
    const partial = message({
      content: [{ type: 'text', text: 'first' }],
      stopReason: 'pending',
    });
    let requestSignal: AbortSignal | undefined;
    let iteratorClosed = false;
    let laterRetryStarted = false;
    const delivered: string[] = [];
    const models = fakeModels((_model, _context, options) => {
      requestSignal = options?.signal;
      const retryTimer = setTimeout(() => {
        laterRetryStarted = true;
      }, 20);
      options?.signal?.addEventListener('abort', () => clearTimeout(retryTimer), { once: true });
      let nextCalls = 0;
      const iterator: AsyncIterator<AssistantMessageEvent> = {
        next: async () => {
          nextCalls += 1;
          if (nextCalls === 1) {
            return {
              done: false,
              value: { type: 'text_delta', contentIndex: 0, delta: 'first', partial },
            };
          }
          return new Promise<IteratorResult<AssistantMessageEvent>>(() => undefined);
        },
        return: async () => {
          iteratorClosed = true;
          return { done: true, value: undefined };
        },
      };
      return {
        [Symbol.asyncIterator]: () => iterator,
        result: () => new Promise<AssistantMessage>(() => undefined),
      } as AssistantMessageEventStream;
    });
    const adapter = new PiProviderAdapter({ models, providerId: 'test-provider', modelId: 'test-model' });

    const error = await adapter.complete(baseInput({
      onEvent: (event) => {
        delivered.push(event.content);
        throw new Error('consumer callback failed');
      },
    })).catch((caught: unknown) => caught);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(error).toMatchObject({ code: 'provider_transport' });
    expect(delivered).toEqual(['first']);
    expect(requestSignal?.aborted).toBe(true);
    expect(iteratorClosed).toBe(true);
    expect(laterRetryStarted).toBe(false);
  });

  it('stores only normalized redacted request and response audit metadata', async () => {
    const secret = 'SENTINEL_PROVIDER_SECRET';
    const keylessSentinel = 'custom-openai-keyless-runtime';
    const auditModel: Model<'openai-responses'> = {
      ...MODEL,
      baseUrl: `https://operator:${secret}@models.example/v1?api_key=${secret}#fragment`,
    };
    const models = fakeModels((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        await options?.onPayload?.({
          prompt: 'safe',
          Authorization: `Bearer ${secret}`,
          nested: { api_key: secret },
          accidentalEcho: keylessSentinel,
        }, auditModel);
        await options?.onResponse?.({
          status: 200,
          headers: {
            'content-type': 'text/event-stream',
            'x-request-id': 'request-safe',
            authorization: `Bearer ${secret}`,
            'x-echo': keylessSentinel,
          },
        }, auditModel);
        const finalMessage = message();
        delete finalMessage.responseId;
        stream.push({ type: 'done', reason: 'stop', message: finalMessage });
      })();
      return stream;
    }, auditModel);
    const adapter = new PiProviderAdapter({ models, providerId: 'test-provider', modelId: 'test-model' });

    const result = await adapter.complete(baseInput());
    const serialized = JSON.stringify({ request: result.rawRequest, response: result.rawResponse });

    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(keylessSentinel);
    expect(result.rawRequest).toMatchObject({
      provider: 'test-provider',
      model: { id: 'test-model', api: 'openai-responses', baseUrl: 'https://models.example/v1' },
      payload: { prompt: 'safe', Authorization: '[REDACTED]', nested: { api_key: '[REDACTED]' } },
    });
    expect(result.rawResponse).toMatchObject({
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'x-request-id': 'request-safe' },
      assistant: { stopReason: 'stop', responseId: null },
    });
    expect(result.providerRequestId).toBe('request-safe');
    expect(result.rawResponse).not.toHaveProperty('body');
  });

  it.each([
    [401, 'provider_configuration'],
    [408, 'provider_timeout'],
    [429, 'provider_rate_limited'],
    [503, 'provider_unavailable'],
    [422, 'provider_request_rejected'],
  ] as const)('maps HTTP %i from Pi response metadata to %s without response text', async (status, code) => {
    const models = fakeModels((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        await options?.onResponse?.({ status, headers: { 'x-request-id': 'request-error', 'retry-after': '12' } }, MODEL);
        const failed = message({ stopReason: 'error', errorMessage: 'raw response body: SENTINEL_HTTP_BODY' });
        stream.push({ type: 'error', reason: 'error', error: failed });
      })();
      return stream;
    });
    const adapter = new PiProviderAdapter({ models, providerId: 'test-provider', modelId: 'test-model' });

    const error = await adapter.complete(baseInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ProviderHttpError);
    expect(error).toMatchObject({ code, status, providerRequestId: 'request-error', retryAfterSeconds: 12 });
    expect((error as Error).message).not.toContain('SENTINEL_HTTP_BODY');
    expect(error).not.toHaveProperty('cause');
    expect(causeChainText(error)).not.toContain('SENTINEL_HTTP_BODY');
  });

  it('sanitizes an already typed provider error instead of retaining its unsafe cause', async () => {
    const secret = 'SENTINEL_TYPED_PROVIDER_CAUSE';
    const failure = new ProviderHttpError(
      'provider_unavailable',
      'safe outer message',
      { status: 503, providerRequestId: 'typed-request-id' },
      { cause: new Error(secret) },
    );
    const adapter = new PiProviderAdapter({
      models: fakeModels(() => { throw failure; }),
      providerId: 'test-provider',
      modelId: 'test-model',
    });

    const error = await adapter.complete(baseInput()).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      code: 'provider_unavailable',
      status: 503,
      providerRequestId: 'typed-request-id',
    });
    expect(error).not.toHaveProperty('cause');
    expect(causeChainText(error)).not.toContain(secret);
  });

  it('classifies a non-2xx response captured at the Pi fetch boundary when Pi omits onResponse', async () => {
    const delegate = vi.fn<typeof fetch>(async () => new Response('SENTINEL_HTTP_BODY', {
      status: 429,
      headers: { 'retry-after': '9', 'x-request-id': 'request-fetch-error' },
    }));
    const models = fakeModels((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        await options?.onPayload?.({ prompt: 'safe' }, MODEL);
        await options?.fetch?.('https://models.example/v1/responses');
        stream.push({
          type: 'error',
          reason: 'error',
          error: message({ stopReason: 'error', errorMessage: 'Pi formatted provider failure' }),
        });
      })();
      return stream;
    });
    const adapter = new PiProviderAdapter({
      models,
      providerId: 'test-provider',
      modelId: 'test-model',
      fetch: delegate,
    });

    const error = await adapter.complete(baseInput()).catch((caught: unknown) => caught);

    expect(delegate).toHaveBeenCalledOnce();
    expect(error).toBeInstanceOf(ProviderHttpError);
    expect(error).toMatchObject({
      code: 'provider_rate_limited',
      status: 429,
      providerRequestId: 'request-fetch-error',
      retryAfterSeconds: 9,
    });
    expect((error as Error).message).not.toContain('SENTINEL_HTTP_BODY');
  });

  it('preserves a structured fetch timeout after Pi converts it to a terminal assistant error', async () => {
    const timeout = Object.assign(new Error('SENTINEL_TIMEOUT_DETAIL'), { name: 'TimeoutError' });
    const delegate = vi.fn<typeof fetch>(async () => { throw timeout; });
    const models = fakeModels((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        await options?.fetch?.('https://models.example/v1/responses').catch(() => undefined);
        stream.push({
          type: 'error',
          reason: 'error',
          error: message({ stopReason: 'error', errorMessage: 'Pi formatted timeout' }),
        });
      })();
      return stream;
    });
    const adapter = new PiProviderAdapter({
      models,
      providerId: 'test-provider',
      modelId: 'test-model',
      fetch: delegate,
    });

    const error = await adapter.complete(baseInput()).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: 'provider_timeout' });
    expect((error as Error).message).not.toContain('SENTINEL_TIMEOUT_DETAIL');
  });

  it('classifies the final Pi retry attempt instead of reusing an earlier HTTP response', async () => {
    const models = fakeModels((_model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      void (async () => {
        await options?.onPayload?.({ attempt: 1 }, MODEL);
        await options?.onResponse?.({ status: 429, headers: {} }, MODEL);
        await options?.onPayload?.({ attempt: 2 }, MODEL);
        stream.push({
          type: 'error',
          reason: 'error',
          error: message({ stopReason: 'error', errorMessage: 'final transport failure' }),
        });
      })();
      return stream;
    });
    const adapter = new PiProviderAdapter({ models, providerId: 'test-provider', modelId: 'test-model' });

    await expect(adapter.complete(baseInput())).rejects.toMatchObject({ code: 'provider_transport' });
  });

  it.each([
    [new ModelsError('auth', 'secret auth failure'), 'provider_configuration'],
    [Object.assign(new TypeError('network detail'), { cause: undefined }), 'provider_transport'],
    [Object.assign(new Error('timeout detail'), { name: 'TimeoutError' }), 'provider_timeout'],
    [Object.assign(new Error('structured body detail'), { statusCode: 429 }), 'provider_rate_limited'],
  ] as const)('maps structured Pi/transport failures without message-text classification', async (failure, code) => {
    const models = fakeModels(() => { throw failure; });
    const adapter = new PiProviderAdapter({ models, providerId: 'test-provider', modelId: 'test-model' });

    const error = await adapter.complete(baseInput()).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ProviderHttpError);
    expect(error).toMatchObject({ code });
    expect((error as Error).message).not.toContain(failure.message);
  });

  it('rejects a missing model as provider configuration before opening a Pi stream', async () => {
    const streamSimple = vi.fn<FakeStream>();
    const adapter = new PiProviderAdapter({
      models: fakeModels(streamSimple, null),
      providerId: 'test-provider',
      modelId: 'test-model',
    });

    await expect(adapter.complete(baseInput())).rejects.toMatchObject({ code: 'provider_configuration' });
    expect(streamSimple).not.toHaveBeenCalled();
  });

  it('keeps a terminal Pi abort timeout-classified even when no request payload was observed', async () => {
    const models = fakeModels(() => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'error', reason: 'aborted', error: message({ stopReason: 'aborted' }) });
      return stream;
    });
    const adapter = new PiProviderAdapter({ models, providerId: 'test-provider', modelId: 'test-model' });

    await expect(adapter.complete(baseInput())).rejects.toMatchObject({ code: 'provider_timeout' });
  });

  it('propagates external cancellation and aborts the signal handed to Pi', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Operator stopped the attempt.', 'AbortError');
    let requestSignal: AbortSignal | undefined;
    const models = fakeModels((_model, _context, options) => {
      requestSignal = options?.signal;
      return createAssistantMessageEventStream();
    });
    const adapter = new PiProviderAdapter({ models, providerId: 'test-provider', modelId: 'test-model' });

    const completion = adapter.complete(baseInput({ signal: controller.signal }));
    setTimeout(() => controller.abort(reason), 0);

    await expect(completion).rejects.toBe(reason);
    expect(requestSignal?.aborted).toBe(true);
  });

  it('keeps the absolute opportunity deadline authoritative', async () => {
    let requestSignal: AbortSignal | undefined;
    const models = fakeModels((_model, _context, options) => {
      requestSignal = options?.signal;
      return createAssistantMessageEventStream();
    });
    const adapter = new PiProviderAdapter({ models, providerId: 'test-provider', modelId: 'test-model' });

    await expect(adapter.complete(baseInput({ deadlineAt: Date.now() + 15, perRequestTimeoutMs: 5_000 }))).rejects.toMatchObject({
      name: 'OpportunityDeadlineExceededError',
      code: 'provider_timeout',
    });
    expect(requestSignal?.aborted).toBe(true);
  });

  it('aborts an idle Pi stream with the stable timeout code', async () => {
    let requestSignal: AbortSignal | undefined;
    const models = fakeModels((_model, _context, options) => {
      requestSignal = options?.signal;
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'start', partial: message({ stopReason: 'pending' }) });
      return stream;
    });
    const adapter = new PiProviderAdapter({ models, providerId: 'test-provider', modelId: 'test-model' });

    await expect(adapter.complete(baseInput({
      onEvent: () => undefined,
      streamingIdleTimeoutMs: 15,
    }))).rejects.toMatchObject({ code: 'provider_timeout' });
    expect(requestSignal?.aborted).toBe(true);
  });

  it('labels its UTF-8 byte heuristic instead of presenting it as exact', async () => {
    const adapter = new PiProviderAdapter({
      models: fakeModels(() => successfulStream()),
      providerId: 'test-provider',
      modelId: 'test-model',
    });

    await expect(adapter.countTokens({ text: 'aé' })).resolves.toEqual({ tokens: 2, method: 'byte_estimated' });
  });
});
