/**
 * ProviderConfigurationService — compatibility facade over PiProviderRuntime.
 *
 * Delegates canonical provider operations to PiProviderRuntime; retains
 * runtimeSettings wire-compatibility and legacy extension fallback.
 */
import { createHash } from 'node:crypto';
import { HarnessDatabase } from '../../persistence/src/index.js';
import { isApprovedCredentialOrigin, normalizeProviderOrigin, resolveProviderProfile, type ProviderCredentialSource, type ResolvedProviderProfile } from '../../providers/src/origin-policy.js';
import { WEB_SEARCH_PROVIDER_IDS, type WebSearchProviderId } from '../../web-search/src/index.js';
import type { MockProfile, RunConfig, RunView, InvocationReason } from '../../contracts/src/index.js';
import { ValidationError } from './errors.js';
import type { HarnessExtensionRegistry } from '../../extensions/src/registry.js';
import type { ProviderAdapter } from '../../providers/src/types.js';
import type { Scenario } from '../../scenario/src/index.js';
import { validateScenarioExtensionReferences } from '../../scenario/src/extensibility.js';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { canonicalProviderId, providerEnvironmentKey } from '../../providers/src/pi/provider-policy.js';
import type { CustomProviderMutation, ProviderCapabilityProbeInput, ProviderModelSummary, ProviderProbeResult, ProviderSummary } from '../../contracts/src/providers.js';
import type { PiProviderRuntime } from './provider-runtime/pi-provider-runtime.js';
import { createCustomOpenAIProvider } from '../../providers/src/pi/custom-provider.js';
import { DEFAULT_LLM_MONITOR_SETTINGS, resolveMonitorConfig, type ResolvedMonitorConfig } from './execution/monitor-defaults.js';
export function reasonToRole(reason?: string): 'chair' | 'monitor' | null {
  if (!reason) return null;
  if (reason === 'chair' || reason.startsWith('chair_')) return 'chair';
  if (reason === 'monitor') return 'monitor';
  return null;
}

export type ProviderProbeInput = { id?: string; mode?: 'mock'|'provider'; mockProfile?: MockProfile; endpoint?: string | undefined; credentialSource?: ProviderCredentialSource | undefined; apiKey?: string | undefined; credentialProfileId?: string | undefined; model?: string | undefined; reasoningEffort?: string | undefined };

/** §settings view model: a registered SettingManifest merged with the
 * current source (environment wins), storage presence, and — for
 * non-secret settings only — the value. Secret values never leave the
 * server. §28 canonical DTO: defined in contracts/src/settings.ts and
 * re-exported here so every application call site stays unchanged. */
export type { SettingView } from '../../contracts/src/settings.js';
import type { SettingView as SettingViewType } from '../../contracts/src/settings.js';
type SettingView = SettingViewType;

const WEB_SEARCH_ENV_KEYS: Record<Exclude<WebSearchProviderId, 'searxng'>, string> = {
  exa: 'EXA_API_KEY', tavily: 'TAVILY_API_KEY', brave: 'BRAVE_API_KEY', serper: 'SERPER_API_KEY', firecrawl: 'FIRECRAWL_API_KEY',
};

export class ProviderConfigurationService {
  constructor(
    private readonly store: HarnessDatabase,
    private readonly extensions: HarnessExtensionRegistry,
    public readonly piRuntime: PiProviderRuntime,
  ) {}

  validateScenarioExtensions(scenario: Scenario): void {
    validateScenarioExtensionReferences(scenario, this.extensions.catalog());
  }

  /** §audit SEC-01: protocol/parseability check for display and mock-mode
   * endpoints (mock mode never sends a credential). Provider-mode
   * credentials go through resolveProviderProfile (origin allowlist). */
  validateEndpointSyntax(endpoint?: string): string {
    const raw = endpoint ?? process.env.MUN_PROVIDER_ENDPOINT ?? 'https://opencode.ai/zen/go/v1';
    const normalized = raw.replace(/\/+$/, '');
    try {
      normalizeProviderOrigin(normalized);
    } catch (error) {
      throw error instanceof ValidationError ? error : new ValidationError(error instanceof Error ? error.message : 'Invalid provider endpoint.', 'invalid_request');
    }
    return normalized;
  }

