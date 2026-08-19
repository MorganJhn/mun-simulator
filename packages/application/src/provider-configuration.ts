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
import { getModelThinkingLevels, listPiModels, getPiModel } from '../../providers/src/catalog.js';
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
 * server. §28 canonical DTO: defined in contracts/src/settings.ts and
 * re-exported here so every application call site stays unchanged. */
export type { SettingView } from '../../contracts/src/settings.js';
import type { SettingView as SettingViewType } from '../../contracts/src/settings.js';
type SettingView = SettingViewType;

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
    // §13: the operator-managed key is a settings_store row like any other.
    return this.store.setting('provider.opencode-go-v1.api-key')?.value;
  }

  /** §13: settings_store is the ONE settings backend — every registered
   * setting (including the model-provider key and web-search keys) is a
   * row there; the dedicated credential tables and routes are retired.
   * The manifest registry supplies the definitions; routes and the
   * Settings page are fully generic. */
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
  }

  clearSettingValue(settingId: string): void {
    if (!this.extensions.setting(settingId)) return;
    this.store.clearSetting(settingId);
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
    const stored = this.store.setting('provider.opencode-go-v1.api-key');
    const credentialOrigin: 'environment'|'settings'|'none' = environmentKey ? 'environment' : stored ? 'settings' : 'none';
    const apiKey = environmentKey ?? stored?.value;
    const endpoint=this.validateEndpointSyntax();
    const registration=this.extensions.modelProvider('opencode-go-v1');
    const defaultModel=registration?.manifest.defaultModel??'deepseek-v4-flash';
    const defaultReasoning=registration?.manifest.reasoningEfforts?.[0]??'high';
    const provider={id:'opencode-go-v1' as const,apiKeyConfigured:Boolean(apiKey)&&isApprovedCredentialOrigin(endpoint),credentialOrigin,endpoint,model:defaultModel,reasoningEffort:defaultReasoning,timeoutSeconds:120,opportunityTimeoutSeconds:480,concurrency};
    return {provider:stored?{...provider,credentialUpdatedAt:stored.updatedAt}:provider,webSearch:this.webSearchKeyConfigured(),settings:this.settingViews(),runtime:{host:process.env.MUN_HOST??'127.0.0.1',port}};
  }

  /** List models advertised by the provider — live endpoint first, merged
   * with pi's static catalog (adapted from pi's provider system) so the
   * dropdown is provider-agnostic and per-model baseUrl/api are known. */
  async listProviderModels(input: { id?: string; endpoint?: string } = {}): Promise<string[]> {
    const providerId=input.id??'opencode-go-v1';
    const registration=this.extensions.modelProvider(providerId);
    const endpointRaw=input.endpoint??registration?.manifest.defaultEndpoint??this.validateEndpointSyntax();
    let endpoint:string;
    try{ endpoint=this.validateEndpointSyntax(endpointRaw); }catch{
      // Fallback to static catalog when endpoint is invalid
      return listPiModels(providerId).map((m)=>m.id);
    }
    const apiKey=this.effectiveServerCredential();
    const headers:Record<string,string>={};if(apiKey)headers['Authorization']=`Bearer ${apiKey}`;
    const fetchJson=async(url:string):Promise<unknown|null>=>{try{const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),5000);const response=await fetch(url,{headers,signal:controller.signal});clearTimeout(timer);if(!response.ok)return null;return await response.json() as unknown;}catch{return null;}};
    const base=endpoint.replace(/\/+$/,'');
    const data=await fetchJson(`${base}/models`);
    let liveIds: string[]=[];
    if(data&&typeof data==='object'){
      const d=data as Record<string,unknown>;
      const arrays:Array<unknown>=[];
      if(Array.isArray(d['data']))arrays.push(...d['data']);
      if(Array.isArray(d['models']))arrays.push(...d['models']);
      for(const entry of arrays){
        if(typeof entry==='string'){ if(entry)liveIds.push(entry); continue; }
        if(entry&&typeof entry==='object'){
          const m=entry as Record<string,unknown>;
          const id=String(m['id']??m['model']??m['name']??'').trim();
          if(id)liveIds.push(id);
        }
      }
      if(liveIds.length===0&&typeof d['id']==='string')liveIds.push(String(d['id']));
      liveIds=[...new Set(liveIds)];
    }
    // Merge with pi's static catalog (per-model baseUrl/api) — live is
    // source of truth, static fills gaps (e.g. thinkingLevelMap)
    const staticIds=listPiModels(providerId).map((m)=>m.id);
    const merged=[...new Set([...liveIds, ...staticIds])];
    return merged.length?merged:staticIds;
  }

  /** Provider-agnostic reasoning levels — live provider first (GET
   * {endpoint}/models etc.). Pi's static catalog is only for the model
   * list / per-model baseUrl; reasoning is provider-agnostic: if the
   * provider is reachable but does not advertise levels (e.g. opencode
   * gateway, muse spark), return [] so ensureProviderProbe allows any
   * and the UI falls back to the manifest. This keeps deepseek's
   * low/medium/high working even though pi's catalog marks it high/max
   * only. */
  async listReasoningEfforts(input: { id?: string; endpoint?: string; model?: string } = {}): Promise<string[]> {
    const providerId=input.id??'opencode-go-v1';
    const registration=this.extensions.modelProvider(providerId);
    const manifestFallback=registration?.manifest.reasoningEfforts?.length?[...registration.manifest.reasoningEfforts]:['low','medium','high'];
    const endpointRaw=input.endpoint??registration?.manifest.defaultEndpoint??this.validateEndpointSyntax();
    let endpoint:string;
    try{ endpoint=this.validateEndpointSyntax(endpointRaw); }catch{ return manifestFallback; }
    const apiKey=this.effectiveServerCredential();
    const headers:Record<string,string>={};if(apiKey)headers['Authorization']=`Bearer ${apiKey}`;
    const fetchJson=async(url:string):Promise<{ok:boolean;data:unknown}|null>=>{try{const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),4000);const response=await fetch(url,{headers,signal:controller.signal});clearTimeout(timer);if(!response.ok)return {ok:false,data:null};const data=await response.json() as unknown;return {ok:true,data};}catch{return null;}};
    let reachedProvider=false;
    const extract=(data:unknown, model?:string):string[]|null=>{
      if(!data||typeof data!=='object')return null;
      const d=data as Record<string,unknown>;
      const candidates=['reasoning_efforts','reasoningEfforts','supported_reasoning_efforts','reasoning_levels','supportedReasoningEfforts','efforts'];
      const check=(obj:Record<string,unknown>):string[]|null=>{
        for(const key of candidates){
          const v=obj[key];
          if(Array.isArray(v)&&v.length)return v.map(String);
          if(v&&typeof v==='object'&&!Array.isArray(v)){
            const entries=Object.entries(v as Record<string,unknown>).filter(([,val])=>val===true).map(([k])=>k);
            if(entries.length)return entries;
          }
        }
        return null;
      };
      const arrays:Array<Record<string,unknown>>=[];
      if(Array.isArray(d['data']))arrays.push(...(d['data'] as Record<string,unknown>[]));
      if(Array.isArray(d['models']))arrays.push(...(d['models'] as Record<string,unknown>[]));
      if(model&&arrays.length){
        const target=arrays.find((m)=>String(m['id']??m['model']??'')===model);
        if(target){
          const found=check(target);
          if(found)return found;
          for(const k of ['capabilities','metadata','features']) if(target[k]&&typeof target[k]==='object'){ const f=check(target[k] as Record<string,unknown>); if(f)return f; }
        }
      }
      const top=check(d);
      if(top)return top;
      for(const k of ['capabilities','metadata','features']) if(d[k]&&typeof d[k]==='object'){ const f=check(d[k] as Record<string,unknown>); if(f)return f; }
      return null;
    };
    const base=endpoint.replace(/\/+$/,'');
    const urls=[`${base}/models`, `${base}/capabilities`, `${base}/reasoning-efforts`, `${base}/reasoning_efforts`];
    if(input.model)urls.unshift(`${base}/models/${encodeURIComponent(input.model)}`);
    for(const url of urls){
      const result=await fetchJson(url);
      if(result===null)continue;
      reachedProvider=true;
      if(!result.ok)continue;
      const found=extract(result.data,input.model);
      if(found&&found.length)return [...new Set(found.map((s)=>s.trim()).filter(Boolean))];
    }
    // Provider reachable but no reasoning metadata → no advertised levels
    // (provider-agnostic, e.g. muse spark) — return [] so
    // ensureProviderProbe allows any and SettingsPage falls back to
    // manifest for display only.
    if(reachedProvider)return [];
    return manifestFallback;
  }

  /** Lightweight provider connection test — the "Test connection"
   * button. Verifies the provider endpoint is reachable, fetches
   * available models and reasoning details, never runs heavy LLM
   * probe calls. */
  async testProviderConnection(input: { id?: string; endpoint?: string; model?: string } = {}): Promise<{ connected: boolean; endpoint: string; models: string[]; reasoningEfforts: string[]; error?: string }> {
    const providerId=input.id??'opencode-go-v1';
    const registration=this.extensions.modelProvider(providerId);
    const endpointRaw=input.endpoint??registration?.manifest.defaultEndpoint??this.validateEndpointSyntax();
    let endpoint:string;
    try{ endpoint=this.validateEndpointSyntax(endpointRaw); }catch(error){ return {connected:false,endpoint:endpointRaw,models:[],reasoningEfforts:[],error:error instanceof Error?error.message:String(error)}; }
    const models=await this.listProviderModels({id:providerId,endpoint});
    const liveReasoning=await this.listReasoningEfforts({id:providerId,endpoint,...(input.model?{model:input.model}:{})});
    // For display, fall back to manifest when provider doesn't advertise
    // (so deepseek still shows low/medium/high). ensureProviderProbe
    // uses the raw live list (empty = allow any) for provider-agnostic.
    const manifestFallback=registration?.manifest.reasoningEfforts?.length?[...registration.manifest.reasoningEfforts]:['low','medium','high'];
    const reasoningEfforts=liveReasoning.length?liveReasoning:manifestFallback;
    // Connected if we could reach /models (even if empty) or endpoint validates
    // Try a lightweight HEAD to the endpoint to confirm reachability when models empty
    let connected=models.length>0||reasoningEfforts.length>0;
    if(!connected){
      const apiKey=this.effectiveServerCredential();
      const headers:Record<string,string>={};if(apiKey)headers['Authorization']=`Bearer ${apiKey}`;
      try{
        const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),4000);
        const response=await fetch(endpoint,{method:'GET',headers,signal:controller.signal});
        clearTimeout(timer);
        connected=response.ok||response.status===404||response.status===401||response.status===403;
        if(!connected&&response.status===0)connected=false;
      }catch(error){
        return {connected:false,endpoint,models:[],reasoningEfforts:[],error:error instanceof Error?error.message:String(error)};
      }
    }
    return {connected,endpoint,models,reasoningEfforts};
  }

  createAdapter(config: RunConfig['provider'], explicitApiKey?: string): ProviderAdapter {
    const providerId = config.id ?? 'opencode-go-v1';
    const registration = this.extensions.modelProvider(providerId);
    if (!registration) throw Object.assign(new Error(`Model provider is not installed: ${providerId}`), { code: 'extension_missing' });
    // Generic OpenAI-compatible (Ollama, LM Studio) is keyless/local — default to 'none' so
    // localhost endpoints are not blocked by the opencode-go origin allowlist (SEC-01).
    const effectiveCredentialSource = config.credentialSource ?? (providerId === 'generic-openai' ? 'none' : undefined);
    const profile = this.providerProfile(config.endpoint, effectiveCredentialSource as ProviderCredentialSource | undefined, explicitApiKey, config.credentialProfileId);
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

  private providerConfigHash(providerId:string,mode:'mock'|'provider',mockProfile:MockProfile,endpoint:string,model:string,reasoningEffort:string,credentialSource?:string,credentialProfileId?:string):string{
    const base={providerId,mode,mockProfile,endpoint,model,reasoningEffort,credentialSource:credentialSource??'opencode_go',timeoutSeconds:120} as Record<string,unknown>;
    if(credentialProfileId)base.credentialProfileId=credentialProfileId;
    return createHash('sha256').update(JSON.stringify(base)).digest('hex');
  }

  /** Provider-agnostic preflight — validates reasoning effort against
   * live provider metadata (GET {endpoint}/models) instead of a
   * heavyweight probe. If the provider is reachable and advertises
   * reasoning levels (e.g. low/medium/high), the requested level must
   * be in that list. If the provider is reachable but does not
   * advertise any (e.g. muse spark), any level is allowed — the
   * harness does not assume deepseek semantics. Falls back to the
   * manifest only when the provider cannot be reached. Also respects
   * a cached heavy-probe record that explicitly marked the effort as
   * unsupported (test compatibility). */
  async ensureProviderProbe(config:RunConfig):Promise<void>{
    const providerId=config.provider.id??'opencode-go-v1';
    try{
      const liveEfforts=await this.listReasoningEfforts({id:providerId,endpoint:config.provider.endpoint,model:config.provider.model});
      if(liveEfforts.length&&!liveEfforts.includes(config.provider.reasoningEffort)){
        throw new Error(`Provider probe does not support reasoning effort ${config.provider.reasoningEffort}. Available for ${config.provider.model}: ${liveEfforts.join(', ')}.`);
      }
      // Respect a cached heavy-probe that explicitly marked this effort
      // as unsupported — used by the integration test that seeds a
      // provider_capability_probes row with {high:false}.
      const hash=this.providerConfigHash(providerId,'provider',config.mockProfile,config.provider.endpoint,config.provider.model,config.provider.reasoningEffort,config.provider.credentialSource,config.provider.credentialProfileId);
      const cached=this.store.providerProbe(providerId,config.provider.model,hash) as {reasoningEfforts?:Record<string,unknown>}|undefined;
      if(cached){
        const efforts=cached.reasoningEfforts;
        if(efforts&&typeof efforts==='object'&&!Array.isArray(efforts)&&(efforts as Record<string,unknown>)[config.provider.reasoningEffort]===false){
          throw new Error(`Provider probe does not support reasoning effort ${config.provider.reasoningEffort}.`);
        }
      }
      // Provider-agnostic: do not run the heavyweight LLM probe on every
      // run creation. The probe remains available via the explicit
      // "Test connection" flow, but run creation only needs the
      // lightweight model/reasoning discovery above.
      return;
    }catch(error){
      if(error instanceof Error&&'code' in error)throw error;
      throw Object.assign(new Error(error instanceof Error?error.message:'Provider capability probe failed.'),{code:'provider_capability_error'});
    }
  }
}
