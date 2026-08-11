/**
 * ProviderConfigurationService (§14 Phase 9) — provider credential/endpoint
 * resolution, runtime settings, and capability probes.
 *
 * Provider-mode credentials go through resolveProviderProfile (origin
 * allowlist); display and mock-mode endpoints only get the protocol/
 * parseability check (mock mode never sends a credential). Raw API keys are
 * accepted for provider PROBES only — persistent runs bind a named
 * credential profile (restart-safe, §corrective S6).
 */
import { createHash } from 'node:crypto';
import type { HarnessDatabase } from '../../persistence/src/index.js';
import { DeterministicMockAdapter } from '../../providers/src/index.js';
import { isApprovedCredentialOrigin, normalizeProviderOrigin, resolveProviderProfile, type ProviderCredentialSource, type ResolvedProviderProfile } from '../../providers/src/origin-policy.js';
import type { MockProfile, RunConfig } from '../../contracts/src/index.js';
import { ValidationError } from './errors.js';
import type { HarnessExtensionRegistry } from '../../extensions/src/registry.js';
import type { ProviderAdapter } from '../../providers/src/types.js';
import type { Scenario } from '../../scenario/src/index.js';
import { validateScenarioExtensionReferences } from '../../scenario/src/extensibility.js';

export type ProviderProbeInput = { id?: string; mode?: 'mock'|'provider'; mockProfile?: MockProfile; endpoint?: string | undefined; credentialSource?: ProviderCredentialSource | undefined; apiKey?: string | undefined; credentialProfileId?: string | undefined; model?: string | undefined; reasoningEffort?: string | undefined };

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
   * provider-mode endpoints. Never throws for mock mode. */
  providerProfile(endpoint: string | undefined, credentialSource: ProviderCredentialSource | undefined, apiKey: string | undefined, credentialProfileId?: string): ResolvedProviderProfile {
    return resolveProviderProfile({ endpoint, credentialSource, apiKey, credentialProfileId });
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

  runtimeSettings(): {provider:{id:'opencode-go-v1';apiKeyConfigured:boolean;endpoint:string;model:string;reasoningEffort:string;timeoutSeconds:number;opportunityTimeoutSeconds:number;concurrency:number};runtime:{host:string;port:number}} { const configuredConcurrency=Number(process.env.MUN_PROVIDER_CONCURRENCY??5);const concurrency=Number.isInteger(configuredConcurrency)&&configuredConcurrency>=1&&configuredConcurrency<=50?configuredConcurrency:5;const configuredPort=Number(process.env.MUN_PORT??4310);const port=Number.isInteger(configuredPort)&&configuredPort>=1&&configuredPort<=65535?configuredPort:4310;const endpoint=this.validateEndpointSyntax();return {provider:{id:'opencode-go-v1',apiKeyConfigured:Boolean(process.env.OPENCODE_GO_API_KEY?.trim())&&isApprovedCredentialOrigin(endpoint),endpoint,model:'deepseek-v4-flash',reasoningEffort:'high',timeoutSeconds:120,opportunityTimeoutSeconds:480,concurrency},runtime:{host:process.env.MUN_HOST??'127.0.0.1',port}};}

  listProviderProbes():unknown[]{return this.store.listProviderProbes();}

  async probeProvider(input: ProviderProbeInput = {}): Promise<Record<string,unknown>> { const mode=input.mode??'mock'; const profile=input.mockProfile??'happy_path'; const providerId=input.id??'opencode-go-v1';const registration=this.extensions.modelProvider(providerId);if(mode==='provider'&&!registration)throw Object.assign(new Error(`Model provider is not installed: ${providerId}`),{code:'extension_missing'});const model=input.model??registration?.manifest.defaultModel??'deepseek-v4-flash'; const reasoningEffort=input.reasoningEffort??'high'; const resolved=mode==='mock'?{endpoint:this.validateEndpointSyntax(input.endpoint),apiKey:undefined as string|undefined,credentialSource:'none' as const}:this.providerProfile(input.endpoint??registration?.manifest.defaultEndpoint,input.credentialSource,input.apiKey,input.credentialProfileId);const endpoint=resolved.endpoint;const adapter=mode==='mock'?new DeterministicMockAdapter(profile):registration!.factory({endpoint,model,...(resolved.apiKey===undefined?{}:{apiKey:resolved.apiKey})}); const capability=await adapter.probe({reasoningEffort}); const configHash=this.providerConfigHash(providerId,mode,profile,endpoint,model,reasoningEffort,resolved.credentialSource); this.store.saveProviderProbe(`probe_${createHash('sha256').update(configHash).digest('hex').slice(0,20)}`,providerId,model,configHash,mode==='mock'?'local':new URL(endpoint).origin,JSON.stringify(capability),new Date().toISOString()); return capability; }

  private providerConfigHash(providerId:string,mode:'mock'|'provider',mockProfile:MockProfile,endpoint:string,model:string,reasoningEffort:string,credentialSource?:string,credentialProfileId?:string):string{return createHash('sha256').update(JSON.stringify({providerId,mode,mockProfile,endpoint,model,reasoningEffort,credentialSource:credentialSource??'opencode_go',credentialProfileId:credentialProfileId??null,timeoutSeconds:120})).digest('hex');}

  /** Probe-or-reuse the capability record for a provider-mode run config;
   * a run whose provider lacks the requested reasoning effort fails fast. */
  async ensureProviderProbe(config:RunConfig):Promise<void>{const providerId=config.provider.id??'opencode-go-v1';const hash=this.providerConfigHash(providerId,'provider',config.mockProfile,config.provider.endpoint,config.provider.model,config.provider.reasoningEffort,config.provider.credentialSource,config.provider.credentialProfileId);try{const capability=this.store.providerProbe(providerId,config.provider.model,hash)??await this.probeProvider({id:providerId,mode:'provider',mockProfile:config.mockProfile,endpoint:config.provider.endpoint,credentialSource:config.provider.credentialSource,credentialProfileId:config.provider.credentialProfileId,model:config.provider.model,reasoningEffort:config.provider.reasoningEffort});const efforts=capability.reasoningEfforts;if(!efforts||typeof efforts!=='object'||Array.isArray(efforts)||(efforts as Record<string,unknown>)[config.provider.reasoningEffort]!==true)throw new Error(`Provider probe does not support reasoning effort ${config.provider.reasoningEffort}.`);}catch(error){throw Object.assign(new Error(error instanceof Error?error.message:'Provider capability probe failed.'),{code:'provider_capability_error'});}}
}
