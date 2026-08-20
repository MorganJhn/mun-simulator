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
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1_000_000,
        maxTokens: 32_768,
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
});
