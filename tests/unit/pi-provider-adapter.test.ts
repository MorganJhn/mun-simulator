import {
  ModelsError,
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  type Model,
  type Models,
  type ModelsSimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';
import {
  PiProviderAdapter,
  ProviderHttpError,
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

function fakeModels(streamSimple: FakeStream, selectedModel: Model<Api> | null = MODEL): Pick<Models, 'getModel' | 'streamSimple'> {
  return {
    getModel: (providerId, modelId) => providerId === 'test-provider' && modelId === 'test-model' ? selectedModel ?? undefined : undefined,
    streamSimple,
  };
}

function successfulStream(finalMessage = message()): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  stream.push({ type: 'done', reason: 'stop', message: finalMessage });
  return stream;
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

describe('PiProviderAdapter', () => {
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