  /** Resolve the effective provider profile (credential binding policy) for
   * provider-mode endpoints. Never throws for mock mode. The server-held
   * credential resolves environment-first, then the settings-stored
   * credential (migration 051) — both flow through the same SEC-01 origin
   * allowlist. */
  providerProfile(endpoint: string | undefined, credentialSource: ProviderCredentialSource | undefined, apiKey: string | undefined, credentialProfileId?: string): ResolvedProviderProfile {
    return resolveProviderProfile({ endpoint, credentialSource, apiKey, credentialProfileId, serverApiKey: this.effectiveServerCredential() });
  }

  private effectiveServerCredential(providerId = 'opencode-go'): string | undefined {
    const canonical = canonicalProviderId(providerId);
    const envKey = providerEnvironmentKey(canonical);
    const envValue = envKey ? process.env[envKey]?.trim() || undefined : undefined;
    if (envValue) return envValue;
    if (canonical === 'opencode-go') {
      const legacyAlias = process.env.OPENCODE_API_KEY?.trim() || undefined;
      if (legacyAlias) return legacyAlias;
    }
    return this.store.setting(`provider.credential.${canonical}`)?.value ?? (canonical === 'opencode-go' ? this.store.setting('provider.opencode-go-v1.api-key')?.value : undefined) ?? (canonical === 'custom-openai' ? this.store.setting('provider.generic-openai.api-key')?.value : undefined);
  }

  private storedSetting(settingId: string): { value: string; updatedAt: string } | undefined {
    return this.store.setting(settingId);
  }

  settingViews(): SettingView[] {
    return this.extensions.settings().map((definition): SettingView => {
      const environmentValue = definition.envKey ? process.env[definition.envKey]?.trim() || undefined : undefined;
      const stored = this.storedSetting(definition.id);
      const source: 'environment' | 'settings' | 'none' = environmentValue ? 'environment' : stored ? 'settings' : 'none';
      const view: SettingView = {
        id: definition.id,
        title: definition.title,
        description: definition.description,
        kind: definition.kind,
        secret: definition.secret,
        section: definition.section,
        source,
        configured: source !== 'none',
      };
      if (stored) view.updatedAt = stored.updatedAt;
      if (definition.options) view.options = definition.options.map((o) => ({ value: o.value, label: o.label }));
      if (!definition.secret) {
        const value = environmentValue ?? stored?.value;
        if (value !== undefined) view.value = value;
      }
      return view;
    });
  }


  setSettingValue(settingId: string, value: string): void {
    const definition = this.extensions.setting(settingId);
    if (!definition) {
      throw Object.assign(new Error(`Unknown setting: ${settingId}.`), { code: 'invalid_request' });
    }
    const normalized = value.trim();
    if (normalized === '') {
      throw Object.assign(new Error(`The ${definition.title.toLowerCase()} cannot be empty.`), { code: 'invalid_request' });
    }
    const maxLength = definition.maxLength ?? 4096;
    if (normalized.length > maxLength) {
      throw Object.assign(new Error(`The ${definition.title.toLowerCase()} is too long (maximum ${maxLength} characters).`), { code: 'invalid_request' });
    }
    if (definition.minLength !== undefined && normalized.length < definition.minLength) {
      throw Object.assign(new Error(`The ${definition.title.toLowerCase()} is too short (minimum ${definition.minLength} characters).`), { code: 'invalid_request' });
    }
    if (definition.kind === 'select' && !definition.options?.some((option) => option.value === normalized)) {
      throw Object.assign(new Error(`Invalid value for ${definition.title}: ${normalized}.`), { code: 'invalid_request' });
    }
    if (definition.kind === 'integer' && !Number.isInteger(Number(normalized))) {
      throw Object.assign(new Error(`The ${definition.title.toLowerCase()} must be an integer.`), { code: 'invalid_request' });
    }
    if (definition.kind === 'boolean' && normalized !== 'true' && normalized !== 'false') {
      throw Object.assign(new Error(`The ${definition.title.toLowerCase()} must be true or false.`), { code: 'invalid_request' });
    }
    this.store.setSetting(settingId, normalized, new Date().toISOString());
    // §catalog: if a provider credential was just saved via generic settings, log its models
    let credentialProviderId: string | undefined;
    if (settingId.startsWith('provider.credential.')) {
      credentialProviderId = settingId.slice('provider.credential.'.length);
    } else if (settingId.startsWith('provider.') && settingId.endsWith('.api-key')) {
      const rawId = settingId.slice('provider.'.length, -'.api-key'.length);
      credentialProviderId = rawId;
    }
    if (credentialProviderId) {
      const canonical = canonicalProviderId(credentialProviderId);
      void this.syncCatalogInBackground(canonical);
    }
  }

