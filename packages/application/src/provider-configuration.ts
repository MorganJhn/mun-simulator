/**
 * ProviderConfigurationService (§14 Phase 9) — provider credential/endpoint
 * resolution, runtime settings, and capability probes.
 *
 * Provider-mode credentials go through resolveProviderProfile (origin
 * allowlist); display and mock-mode endpoints only get the protocol/
 * parseability check (mock mode never sends a credential). The server-held
 * credential resolves environment-first (OPENCODE_GO_API_KEY) and falls
 * back to the operator-configured settings credential (migration 051,
 * §settings credential) — both are treated identically by the origin
 * policy. Raw API keys are accepted for provider PROBES only — persistent
 * runs bind a named credential profile (restart-safe, §corrective S6).
 */
import { createHash } from 'node:crypto';
import type { HarnessDatabase } from '../../persistence/src/index.js';
import { DeterministicMockAdapter } from '../../providers/src/index.js';
import { isApprovedCredentialOrigin, normalizeProviderOrigin, resolveProviderProfile, type ProviderCredentialSource, type ResolvedProviderProfile } from '../../providers/src/origin-policy.js';
import { WEB_SEARCH_PROVIDER_IDS, type WebSearchProviderId } from '../../web-search/src/index.js';
import type { MockProfile, RunConfig } from '../../contracts/src/index.js';
import { ValidationError } from './errors.js';
import type { HarnessExtensionRegistry } from '../../extensions/src/registry.js';
import type { ProviderAdapter } from '../../providers/src/types.js';
import type { Scenario } from '../../scenario/src/index.js';
import { validateScenarioExtensionReferences } from '../../scenario/src/extensibility.js';

export type ProviderProbeInput = { id?: string; mode?: 'mock'|'provider'; mockProfile?: MockProfile; endpoint?: string | undefined; credentialSource?: ProviderCredentialSource | undefined; apiKey?: string | undefined; credentialProfileId?: string | undefined; model?: string | undefined; reasoningEffort?: string | undefined };

/** §settings view model: a registered SettingManifest merged with the
 * current source (environment wins), storage presence, and — for
 * non-secret settings only — the value. Secret values never leave the
 * server. */
export type SettingView = {
  id: string;
  title: string;
  description: string;
  kind: 'secret' | 'string' | 'integer' | 'boolean' | 'select';
  secret: boolean;
  section: string;
  source: 'environment' | 'settings' | 'none';
  configured: boolean;
  updatedAt?: string;
  value?: string;
};

const WEB_SEARCH_ENV_KEYS: Record<Exclude<WebSearchProviderId, 'searxng'>, string> = {
  exa: 'EXA_API_KEY', tavily: 'TAVILY_API_KEY', brave: 'BRAVE_API_KEY', serper: 'SERPER_API_KEY', firecrawl: 'FIRECRAWL_API_KEY',
};

export class ProviderConfigurationService {
  constructor(private readonly store: HarnessDatabase, private readonly extensions: HarnessExtensionRegistry) {}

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

  /** Environment wins; the settings-stored credential is the restart-safe
   * fallback the operator manages from the Settings page. */
  private effectiveServerCredential(): string | undefined {
    const environmentKey = process.env.OPENCODE_GO_API_KEY?.trim() || undefined;
    if (environmentKey) return environmentKey;
    return this.store.providerCredential('opencode-go-v1')?.apiKey;
  }

  /** §settings credential: store (or replace) the operator-configured
   * server-held API key. The secret is persisted locally and never returned
   * by any route; only its presence, source, and updated-at are reported. */
  setProviderApiKey(apiKey: string): void {
    const normalized = apiKey.trim();
    if (normalized === '') {
      throw Object.assign(new Error('The provider API key cannot be empty.'), { code: 'invalid_request' });
    }
    if (normalized.length > 4096) {
      throw Object.assign(new Error('The provider API key is too long (maximum 4096 characters).'), { code: 'invalid_request' });
    }
    this.store.saveProviderCredential('opencode-go-v1', normalized, new Date().toISOString());
  }

  clearProviderApiKey(): void {
    this.store.clearProviderCredential('opencode-go-v1');
  }

