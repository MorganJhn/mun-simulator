import {
  createModels,
  getSupportedThinkingLevels,
  type Api,
  type AuthOperationOptions,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Model,
  type Models,
  type MutableModels,
  type Provider,
} from '@earendil-works/pi-ai';
import type {
  CustomProviderMutation,
  ProviderCredentialSource,
  ProviderModelSummary,
  ProviderSummary,
} from '../../../contracts/src/providers.js';
import type { HarnessExtensionRegistry } from '../../../extensions/src/registry.js';
import type { HarnessDatabase } from '../../../persistence/src/index.js';
import {
  PiProviderAdapter,
  type PiProviderAdapterOptions,
} from '../../../providers/src/pi/adapter.js';
import {
  createCustomOpenAIProvider,
  normalizeCustomProviderBaseUrl,
  type CustomProviderConfig,
} from '../../../providers/src/pi/custom-provider.js';
import {
  canonicalProviderId,
  providerEnvironmentKey,
} from '../../../providers/src/pi/provider-policy.js';
import {
  PROVIDER_FAILURE_CODES,
  ProviderHttpError,
} from '../../../providers/src/http-error.js';
import {
  SettingsCredentialStore,
  SettingsModelsStore,
} from './pi-stores.js';

const CUSTOM_PROVIDER_ID = 'custom-openai';
const CUSTOM_PROVIDER_CONFIG_SETTING = 'provider.custom-openai.config';

type StoredCustomProviderConfig = Omit<CustomProviderMutation, 'apiKey'>;
type CredentialStatus = {
  configured: boolean;
  source: ProviderCredentialSource;
  updatedAt?: string;
};

class EnvironmentFirstCredentialStore implements CredentialStore {
  constructor(private readonly stored: SettingsCredentialStore) {
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const envValue = resolveProviderEnvValue(providerId);
    if (envValue) return { type: 'api_key', key: envValue };
    return this.stored.read(providerId, options);
  }

  list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    return this.stored.list(options);
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.stored.modify(providerId, fn, options);
  }

  delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    return this.stored.delete(providerId, options);
  }
}

function resolveProviderEnvValue(providerId: string): string | undefined {
  const canonical = canonicalProviderId(providerId);
  const environmentKey = providerEnvironmentKey(canonical);
  const primary = environmentKey === undefined ? undefined : process.env[environmentKey]?.trim() || undefined;
  if (primary) return primary;
  // Legacy alias: OPENCODE_API_KEY still authenticates opencode-go (canonical env is OPENCODE_GO_API_KEY)
  if (canonical === 'opencode-go') {
    const legacy = process.env.OPENCODE_API_KEY?.trim() || undefined;
    if (legacy) return legacy;
  }
  return undefined;
}


