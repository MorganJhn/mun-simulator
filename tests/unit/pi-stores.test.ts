import { afterEach, describe, expect, it } from 'vitest';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import type { ModelsStoreEntry } from '@earendil-works/pi-ai';
import { SettingsCredentialStore, SettingsModelsStore } from '../../packages/application/src/provider-runtime/pi-stores.js';

const stores: HarnessDatabase[] = [];

function freshStore(): HarnessDatabase {
  const store = new HarnessDatabase(':memory:');
  stores.push(store);
  return store;
}

afterEach(() => {
  stores.splice(0).forEach((store) => store.close());
});

describe('settings-backed Pi credential stores', () => {
  it('reads missing credentials and persists credential JSON without undefined values', async () => {
    const store = freshStore();
    const credentials = new SettingsCredentialStore(store);

    await expect(credentials.read('openai')).resolves.toBeUndefined();
    await credentials.modify('openai', async () => ({ type: 'api_key', key: 'secret' }));

    await expect(credentials.read('openai')).resolves.toEqual({ type: 'api_key', key: 'secret' });
    expect(store.setting('provider.credential.openai')?.value).not.toContain('undefined');
  });

  it('reads, writes, and deletes model catalog JSON', async () => {
    const store = freshStore();
    const models = new SettingsModelsStore(store);
    const entry: ModelsStoreEntry = {
      models: [{
        id: 'gpt-4.1-mini',
        name: 'GPT-4.1 mini',
        api: 'openai-responses',
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        reasoning: true,
        input: ['text'],
        cost: {
          input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
          tiers: [{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 128_000 }],
        },
        contextWindow: 1_000_000,
        maxTokens: 32_768,
        thinkingLevelMap: { off: null, high: 'high' },
        samplingParams: { temperature: 0.2, responseFormat: { type: 'json_object' } },
        headers: { authorization: 'Bearer token' },
        compat: { supportsStrictMode: true },
      }],
      lastModified: 1_700_000_000,
      checkedAt: 1_700_000_100,
      etag: '"catalog-v1"',
    };

    await expect(models.read('openai')).resolves.toBeUndefined();
    await models.write('openai', entry);
    await expect(models.read('openai')).resolves.toEqual(entry);
    expect(store.setting('provider.models.openai')?.value).toBe(JSON.stringify(entry));

    await models.delete('openai');
    await expect(models.read('openai')).resolves.toBeUndefined();
  });

  it('lists credential metadata without exposing secrets and deletes credentials', async () => {
    const store = freshStore();
    const credentials = new SettingsCredentialStore(store);

    await credentials.modify('openai', async () => ({ type: 'api_key', key: 'secret' }));

    await expect(credentials.list()).resolves.toEqual([{ providerId: 'openai', type: 'api_key' }]);
    await expect(new SettingsCredentialStore(store).list()).resolves.toEqual([{ providerId: 'openai', type: 'api_key' }]);
    await credentials.delete('openai');
    await expect(credentials.read('openai')).resolves.toBeUndefined();
    await expect(credentials.list()).resolves.toEqual([]);
  });

  it('rejects malformed credential and model JSON', async () => {
    const store = freshStore();
    const credentials = new SettingsCredentialStore(store);
    const models = new SettingsModelsStore(store);
    store.setSetting('provider.credential.openai', '{', new Date().toISOString());
    store.setSetting('provider.models.openai', '{', new Date().toISOString());

    await expect(credentials.read('openai')).rejects.toThrow(SyntaxError);
    await expect(models.read('openai')).rejects.toThrow(SyntaxError);
  });

  it('rejects valid JSON that is not a Pi credential before reading or writing it', async () => {
    const store = freshStore();
    const credentials = new SettingsCredentialStore(store);
    store.setSetting('provider.credential.openai', '{"type":"unknown"}', new Date().toISOString());

    await expect(credentials.read('openai')).rejects.toThrow(TypeError);
    await expect(credentials.modify('anthropic', async () => ({ type: 'api_key', key: 1 } as unknown as import('@earendil-works/pi-ai').Credential))).rejects.toThrow(TypeError);
    await expect(credentials.read('anthropic')).resolves.toBeUndefined();
  });

  it('rejects valid JSON that is not a Pi model entry before reading or writing it', async () => {
    const store = freshStore();
    const models = new SettingsModelsStore(store);
    store.setSetting('provider.models.openai', '{"models":[{}]}', new Date().toISOString());

    await expect(models.read('openai')).rejects.toThrow(TypeError);
    await expect(models.write('anthropic', { models: null } as unknown as ModelsStoreEntry)).rejects.toThrow(TypeError);
    await expect(models.read('anthropic')).resolves.toBeUndefined();
  });

  it('rejects malformed optional Pi model fields before reading or writing them', async () => {
    const store = freshStore();
    const models = new SettingsModelsStore(store);
    const model = {
      id: 'gpt-4.1-mini', name: 'GPT-4.1 mini', api: 'openai-responses', provider: 'openai', baseUrl: 'https://api.openai.com/v1',
      reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 32_768,
    };
    const invalidEntries = [
      { models: [{ ...model, cost: { ...model.cost, tiers: null } }] },
      { models: [{ ...model, headers: { authorization: 1 } }] },
      { models: [{ ...model, thinkingLevelMap: { high: 1 } }] },
      { models: [{ ...model, samplingParams: [] }] },
      { models: [{ ...model, compat: [] }] },
    ];

    for (const [index, entry] of invalidEntries.entries()) {
      store.setSetting(`provider.models.openai-${index}`, JSON.stringify(entry), new Date().toISOString());
      await expect(models.read(`openai-${index}`)).rejects.toThrow(TypeError);
      await expect(models.write(`anthropic-${index}`, entry as unknown as ModelsStoreEntry)).rejects.toThrow(TypeError);
    }

    await expect(models.write('custom', {
      models: [{ ...model, samplingParams: { callback: () => undefined }, compat: { callback: () => undefined } }],
    } as unknown as ModelsStoreEntry)).rejects.toThrow(TypeError);
  });

  it('rejects API-incompatible Pi compatibility fields before reading or writing them', async () => {
    const store = freshStore();
    const models = new SettingsModelsStore(store);
    const model = {
      id: 'gpt-4.1-mini', name: 'GPT-4.1 mini', api: 'openai-responses', provider: 'openai', baseUrl: 'https://api.openai.com/v1',
      reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 32_768,
    };
    const invalidEntries = [
      { models: [{ ...model, compat: { supportsStrictMode: 'yes' } }] },
      { models: [{ ...model, compat: { sessionAffinityFormat: 'unknown' } }] },
      { models: [{ ...model, api: 'openai-completions', compat: { openRouterRouting: { only: [1] } } }] },
      { models: [{ ...model, compat: { unknown: true } }] },
    ];

    for (const [index, entry] of invalidEntries.entries()) {
      store.setSetting(`provider.models.compat-${index}`, JSON.stringify(entry), new Date().toISOString());
      await expect(models.read(`compat-${index}`)).rejects.toThrow(TypeError);
      await expect(models.write(`compat-write-${index}`, entry as unknown as ModelsStoreEntry)).rejects.toThrow(TypeError);
    }
  });

  it.each([
    ['the compatibility root', 'inherited-root', { toString: 1 }],
    ['nested OpenRouter routing', 'inherited-routing', { openRouterRouting: { toString: 1 } }],
  ])('rejects inherited object names at %s before reading or writing them', async (_location, providerId, compat) => {
    const store = freshStore();
    const models = new SettingsModelsStore(store);
    const entry = {
      models: [{
        id: 'gpt-4.1-mini', name: 'GPT-4.1 mini', api: 'openai-completions', provider: 'openai', baseUrl: 'https://api.openai.com/v1',
        reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 32_768,
        compat,
      }],
    };

    store.setSetting(`provider.models.${providerId}`, JSON.stringify(entry), new Date().toISOString());
    await expect(models.read(providerId)).rejects.toThrow(TypeError);
    await expect(models.write(`${providerId}-write`, entry as unknown as ModelsStoreEntry)).rejects.toThrow(TypeError);
  });

  it('round-trips legal Pi compatibility fields for every supported API family', async () => {
    const store = freshStore();
    const models = new SettingsModelsStore(store);
    const model = {
      id: 'model', name: 'Model', provider: 'provider', baseUrl: 'https://provider.example/v1', reasoning: true,
      input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000, maxTokens: 100,
    };
    const entry = {
      models: [
        {
          ...model, api: 'openai-completions', compat: {
            supportsStore: true, maxTokensField: 'max_tokens', thinkingFormat: 'chat-template',
            chatTemplateKwargs: { thinking: { $var: 'thinking.enabled', omitWhenOff: true } },
            openRouterRouting: { data_collection: 'deny', only: ['openai'], sort: { by: 'latency', partition: null }, max_price: { prompt: '1' }, preferred_min_throughput: { p50: 1 } },
            vercelGatewayRouting: { only: ['openai'] },
          },
        },
        { ...model, id: 'responses', api: 'openai-responses', compat: { supportsStrictMode: true, sessionAffinityFormat: 'openai' } },
        { ...model, id: 'azure', api: 'azure-openai-responses', compat: { supportsToolSearch: true } },
        { ...model, id: 'codex', api: 'openai-codex-responses', compat: { supportsAdditionalTools: true } },
        { ...model, id: 'anthropic', api: 'anthropic-messages', compat: { supportsStrictTools: true } },
        { ...model, id: 'bedrock', api: 'bedrock-converse-stream', compat: { supportsStrictMode: true } },
      ],
    } as unknown as ModelsStoreEntry;

    await models.write('compat-valid', entry);
    await expect(models.read('compat-valid')).resolves.toEqual(entry);
  });

  it('rejects invalid provider IDs and pre-aborted operations', async () => {
    const store = freshStore();
    const credentials = new SettingsCredentialStore(store);
    const models = new SettingsModelsStore(store);

    await expect(credentials.read('../openai')).rejects.toThrow('Invalid provider ID');
    await expect(models.read('')).rejects.toThrow('Invalid provider ID');
    await expect(credentials.read('openai', { signal: AbortSignal.abort() })).rejects.toThrow();
  });

  it('serializes modify calls for the same provider', async () => {
    const store = freshStore();
    const credentials = new SettingsCredentialStore(store);
    let releaseGate!: () => void;
    let markFirstStarted!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    let secondStarted = false;

    const first = credentials.modify('openai', async (current) => {
      markFirstStarted();
      await gate;
      return { type: 'api_key', key: `${current?.type === 'api_key' ? current.key : ''}a` };
    });
    await firstStarted;
    const second = credentials.modify('openai', async (current) => {
      secondStarted = true;
      return { type: 'api_key', key: `${current?.type === 'api_key' ? current.key : ''}b` };
    });

    await Promise.resolve();
    expect(secondStarted).toBe(false);
    releaseGate();
    await Promise.all([first, second]);

    await expect(credentials.read('openai')).resolves.toEqual({ type: 'api_key', key: 'ab' });
  });

  it('rejects an aborted credential operation while it is queued', async () => {
    const store = freshStore();
    const credentials = new SettingsCredentialStore(store);
    let releaseGate!: () => void;
    let markFirstStarted!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    const controller = new AbortController();

    const first = credentials.modify('openai', async () => {
      markFirstStarted();
      await gate;
      return { type: 'api_key', key: 'first' };
    });
    await firstStarted;
    const queued = credentials.modify('openai', async () => ({ type: 'api_key', key: 'second' }), { signal: controller.signal });
    let queuedState = 'pending';
    void queued.then(() => { queuedState = 'resolved'; }, () => { queuedState = 'rejected'; });

    controller.abort(new Error('cancelled'));
    await Promise.resolve();
    await Promise.resolve();
    const queuedStateBeforeRelease = queuedState;
    releaseGate();
    await first;
    await expect(queued).rejects.toThrow('cancelled');

    expect(queuedStateBeforeRelease).toBe('rejected');
  });
});