  /** §settings: the generic operator-facing settings service. Storage is
   * the settings_store (migration 053) except for the model-provider key,
   * which stays in its dedicated provider_credentials table (migration
   * 051, origin-policy integration). The manifest registry supplies the
   * definitions; routes and the Settings page are fully generic. */
  private settingBackend(settingId: string): 'provider_credentials' | 'settings_store' {
    return settingId === 'provider.opencode-go-v1.api-key' ? 'provider_credentials' : 'settings_store';
  }

  private storedSetting(settingId: string): { value: string; updatedAt: string } | undefined {
    if (this.settingBackend(settingId) === 'provider_credentials') {
      const row = this.store.providerCredential('opencode-go-v1');
      return row ? { value: row.apiKey, updatedAt: row.updatedAt } : undefined;
    }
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
    if (this.settingBackend(settingId) === 'provider_credentials') {
      this.store.saveProviderCredential('opencode-go-v1', normalized, new Date().toISOString());
      return;
    }
    this.store.setSetting(settingId, normalized, new Date().toISOString());
  }

  clearSettingValue(settingId: string): void {
    if (!this.extensions.setting(settingId)) return;
    if (this.settingBackend(settingId) === 'provider_credentials') {
      this.store.clearProviderCredential('opencode-go-v1');
      return;
    }
    this.store.clearSetting(settingId);
  }

  /** §web-search credential (compat path): the generic setting id for a
   * web-search provider key. Kept so the dedicated routes and any older
   * clients keep working; the Settings page uses the generic routes. */
  setWebSearchApiKey(providerId: string, apiKey: string): void {
    const normalizedProvider = providerId.trim();
    if (!WEB_SEARCH_PROVIDER_IDS.includes(normalizedProvider as WebSearchProviderId) || normalizedProvider === 'searxng') {
      throw Object.assign(new Error(`Unsupported web search provider: ${providerId}.`), { code: 'invalid_request' });
    }
    this.setSettingValue(`websearch.${normalizedProvider}.api-key`, apiKey);
  }

  clearWebSearchApiKey(providerId: string): void {
    const normalizedProvider = providerId.trim();
    if (!WEB_SEARCH_PROVIDER_IDS.includes(normalizedProvider as WebSearchProviderId)) return;
    this.clearSettingValue(`websearch.${normalizedProvider}.api-key`);
  }

  /** Per-provider key presence for the settings view: environment variable
   * or operator-configured settings credential. The key itself never
   * leaves the server. */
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

  runtimeSettings(): {provider:{id:'opencode-go-v1';apiKeyConfigured:boolean;credentialOrigin:'environment'|'settings'|'none';credentialUpdatedAt?:string;endpoint:string;model:string;reasoningEffort:string;timeoutSeconds:number;opportunityTimeoutSeconds:number;concurrency:number};webSearch:{exa:boolean;tavily:boolean;brave:boolean;serper:boolean;firecrawl:boolean;searxng:boolean};settings:SettingView[];runtime:{host:string;port:number}} {
    const configuredConcurrency=Number(process.env.MUN_PROVIDER_CONCURRENCY??5);const concurrency=Number.isInteger(configuredConcurrency)&&configuredConcurrency>=1&&configuredConcurrency<=50?configuredConcurrency:5;const configuredPort=Number(process.env.MUN_PORT??4310);const port=Number.isInteger(configuredPort)&&configuredPort>=1&&configuredPort<=65535?configuredPort:4310;
    const environmentKey = process.env.OPENCODE_GO_API_KEY?.trim() || undefined;
    const stored = this.store.providerCredential('opencode-go-v1');
    const credentialOrigin: 'environment'|'settings'|'none' = environmentKey ? 'environment' : stored ? 'settings' : 'none';
    const apiKey = environmentKey ?? stored?.apiKey;
    const endpoint=this.validateEndpointSyntax();
    const provider={id:'opencode-go-v1' as const,apiKeyConfigured:Boolean(apiKey)&&isApprovedCredentialOrigin(endpoint),credentialOrigin,endpoint,model:'deepseek-v4-flash',reasoningEffort:'high',timeoutSeconds:120,opportunityTimeoutSeconds:480,concurrency};
    return {provider:stored?{...provider,credentialUpdatedAt:stored.updatedAt}:provider,webSearch:this.webSearchKeyConfigured(),settings:this.settingViews(),runtime:{host:process.env.MUN_HOST??'127.0.0.1',port}};
  }

