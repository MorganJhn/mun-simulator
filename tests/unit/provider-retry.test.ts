import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream, createModels, createProvider, type Model } from '@earendil-works/pi-ai';
import { PiProviderAdapter } from '../../packages/providers/src/pi/adapter.js';
import type { ProviderCallInput } from '../../packages/providers/src/types.js';

/**
 * Pi retry config — Pi owns the retry budget via ModelsSimpleStreamOptions.
 * The adapter derives maxRetries = maxAttempts-1 and clamps timeoutMs to the
 * absolute opportunity deadline. This replaces the old OpenCodeGoAdapter unified
 * retry engine which had its own backoff.
 */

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
  contextWindow: 32768,
  maxTokens: 4096,
};

function baseInput(overrides: Partial<ProviderCallInput> = {}): ProviderCallInput {
  return {
    runSeed: 'seed',
    delegateId: 'delegate-1',
    country: 'Test',
    reason: 'motion_intent',
    continuation: 0,
    opportunityId: 'opp-1',
    messages: [{ role: 'user', content: 'Respond.' }],
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 60_000,
    perRequestTimeoutMs: 30_000,
    ...overrides,
  };
}

describe('Pi retry config (replaces §5 OpenCodeGoAdapter engine)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('derives maxRetries from maxAttempts and clamps timeoutMs to deadline', async () => {
    let captured: { maxRetries?: number; timeoutMs?: number } | undefined;
    const models = createModels();
    const provider = createProvider({
      id: 'test-provider',
      auth: { apiKey: { name: 'k', resolve: async () => ({ auth: { apiKey: 'k' }, source: 's' }) } },
      models: [MODEL],
      api: {
        stream: () => {
          const s = createAssistantMessageEventStream();
          s.push({ type: 'done', reason: 'stop', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], api: MODEL.api, provider: MODEL.provider, model: MODEL.id, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: 0 } as any });
          return s;
        },
        streamSimple: (model, _ctx, opts) => {
          captured = { maxRetries: (opts as any).maxRetries, timeoutMs: (opts as any).timeoutMs };
          const s = createAssistantMessageEventStream();
          s.push({ type: 'done', reason: 'stop', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], api: model.api, provider: (model as any).provider, model: model.id, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: 0 } as any });
          return s;
        },
      },
    });
    models.setProvider(provider);
    const adapter = new PiProviderAdapter({ models, providerId: 'test-provider', modelId: 'test-model' });
    let nowMs = 10_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    try {
      const promise = adapter.complete(baseInput({ deadlineAt: 10_350, perRequestTimeoutMs: 2000, maxAttempts: 4 }));
      await vi.advanceTimersByTimeAsync(10);
      await promise;
      expect(captured?.maxRetries).toBe(3);
      // deadline 10_350 - now 10_000 = 350 clamped below perRequestTimeout 2000
      expect(captured?.timeoutMs).toBe(350);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('expired deadline fails before any Pi request', async () => {
    const models = createModels();
    const provider = createProvider({
      id: 'test-provider',
      auth: { apiKey: { name: 'k', resolve: async () => ({ auth: { apiKey: 'k' }, source: 's' }) } },
      models: [MODEL],
      api: {
        stream: () => createAssistantMessageEventStream(),
        streamSimple: () => createAssistantMessageEventStream(),
      },
    });
    models.setProvider(provider);
    const adapter = new PiProviderAdapter({ models, providerId: 'test-provider', modelId: 'test-model' });
    await expect(adapter.complete(baseInput({ deadlineAt: Date.now() - 1 }))).rejects.toThrow();
  });

  it('abort during Pi stream surfaces abort', async () => {
    const controller = new AbortController();
    const models = createModels();
    const provider = createProvider({
      id: 'test-provider',
      auth: { apiKey: { name: 'k', resolve: async () => ({ auth: { apiKey: 'k' }, source: 's' }) } },
      models: [MODEL],
      api: {
        stream: () => createAssistantMessageEventStream(),
        streamSimple: (_model, _ctx, opts) => {
          const s = createAssistantMessageEventStream();
          opts?.signal?.addEventListener('abort', () => s.push({ type: 'error', reason: 'error', error: { role: 'assistant', content: [], api: MODEL.api, provider: MODEL.provider, model: MODEL.id, stopReason: 'error', timestamp: 0 } as any }));
          // never complete; abort will close
          return s;
        },
      },
    });
    models.setProvider(provider);
    const adapter = new PiProviderAdapter({ models, providerId: 'test-provider', modelId: 'test-model' });
    const promise = adapter.complete(baseInput({ signal: controller.signal, perRequestTimeoutMs: 5000 }));
    controller.abort(new Error('stop_now'));
    await expect(promise).rejects.toThrow('stop_now');
  });
});