  private async syncCatalogInBackground(providerId: string): Promise<void> {
    try {
      const models = await this.piRuntime.listModels(providerId);
      const raw = this.store.setting('model.catalog')?.value ?? '{}';
      let catalog: Record<string, ProviderModelSummary[]>;
      try {
        catalog = JSON.parse(raw) as Record<string, ProviderModelSummary[]>;
        if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) catalog = {};
      } catch { catalog = {}; }
      catalog[providerId] = models;
      this.store.setSetting('model.catalog', JSON.stringify(catalog), new Date().toISOString());
    } catch {}
  }

  clearSettingValue(settingId: string): void {
    if (!this.extensions.setting(settingId)) return;
    this.store.clearSetting(settingId);
  }

  /** §LLM monitor: effective monitor config (unset triggers fall back to the LLM preset). */
  effectiveMonitorConfig(): ResolvedMonitorConfig {
    return resolveMonitorConfig({
      mode: this.store.setting('monitor.mode')?.value,
      everyTokens: this.store.setting('monitor.trigger.every-tokens')?.value,
      everyPercent: this.store.setting('monitor.trigger.every-percent')?.value,
      format: this.store.setting('monitor.llm.format')?.value,
      prompt: this.store.setting('monitor.llm.prompt')?.value,
    });
  }

  /** §LLM monitor: one-click preset — persists the canonical LLM judge defaults. */
  applyDefaultLlmMonitorConfig(): void {
    const now = new Date().toISOString();
    for (const [id, value] of Object.entries(DEFAULT_LLM_MONITOR_SETTINGS)) {
      this.store.setSetting(id, value, now);
    }
  }


  isAuthenticated(providerId: string): boolean {
    const canonical = canonicalProviderId(providerId);
    const envKey = providerEnvironmentKey(canonical);
    const envValue = envKey ? process.env[envKey]?.trim() || undefined : undefined;
    const legacyAliasEnv = canonical === 'opencode-go' && envKey !== 'OPENCODE_API_KEY' ? process.env.OPENCODE_API_KEY?.trim() || undefined : undefined;
    if (envValue || legacyAliasEnv) return true;
    const stored = this.store.setting(`provider.credential.${canonical}`) ?? (canonical === 'opencode-go' ? this.store.setting('provider.opencode-go-v1.api-key') : undefined) ?? (canonical === 'custom-openai' ? this.store.setting('provider.generic-openai.api-key') : undefined);
    return Boolean(stored?.value?.trim());
  }

  getProviderName(providerId: string): string {
    const canonical = canonicalProviderId(providerId);
    const piEntry = this.extensions.piModelProvider(canonical);
    if (piEntry) return piEntry.manifest.title;
    const catalogEntry = this.extensions.catalog().modelProviders.find((entry) => entry.id === canonical);
    if (catalogEntry) return catalogEntry.title;
    return providerId;
  }

  webSearchKeyConfigured(): Record<WebSearchProviderId, boolean> {
    const result = {} as Record<WebSearchProviderId, boolean>;
    for (const providerId of WEB_SEARCH_PROVIDER_IDS) {
      if (providerId === 'searxng') {
        result[providerId] = Boolean(process.env.SEARXNG_BASE_URL?.trim()) || this.store.setting('websearch.searxng.base-url') !== undefined;
        continue;
      }
      const envKey = WEB_SEARCH_ENV_KEYS[providerId];
      result[providerId] = Boolean(process.env[envKey]?.trim()) || this.store.setting(`websearch.${providerId}.api-key`) !== undefined;
    }
    return result;
  }

  runtimeSettings(): {provider:{id:string;apiKeyConfigured:boolean;credentialOrigin:'environment'|'settings'|'none';credentialUpdatedAt?:string;endpoint:string;model:string;reasoningEffort:string;timeoutSeconds:number;opportunityTimeoutSeconds:number;concurrency:number};webSearch:{exa:boolean;tavily:boolean;brave:boolean;serper:boolean;firecrawl:boolean;searxng:boolean};settings:SettingView[];runtime:{host:string;port:number}} {
    const configuredConcurrency=Number(process.env.MUN_PROVIDER_CONCURRENCY??5);const concurrency=Number.isInteger(configuredConcurrency)&&configuredConcurrency>=1&&configuredConcurrency<=50?configuredConcurrency:5;const configuredPort=Number(process.env.MUN_PORT??4310);const port=Number.isInteger(configuredPort)&&configuredPort>=1&&configuredPort<=65535?configuredPort:4310;

    // Resolve canonical provider from defaults
    const rawDefaultId = this.store.setting('provider.default.id')?.value?.trim() || 'opencode-go';
    let providerId = canonicalProviderId(rawDefaultId);
    const isInstalledPi = this.extensions.piModelProvider(providerId) !== undefined || providerId === 'custom-openai' || this.extensions.catalog().modelProviders.some((m) => m.id === providerId);
    if (!isInstalledPi) {
      providerId = 'opencode-go';
      // ensure fallback exists; if not, pick first pi provider
      if (this.extensions.piModelProvider(providerId) === undefined) {
        const first = this.extensions.piModelProviders()[0]?.manifest.id;
        if (first) providerId = first;
      }
    }

    const isCustom = providerId === 'custom-openai';
    let endpoint: string;
    let model: string;
    let reasoningEffort: string;

    if (isCustom) {
      let customBaseUrl: string | undefined;
      let customModelId: string | undefined;
      try {
        const raw = this.store.setting('provider.custom-openai.config')?.value;
        if (raw) {
          const parsed = JSON.parse(raw) as { baseUrl?: string; modelId?: string };
          customBaseUrl = parsed.baseUrl;
          customModelId = parsed.modelId;
        }
      } catch {}
      const manifest = this.extensions.catalog().modelProviders.find((m) => m.id === 'custom-openai');
      endpoint = customBaseUrl ?? manifest?.defaultEndpoint ?? 'http://localhost:11434/v1';
      const storedModel = this.store.setting('provider.default.model')?.value?.trim();
      model = storedModel ?? customModelId ?? manifest?.defaultModel ?? 'llama3.1:8b';
      const storedReasoning = this.store.setting('provider.default.reasoning-level')?.value?.trim();
      if (storedReasoning) {
        reasoningEffort = storedReasoning;
      } else {
        let levels: string[] = [];
        try {
          const piModel = this.piRuntime.models.getModel(providerId, model);
          if (piModel) levels = getSupportedThinkingLevels(piModel);
        } catch {}
        if (levels.length) reasoningEffort = levels[levels.length - 1] as string;
        else {
          const manifestLevels = manifest?.reasoningEfforts;
          reasoningEffort = manifestLevels?.[manifestLevels.length - 1] ?? 'high';
        }
      }
    } else {
      const manifest = this.extensions.piModelProvider(providerId)?.manifest ?? this.extensions.catalog().modelProviders.find((m) => m.id === providerId);
      // endpoint from Pi model's baseUrl if available, else manifest
      let piEndpoint: string | undefined;
      try {
        const models = this.piRuntime.models.getModels(providerId);
        const firstBase = (models[0] as unknown as { baseUrl?: string } | undefined)?.baseUrl;
        if (firstBase) piEndpoint = firstBase;
      } catch {}
      endpoint = piEndpoint ?? manifest?.defaultEndpoint ?? this.validateEndpointSyntax();
      const storedModel = this.store.setting('provider.default.model')?.value?.trim();
      if (storedModel) model = storedModel;
      else if (manifest?.defaultModel) model = manifest.defaultModel;
      else {
        try {
          const models = this.piRuntime.models.getModels(providerId);
          model = models[0]?.id ?? 'deepseek-v4-flash';
        } catch { model = 'deepseek-v4-flash'; }
      }
      const storedReasoning = this.store.setting('provider.default.reasoning-level')?.value?.trim();
      if (storedReasoning) {
        reasoningEffort = storedReasoning;
      } else {
        let levels: string[] = [];
        try {
          const piModel = this.piRuntime.models.getModel(providerId, model);
          if (piModel) levels = getSupportedThinkingLevels(piModel);
        } catch {}
        if (levels.length) reasoningEffort = levels[levels.length - 1] as string;
        else {
          const manifestLevels = manifest?.reasoningEfforts;
          if (manifestLevels?.length) reasoningEffort = manifestLevels[manifestLevels.length - 1] as string;
          else reasoningEffort = 'high';
        }
      }
    }

    try { endpoint = this.validateEndpointSyntax(endpoint); } catch (error) { console.warn(`[provider-configuration] invalid endpoint '${endpoint}': ${error instanceof Error ? error.message : String(error)}`); }

    const canonical = canonicalProviderId(providerId);
    const envKeyName = providerEnvironmentKey(canonical);
    const envValue = envKeyName ? process.env[envKeyName]?.trim() || undefined : undefined;
    const storedCred = this.store.setting(`provider.credential.${canonical}`) ?? (canonical === 'opencode-go' ? this.store.setting('provider.opencode-go-v1.api-key') : undefined) ?? (canonical === 'custom-openai' ? this.store.setting('provider.generic-openai.api-key') : undefined);
    // Legacy alias: OPENCODE_API_KEY still authenticates opencode-go (primary is OPENCODE_GO_API_KEY)
    const legacyAliasEnv = canonical === 'opencode-go' && envKeyName !== 'OPENCODE_API_KEY' ? process.env.OPENCODE_API_KEY?.trim() || undefined : undefined;
    const effectiveEnv = envValue ?? legacyAliasEnv;
    const credentialOrigin: 'environment' | 'settings' | 'none' = effectiveEnv ? 'environment' : storedCred ? 'settings' : 'none';
    const apiKey = effectiveEnv ?? storedCred?.value;
    const apiKeyConfigured = Boolean(apiKey) && isApprovedCredentialOrigin(endpoint);
    const provider = {
      id: providerId,
      apiKeyConfigured,
      credentialOrigin,
      endpoint,
      model,
      reasoningEffort,
      timeoutSeconds: 120,
      opportunityTimeoutSeconds: 480,
      concurrency,
    } as {id:string;apiKeyConfigured:boolean;credentialOrigin:'environment'|'settings'|'none';credentialUpdatedAt?:string;endpoint:string;model:string;reasoningEffort:string;timeoutSeconds:number;opportunityTimeoutSeconds:number;concurrency:number};
    if (storedCred?.updatedAt) (provider as unknown as Record<string, unknown>).credentialUpdatedAt = storedCred.updatedAt;
    return { provider, webSearch: this.webSearchKeyConfigured(), settings: this.settingViews(), runtime: { host: process.env.MUN_HOST ?? '127.0.0.1', port } };
  }

  // Canonical Pi provider methods
  async listProviders(): Promise<ProviderSummary[]> {
    return this.piRuntime.listProviders();
  }

  async putProviderCredential(providerId: string, apiKey: string): Promise<ProviderSummary> {
    const canonical = canonicalProviderId(providerId);
    const summary = await this.piRuntime.setCredential(canonical, apiKey);
    // §catalog: immediately log models for this provider into model.catalog
    try {
      const models = await this.piRuntime.listModels(canonical);
      const raw = this.store.setting('model.catalog')?.value ?? '{}';
      let catalog: Record<string, ProviderModelSummary[]>;
      try {
        catalog = JSON.parse(raw) as Record<string, ProviderModelSummary[]>;
        if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) catalog = {};
      } catch { catalog = {}; }
      catalog[canonical] = models;
      this.store.setSetting('model.catalog', JSON.stringify(catalog), new Date().toISOString());
    } catch {}
    return summary;
  }

  async deleteProviderCredential(providerId: string): Promise<void> {
    return this.piRuntime.deleteCredential(canonicalProviderId(providerId));
  }

  async listProviderModels(providerId: string, _refresh?: boolean): Promise<ProviderModelSummary[]> {
    return this.piRuntime.listModels(canonicalProviderId(providerId));
  }

  async listProviderReasoningLevels(providerId: string, modelId: string): Promise<string[]> {
    return this.piRuntime.listReasoningLevels(canonicalProviderId(providerId), modelId);
  }

  async configureCustomProvider(input: CustomProviderMutation): Promise<ProviderSummary> {
    const summary = await this.piRuntime.configureCustomProvider(input);
    try {
      const models = await this.piRuntime.listModels('custom-openai');
      const raw = this.store.setting('model.catalog')?.value ?? '{}';
      let catalog: Record<string, ProviderModelSummary[]>;
      try {
        catalog = JSON.parse(raw) as Record<string, ProviderModelSummary[]>;
        if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) catalog = {};
      } catch { catalog = {}; }
      catalog['custom-openai'] = models;
      this.store.setSetting('model.catalog', JSON.stringify(catalog), new Date().toISOString());
    } catch {}
    return summary;
  }

  async probeProviderCapabilities(providerId: string, input: ProviderCapabilityProbeInput): Promise<ProviderProbeResult> {
    const canonical = canonicalProviderId(providerId);
    // Ensure provider is installed (pi or legacy alias)
    const isPi = this.extensions.piModelProvider(canonical) !== undefined || canonical === 'custom-openai' || this.extensions.catalog().modelProviders.some((m) => m.id === canonical);
    if (!isPi) throw Object.assign(new Error(`Provider is not installed: ${providerId}.`), { code: 'configuration' });
    // For custom, delegate to piRuntime's models if possible
    await this.piRuntime.ready();
    const model = this.piRuntime.models.getModel(canonical, input.modelId);
    if (!model) throw Object.assign(new Error(`Provider model is not installed: ${canonical}/${input.modelId}.`), { code: 'configuration' });
    const levels = getSupportedThinkingLevels(model);
    const models = await this.piRuntime.listModels(canonical);
    return {
      connected: true,
      protocol: (model as unknown as { api?: string }).api ?? 'openai-completions',
      models,
      reasoningLevels: levels,
      capabilities: {},
      cached: false,
      error: null,
    };
  }

  // Legacy wrappers preserved for compatibility during migration
  async listProviderModelsLegacy(input: { id?: string; endpoint?: string } = {}): Promise<string[]> {
    const providerId = canonicalProviderId(input.id ?? 'opencode-go');
    const models = await this.listProviderModels(providerId).catch(() => [] as ProviderModelSummary[]);
    if (models.length) return models.map((m) => m.id);
    return [];
  }

  // Compatibility: old method names delegate
  async listProviderModelsCompat(input: { id?: string; endpoint?: string } = {}): Promise<string[]> {
    return this.listProviderModelsLegacy(input);
  }

  // Keep deprecated getters for tests that call old signatures via alias
  async listReasoningEfforts(input: { id?: string; endpoint?: string; model?: string } = {}): Promise<string[]> {
    const providerId = canonicalProviderId(input.id ?? 'opencode-go');
    const modelId = input.model ?? this.runtimeSettings().provider.model;
    try {
      return await this.listProviderReasoningLevels(providerId, modelId);
    } catch {
      return [];
    }
  }

  async testProviderConnection(input: { id?: string; endpoint?: string; model?: string } = {}): Promise<{ connected: boolean; endpoint: string; models: string[]; reasoningEfforts: string[]; error?: string }> {
    const providerId = canonicalProviderId(input.id ?? 'opencode-go');
    try {
      const models = await this.listProviderModels(providerId);
      const modelIds = models.map((m) => m.id);
      const targetModel = input.model ?? modelIds[0] ?? this.runtimeSettings().provider.model;
      let reasoning: string[] = [];
      try { reasoning = await this.listProviderReasoningLevels(providerId, targetModel); } catch {}
      const endpoint = this.runtimeSettings().provider.endpoint;
      return { connected: true, endpoint, models: modelIds, reasoningEfforts: reasoning };
    } catch (error) {
      return { connected: false, endpoint: input.endpoint ?? this.runtimeSettings().provider.endpoint, models: [], reasoningEfforts: [], error: error instanceof Error ? error.message : String(error) };
    }
  }

  createAdapter(config: RunConfig['provider'], explicitApiKey?: string): ProviderAdapter {
    const rawId = config.id ?? 'opencode-go-v1';
    const canonical = canonicalProviderId(rawId);
    // Check if Pi provider is available (core providers must use Pi)
    const piInstalled = this.extensions.piModelProvider(canonical) !== undefined || canonical === 'custom-openai';
    const legacyRegistration = this.extensions.modelProvider(canonical) ?? this.extensions.modelProvider(rawId);
    if (piInstalled) {
      if (canonical === 'custom-openai' && config.customProvider) {
        const snap = config.customProvider;
        const snapshotConfig = {
          baseUrl: snap.baseUrl,
          modelId: config.model,
          modelName: config.model,
          protocol: snap.protocol,
          allowInsecureHttp: snap.baseUrl.startsWith('http://localhost') || snap.baseUrl.startsWith('http://127.0.0.1'),
        };
        const provider = createCustomOpenAIProvider(snapshotConfig as unknown as Parameters<typeof createCustomOpenAIProvider>[0]);
        return this.piRuntime.createAdapterForProvider(provider, config.model);
      }
      return this.piRuntime.createAdapter(canonical, config.model, {});
    }
    // Legacy fallback only for third-party extensions not registered as Pi Provider
    if (legacyRegistration) {
      const effectiveCredentialSource = (config.credentialSource ?? (canonical === 'generic-openai' || rawId === 'generic-openai' ? 'none' : undefined));
      const profile = this.providerProfile(config.endpoint, effectiveCredentialSource, explicitApiKey, config.credentialProfileId);
      const apiKey = profile.apiKey ?? explicitApiKey;
      return legacyRegistration.factory({ endpoint: profile.endpoint, model: config.model, ...(apiKey === undefined ? {} : { apiKey }) });
    }
    throw Object.assign(new Error(`Model provider is not installed: ${rawId}`), { code: 'extension_missing' });
  }

  createProfileAdapter(profileId: string, fallback: RunConfig['provider']): ProviderAdapter {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(profileId)) throw Object.assign(new Error(`Provider profile id is invalid: ${profileId}`), { code: 'provider_profile_invalid' });
    const environmentKey = `MUN_MODEL_PROVIDER_PROFILE_${profileId.toLocaleUpperCase().replaceAll('-', '_')}`;
    const source = process.env[environmentKey];
    if (!source) throw Object.assign(new Error(`Provider profile ${profileId} is not configured (${environmentKey}).`), { code: 'provider_profile_invalid' });
    let parsed: Partial<RunConfig['provider']> & { apiKey?: unknown };
    try { parsed = JSON.parse(source) as Partial<RunConfig['provider']> & { apiKey?: unknown }; }
    catch { throw Object.assign(new Error(`Provider profile ${profileId} is not valid JSON.`), { code: 'provider_profile_invalid' }); }
    if ('apiKey' in parsed) throw Object.assign(new Error(`Provider profile ${profileId} cannot contain a raw API key; use credentialProfileId.`), { code: 'provider_profile_invalid' });
    return this.createAdapter({ ...fallback, ...parsed });
  }

  listProviderProbes(): unknown[] { return this.store.listProviderProbes(); }

  async probeProvider(input: ProviderProbeInput = {}): Promise<Record<string, unknown>> {
    const mode = input.mode ?? 'mock';
    const mockProfile = input.mockProfile ?? 'happy_path';
    const providerId = canonicalProviderId(input.id ?? 'opencode-go');
    if (mode === 'mock') {
      const endpoint = this.validateEndpointSyntax(input.endpoint);
      const model = input.model ?? 'mock-model';
      const reasoningEffort = input.reasoningEffort ?? 'high';
      const hash = this.providerConfigHash(providerId, mode, mockProfile, endpoint, model, reasoningEffort, 'none', undefined);
      // Persist mock probe for test compatibility (credential-free)
      try {
        const { DeterministicMockAdapter } = await import('../../providers/src/index.js');
        const adapter = new DeterministicMockAdapter(mockProfile);
        const capability = await adapter.probe({ reasoningEffort });
        this.store.saveProviderProbe(`probe_${hash.slice(0,20)}`, providerId, model, hash, 'local', JSON.stringify(capability), new Date().toISOString());
        return capability;
      } catch {
        this.store.saveProviderProbe(`probe_${hash.slice(0,20)}`, providerId, model, hash, 'local', JSON.stringify({ basicResponse: true, toolCall: true }), new Date().toISOString());
        return { basicResponse: true, toolCall: true, hash };
      }
    }
    // Provider mode delegates to canonical probe
    const model = input.model ?? this.runtimeSettings().provider.model;
    const reasoningEffort = input.reasoningEffort ?? this.runtimeSettings().provider.reasoningEffort;
    const result = await this.probeProviderCapabilities(providerId, { modelId: model });
    return { ...result, reasoningEffort, providerId };
  }

  private providerConfigHash(providerId: string, mode: 'mock'|'provider', mockProfile: MockProfile, endpoint: string, model: string, reasoningEffort: string, credentialSource?: string, credentialProfileId?: string): string {
    const canonical = canonicalProviderId(providerId);
    let customBaseUrl: string | undefined;
    let customProtocol: string | undefined;
    if (canonical === 'custom-openai') {
      try {
        const raw = this.store.setting('provider.custom-openai.config')?.value;
        if (raw) {
          const parsed = JSON.parse(raw) as { baseUrl?: string; protocol?: string };
          customBaseUrl = parsed.baseUrl;
          customProtocol = parsed.protocol;
        }
      } catch {}
    }
    const revision = this.piRuntime?.credentialRevision(canonical) ?? this.store.setting(`provider.credential.${canonical}`)?.updatedAt ?? (canonical === 'opencode-go' ? this.store.setting('provider.opencode-go-v1.api-key')?.updatedAt : undefined);
    const base: Record<string, unknown> = {
      providerId: canonical,
      mode,
      mockProfile,
      endpoint,
      model,
      reasoningEffort,
      credentialSource: credentialSource ?? 'opencode_go',
      timeoutSeconds: 120,
      ...(customBaseUrl ? { customBaseUrl } : {}),
      ...(customProtocol ? { customProtocol } : {}),
      ...(revision ? { credentialRevision: revision } : {}),
    };
    if (credentialProfileId) base.credentialProfileId = credentialProfileId;
    return createHash('sha256').update(JSON.stringify(base)).digest('hex');
  }

  async ensureProviderProbe(config: RunConfig): Promise<void> {
    if (config.mode === 'mock') return;
    const rawId = config.provider.id ?? 'opencode-go-v1';
    const canonical = canonicalProviderId(rawId);
    try {
      const isPi = this.extensions.piModelProvider(canonical) !== undefined || canonical === 'custom-openai';
      const legacy = this.extensions.modelProvider(canonical) ?? this.extensions.modelProvider(rawId);
      if (isPi) {
        await this.piRuntime.ready();
        const model = this.piRuntime.models.getModel(canonical, config.provider.model);
        if (!model) {
          throw Object.assign(new Error(`Provider model is not installed: ${canonical}/${config.provider.model}.`), { code: 'provider_capability_error' });
        }
        const levels = getSupportedThinkingLevels(model);
        if (levels.length && !levels.includes(config.provider.reasoningEffort as unknown as typeof levels[number])) {
          throw Object.assign(new Error(`Provider probe does not support reasoning effort ${config.provider.reasoningEffort}. Available for ${config.provider.model}: ${levels.join(', ')}.`), { code: 'provider_capability_error' });
        }
        // Also respect cached heavy-probe for compatibility
        const hash = this.providerConfigHash(canonical, 'provider', config.mockProfile, config.provider.endpoint, config.provider.model, config.provider.reasoningEffort, config.provider.credentialSource, config.provider.credentialProfileId);
        const cached = this.store.providerProbe(canonical, config.provider.model, hash) as { reasoningEfforts?: Record<string, unknown> } | undefined;
        if (cached) {
          const efforts = cached.reasoningEfforts;
          if (efforts && typeof efforts === 'object' && !Array.isArray(efforts) && (efforts)[config.provider.reasoningEffort] === false) {
            throw Object.assign(new Error(`Provider probe does not support reasoning effort ${config.provider.reasoningEffort}.`), { code: 'provider_capability_error' });
          }
        }
        // Check alias hash for backwards compat (opencode-go-v1 stored)
        const aliasHash = this.providerConfigHash(rawId, 'provider', config.mockProfile, config.provider.endpoint, config.provider.model, config.provider.reasoningEffort, config.provider.credentialSource, config.provider.credentialProfileId);
        if (aliasHash !== hash) {
          const aliasCached = this.store.providerProbe(rawId, config.provider.model, aliasHash) as { reasoningEfforts?: Record<string, unknown> } | undefined;
          if (aliasCached) {
            const efforts = aliasCached.reasoningEfforts;
            if (efforts && typeof efforts === 'object' && !Array.isArray(efforts) && (efforts)[config.provider.reasoningEffort] === false) {
              throw Object.assign(new Error(`Provider probe does not support reasoning effort ${config.provider.reasoningEffort}.`), { code: 'provider_capability_error' });
            }
          }
        }
        return;
      }
      if (legacy) {
        const manifest = legacy.manifest;
        const supported = manifest.reasoningEfforts ?? [];
        if (supported.length && !supported.includes(config.provider.reasoningEffort)) {
          throw Object.assign(new Error(`Provider probe does not support reasoning effort ${config.provider.reasoningEffort}.`), { code: 'provider_capability_error' });
        }
        return;
      }
      throw Object.assign(new Error(`Model provider is not installed: ${rawId}`), { code: 'extension_missing' });
    } catch (error) {
      if (error instanceof Error && 'code' in error) throw error;
      throw Object.assign(new Error(error instanceof Error ? error.message : 'Provider capability probe failed.'), { code: 'provider_capability_error' });
    }
  }

  resolveModelFor(run: RunView, delegateId?: string, reason?: string): string {
    if (delegateId && run.config.delegateModels?.[delegateId]) {
      return run.config.delegateModels[delegateId]!;
    }
    const role = reasonToRole(reason);
    if (role === 'chair' && run.config.roleModels?.chair) return run.config.roleModels.chair;
    if (role === 'monitor' && run.config.roleModels?.monitor) return run.config.roleModels.monitor;
    return run.config.provider.model;
  }
}