  createAdapter(config: RunConfig['provider'], explicitApiKey?: string): ProviderAdapter {
    const providerId = config.id ?? 'opencode-go-v1';
    const registration = this.extensions.modelProvider(providerId);
    if (!registration) throw Object.assign(new Error(`Model provider is not installed: ${providerId}`), { code: 'extension_missing' });
    const profile = this.providerProfile(config.endpoint, config.credentialSource, explicitApiKey, config.credentialProfileId);
    const apiKey = profile.apiKey ?? explicitApiKey;
    return registration.factory({ endpoint: profile.endpoint, model: config.model, ...(apiKey === undefined ? {} : { apiKey }) });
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

  listProviderProbes():unknown[]{return this.store.listProviderProbes();}

  async probeProvider(input: ProviderProbeInput = {}): Promise<Record<string,unknown>> { const mode=input.mode??'mock'; const profile=input.mockProfile??'happy_path'; const providerId=input.id??'opencode-go-v1';const registration=this.extensions.modelProvider(providerId);if(mode==='provider'&&!registration)throw Object.assign(new Error(`Model provider is not installed: ${providerId}`),{code:'extension_missing'});const model=input.model??registration?.manifest.defaultModel??'deepseek-v4-flash'; const reasoningEffort=input.reasoningEffort??'high'; const resolved=mode==='mock'?{endpoint:this.validateEndpointSyntax(input.endpoint),apiKey:undefined as string|undefined,credentialSource:'none' as const}:this.providerProfile(input.endpoint??registration?.manifest.defaultEndpoint,input.credentialSource,input.apiKey,input.credentialProfileId);const endpoint=resolved.endpoint;const adapter=mode==='mock'?new DeterministicMockAdapter(profile):registration!.factory({endpoint,model,...(resolved.apiKey===undefined?{}:{apiKey:resolved.apiKey})}); const capability=await adapter.probe({reasoningEffort}); const configHash=this.providerConfigHash(providerId,mode,profile,endpoint,model,reasoningEffort,resolved.credentialSource); this.store.saveProviderProbe(`probe_${createHash('sha256').update(configHash).digest('hex').slice(0,20)}`,providerId,model,configHash,mode==='mock'?'local':new URL(endpoint).origin,JSON.stringify(capability),new Date().toISOString()); return capability; }

  private providerConfigHash(providerId:string,mode:'mock'|'provider',mockProfile:MockProfile,endpoint:string,model:string,reasoningEffort:string,credentialSource?:string,credentialProfileId?:string):string{return createHash('sha256').update(JSON.stringify({providerId,mode,mockProfile,endpoint,model,reasoningEffort,credentialSource:credentialSource??'opencode_go',credentialProfileId:credentialProfileId??null,timeoutSeconds:120})).digest('hex');}

  /** Probe-or-reuse the capability record for a provider-mode run config;
   * a run whose provider lacks the requested reasoning effort fails fast. */
  async ensureProviderProbe(config:RunConfig):Promise<void>{const providerId=config.provider.id??'opencode-go-v1';const hash=this.providerConfigHash(providerId,'provider',config.mockProfile,config.provider.endpoint,config.provider.model,config.provider.reasoningEffort,config.provider.credentialSource,config.provider.credentialProfileId);try{const capability=this.store.providerProbe(providerId,config.provider.model,hash)??await this.probeProvider({id:providerId,mode:'provider',mockProfile:config.mockProfile,endpoint:config.provider.endpoint,credentialSource:config.provider.credentialSource,credentialProfileId:config.provider.credentialProfileId,model:config.provider.model,reasoningEffort:config.provider.reasoningEffort});const efforts=capability.reasoningEfforts;if(!efforts||typeof efforts!=='object'||Array.isArray(efforts)||(efforts as Record<string,unknown>)[config.provider.reasoningEffort]!==true)throw new Error(`Provider probe does not support reasoning effort ${config.provider.reasoningEffort}.`);}catch(error){throw Object.assign(new Error(error instanceof Error?error.message:'Provider capability probe failed.'),{code:'provider_capability_error'});}}
}