function configurationError(message: string): ProviderHttpError {
  return new ProviderHttpError(PROVIDER_FAILURE_CODES.configuration, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeCustomConfiguration(value: unknown): StoredCustomProviderConfig {
  if (!isRecord(value)) throw new TypeError('Stored custom provider configuration must be an object.');
  const allowedKeys = new Set(['baseUrl', 'modelId', 'modelName', 'protocol']);
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) {
    throw new TypeError('Stored custom provider configuration contains unsupported fields.');
  }
  if (typeof value.baseUrl !== 'string' || typeof value.modelId !== 'string' || value.modelId.trim() === '') {
    throw new TypeError('Stored custom provider configuration needs a base URL and model ID.');
  }
  if (value.modelName !== undefined && (typeof value.modelName !== 'string' || value.modelName.trim() === '')) {
    throw new TypeError('Stored custom provider model name is invalid.');
  }
  if (value.protocol !== 'auto' && value.protocol !== 'openai-responses' && value.protocol !== 'openai-completions') {
    throw new TypeError('Stored custom provider protocol is invalid.');
  }
  return {
    baseUrl: normalizeCustomProviderBaseUrl(value.baseUrl),
    modelId: value.modelId,
    ...(value.modelName === undefined ? {} : { modelName: value.modelName }),
    protocol: value.protocol,
  };
}

function parseCustomConfiguration(value: string): StoredCustomProviderConfig {
  return normalizeCustomConfiguration(JSON.parse(value) as unknown);
}

function callableCustomConfiguration(config: StoredCustomProviderConfig): CustomProviderConfig | undefined {
  if (config.protocol === 'auto') return undefined;
  return {
    baseUrl: config.baseUrl,
    modelId: config.modelId,
    ...(config.modelName === undefined ? {} : { modelName: config.modelName }),
    protocol: config.protocol,
  };
}

function modelSummary(model: ReturnType<MutableModels['getModels']>[number]): ProviderModelSummary {
  return {
    id: model.id,
    name: model.name,
    api: model.api,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    reasoning: model.reasoning,
  };
}

function credentialIsConfigured(credential: Credential | undefined): boolean {
  if (credential?.type === 'oauth') return true;
  return Boolean(credential?.key?.trim());
}

export class PiProviderRuntime {
  readonly credentials: SettingsCredentialStore;
  readonly modelsStore: SettingsModelsStore;
  readonly models: MutableModels;
  private readonly initialized: Promise<void>;
  private customConfiguration: StoredCustomProviderConfig | undefined;

  constructor(
    private readonly store: Pick<HarnessDatabase, 'setting' | 'setSetting' | 'clearSetting' | 'listSettingsByPrefix'>,
    private readonly extensions: HarnessExtensionRegistry,
  ) {
    this.credentials = new SettingsCredentialStore(store);
    this.modelsStore = new SettingsModelsStore(store);
    this.models = createModels({
      credentials: new EnvironmentFirstCredentialStore(this.credentials),
      modelsStore: this.modelsStore,
    });

    for (const { provider } of extensions.piModelProviders()) this.models.setProvider(provider);
    const storedConfig = store.setting(CUSTOM_PROVIDER_CONFIG_SETTING);
    if (storedConfig !== undefined) {
      this.customConfiguration = parseCustomConfiguration(storedConfig.value);
      this.installCustomProvider(this.customConfiguration);
    }
    this.initialized = this.models.refresh({ allowNetwork: false }).then(() => undefined);
  }

  ready(): Promise<void> {
    return this.initialized;
  }

  private installCustomProvider(config: StoredCustomProviderConfig): void {
    const callable = callableCustomConfiguration(config);
    if (callable === undefined) {
      this.models.deleteProvider(CUSTOM_PROVIDER_ID);
      return;
    }
    this.models.setProvider(createCustomOpenAIProvider(callable));
  }

  private isInstalledProvider(providerId: string): boolean {
    if (this.extensions.piModelProvider(providerId) !== undefined) return true;
    return providerId === CUSTOM_PROVIDER_ID
      && this.extensions.catalog().modelProviders.some(({ id }) => id === CUSTOM_PROVIDER_ID);
  }

  private canonicalInstalledProviderId(providerId: string): string {
    const canonical = canonicalProviderId(providerId);
    if (!this.isInstalledProvider(canonical)) throw configurationError(`Provider is not installed: ${providerId}.`);
    return canonical;
  }

  private storedCredentialRow(providerId: string): { value: string; updatedAt: string } | undefined {
    return this.store.setting(`provider.credential.${providerId}`);
  }

  async credentialStatus(providerId: string): Promise<CredentialStatus> {
    const canonical = this.canonicalInstalledProviderId(providerId);
    const environmentValue = resolveProviderEnvValue(canonical);
    const row = this.storedCredentialRow(canonical);
    const stored = await this.credentials.read(canonical);
    const source: ProviderCredentialSource = environmentValue?.trim()
      ? 'environment'
      : credentialIsConfigured(stored) ? 'settings' : 'none';
    return {
      configured: source !== 'none',
      source,
      ...(row === undefined ? {} : { updatedAt: row.updatedAt }),
    };
  }

  credentialRevision(providerId: string): string | undefined {
    const canonical = this.canonicalInstalledProviderId(providerId);
    return this.storedCredentialRow(canonical)?.updatedAt;
  }

  private async effectiveCredential(providerId: string, signal: AbortSignal): Promise<string | undefined> {
    signal.throwIfAborted();
    const envValue = resolveProviderEnvValue(providerId);
    if (envValue) return envValue;
    const credential = await this.credentials.read(providerId, { signal });
    signal.throwIfAborted();
    if (credential?.type === 'api_key' && credential.key?.trim()) return credential.key;
    if (providerId === CUSTOM_PROVIDER_ID) return undefined;
    throw configurationError(`Provider credential is not configured: ${providerId}.`);
  }

  async setCredential(providerId: string, apiKey: string): Promise<ProviderSummary> {
    const canonical = this.canonicalInstalledProviderId(providerId);
    const normalized = apiKey.trim();
    if (!normalized) throw configurationError('Provider API key cannot be empty.');
    await this.credentials.modify(canonical, async () => ({ type: 'api_key', key: normalized }));
    return this.providerSummary(canonical);
  }

  async deleteCredential(providerId: string): Promise<void> {
    const canonical = this.canonicalInstalledProviderId(providerId);
    await this.credentials.delete(canonical);
  }

  async listProviders(): Promise<ProviderSummary[]> {
    await this.ready();
    const registrations = new Map(this.extensions.piModelProviders().map((entry) => [entry.manifest.id, entry.manifest]));
    const customManifest = this.extensions.catalog().modelProviders.find(({ id }) => id === CUSTOM_PROVIDER_ID);
    if (customManifest !== undefined) registrations.set(CUSTOM_PROVIDER_ID, customManifest);
    return Promise.all([...registrations.values()]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map(async (manifest): Promise<ProviderSummary> => {
        const provider = this.models.getProvider(manifest.id);
        const baseUrl = manifest.id === CUSTOM_PROVIDER_ID
          ? this.customConfiguration?.baseUrl
          : provider?.baseUrl;
        return {
          id: manifest.id,
          title: manifest.title,
          kind: manifest.id === CUSTOM_PROVIDER_ID ? 'custom' : 'builtin',
          ...(baseUrl === undefined ? {} : { baseUrl }),
          credential: await this.credentialStatus(manifest.id),
          modelCount: this.models.getModels(manifest.id).length,
        };
      }));
  }

  async providerSummary(providerId: string): Promise<ProviderSummary> {
    const canonical = this.canonicalInstalledProviderId(providerId);
    const summary = (await this.listProviders()).find(({ id }) => id === canonical);
    if (summary === undefined) throw configurationError(`Provider is not installed: ${providerId}.`);
    return summary;
  }

  async listModels(providerId: string): Promise<ProviderModelSummary[]> {
    await this.ready();
    const canonical = this.canonicalInstalledProviderId(providerId);
    return this.models.getModels(canonical).map(modelSummary);
  }

  async listReasoningLevels(providerId: string, modelId: string): Promise<string[]> {
    await this.ready();
    const canonical = this.canonicalInstalledProviderId(providerId);
    const model = this.models.getModel(canonical, modelId);
    if (model === undefined) throw configurationError(`Provider model is not installed: ${canonical}/${modelId}.`);
    return getSupportedThinkingLevels(model);
  }

  async configureCustomProvider(input: CustomProviderMutation): Promise<ProviderSummary> {
    this.canonicalInstalledProviderId(CUSTOM_PROVIDER_ID);
    const config = normalizeCustomConfiguration({
      baseUrl: input.baseUrl,
      modelId: input.modelId,
      ...(input.modelName === undefined ? {} : { modelName: input.modelName }),
      protocol: input.protocol,
    });
    if (input.apiKey !== undefined) await this.setCredential(CUSTOM_PROVIDER_ID, input.apiKey);
    await this.modelsStore.delete(CUSTOM_PROVIDER_ID);
    this.store.setSetting(CUSTOM_PROVIDER_CONFIG_SETTING, JSON.stringify(config), new Date().toISOString());
    this.customConfiguration = config;
    this.installCustomProvider(config);
    await this.models.refresh({ allowNetwork: false, providers: [CUSTOM_PROVIDER_ID] });
    return this.providerSummary(CUSTOM_PROVIDER_ID);
  }

  async customProviderConfiguration(): Promise<StoredCustomProviderConfig | undefined> {
    await this.ready();
    return this.customConfiguration === undefined ? undefined : structuredClone(this.customConfiguration);
  }

  createAdapter(
    providerId: string,
    modelId: string,
    options: Pick<PiProviderAdapterOptions, 'fetch'> = {},
  ): PiProviderAdapter {
    const canonical = this.canonicalInstalledProviderId(providerId);
    if (this.models.getProvider(canonical) === undefined) {
      throw configurationError(`Provider is not configured: ${canonical}.`);
    }
    if (this.models.getModel(canonical, modelId) === undefined) {
      throw configurationError(`Provider model is not installed: ${canonical}/${modelId}.`);
    }
    return new PiProviderAdapter({
      models: this.models,
      providerId: canonical,
      modelId,
      resolveCredential: ({ signal }) => this.effectiveCredential(canonical, signal),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
  }

  createAdapterForProvider(
    provider: Provider,
    modelId: string,
    options: Pick<PiProviderAdapterOptions, 'fetch'> = {},
  ): PiProviderAdapter {
    const providerId = provider.id;
    if (provider.getModels().every((m) => m.id !== modelId)) {
      throw configurationError(`Provider model is not installed: ${providerId}/${modelId}.`);
    }
    const snapshotModels: Pick<Models, 'getAuth' | 'getModel' | 'getProvider'> = {
      getAuth: this.models.getAuth.bind(this.models),
      getModel: (pid: string, mid: string) => {
        if (pid === provider.id) {
          const found = provider.getModels().find((m) => m.id === mid);
          if (found) return found;
        }
        return this.models.getModel(pid, mid);
      },
      getProvider: (pid: string) => {
        if (pid === provider.id) return provider;
        return this.models.getProvider(pid);
      },
    };
    return new PiProviderAdapter({
      models: snapshotModels,
      providerId,
      modelId,
      resolveCredential: ({ signal }) => this.effectiveCredential(providerId, signal),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
  }
}
