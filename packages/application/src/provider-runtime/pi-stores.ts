import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore, ModelsStore, ModelsStoreEntry, ModelsStoreOperationOptions } from '@earendil-works/pi-ai';
import type { HarnessDatabase } from '../../../persistence/src/index.js';

type SettingsStore = Pick<HarnessDatabase, 'db' | 'setting' | 'setSetting' | 'clearSetting'>;

const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function settingKey(namespace: 'credential' | 'models', providerId: string): string {
  if (!PROVIDER_ID_PATTERN.test(providerId)) throw new Error(`Invalid provider ID: ${providerId}`);
  return `provider.${namespace}.${providerId}`;
}

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function stringifyJson(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new TypeError('Pi store values must be JSON-serializable.');
  return serialized;
}

export class SettingsCredentialStore implements CredentialStore {
  private readonly chains = new Map<string, Promise<void>>();

  constructor(private readonly store: SettingsStore) {
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const row = this.store.setting(settingKey('credential', providerId));
    if (!row) return undefined;
    return parseJson<Credential>(row.value);
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    const credentials: CredentialInfo[] = [];
    const rows = this.store.db
      .prepare("SELECT setting_id AS settingId, value FROM settings_store WHERE setting_id LIKE 'provider.credential.%' ORDER BY setting_id")
      .all() as Array<{ settingId: string; value: string }>;
    for (const row of rows) {
      const providerId = row.settingId.slice('provider.credential.'.length);
      if (!PROVIDER_ID_PATTERN.test(providerId)) continue;
      const credential = parseJson<Credential>(row.value);
      credentials.push({ providerId, type: credential.type });
    }
    return credentials;
  }

  modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: AuthOperationOptions): Promise<Credential | undefined> {
    const key = settingKey('credential', providerId);
    options?.signal?.throwIfAborted();
    return this.enqueue(providerId, async () => {
      options?.signal?.throwIfAborted();
      const current = this.store.setting(key);
      const next = await fn(current ? parseJson<Credential>(current.value) : undefined);
      options?.signal?.throwIfAborted();
      if (next !== undefined) {
        this.store.setSetting(key, stringifyJson(next), new Date().toISOString());
      }
      return next ?? (current ? parseJson<Credential>(current.value) : undefined);
    });
  }

  delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    const key = settingKey('credential', providerId);
    options?.signal?.throwIfAborted();
    return this.enqueue(providerId, async () => {
      options?.signal?.throwIfAborted();
      this.store.clearSetting(key);
    });
  }

  private enqueue<T>(providerId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(providerId) ?? Promise.resolve();
    const queued = (async () => {
      await previous.catch(() => undefined);
      return task();
    })();
    const tail = queued.then(() => undefined, () => undefined);
    this.chains.set(providerId, tail);
    void tail.then(() => {
      if (this.chains.get(providerId) === tail) this.chains.delete(providerId);
    });
    return queued;
  }
}

export class SettingsModelsStore implements ModelsStore {
  constructor(private readonly store: SettingsStore) {
  }

  async read(providerId: string, options?: ModelsStoreOperationOptions): Promise<ModelsStoreEntry | undefined> {
    options?.signal?.throwIfAborted();
    const row = this.store.setting(settingKey('models', providerId));
    return row ? parseJson<ModelsStoreEntry>(row.value) : undefined;
  }

  async write(providerId: string, entry: ModelsStoreEntry, options?: ModelsStoreOperationOptions): Promise<void> {
    options?.signal?.throwIfAborted();
    this.store.setSetting(settingKey('models', providerId), stringifyJson(entry), new Date().toISOString());
  }

  async delete(providerId: string, options?: ModelsStoreOperationOptions): Promise<void> {
    options?.signal?.throwIfAborted();
    this.store.clearSetting(settingKey('models', providerId));
  }
}
