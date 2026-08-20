import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { describe, expect, it } from 'vitest';
import { createCoreExtensionRegistry } from '../../packages/extensions/src/core.js';
import { canonicalProviderId, isCuratedProvider, providerEnvironmentKey } from '../../packages/providers/src/pi/provider-policy.js';

const builtinById = new Map(builtinProviders().map((provider) => [provider.id, provider]));

describe('Pi provider policy', () => {
  it('canonicalizes legacy provider ids and exposes only curated API-key providers', () => {
    expect(canonicalProviderId('opencode-go-v1')).toBe('opencode-go');
    expect(canonicalProviderId('generic-openai')).toBe('custom-openai');
    expect(isCuratedProvider(builtinById.get('openai')!)).toBe(true);
    expect(isCuratedProvider(builtinById.get('amazon-bedrock')!)).toBe(false);
    expect(providerEnvironmentKey('openai')).toBe('OPENAI_API_KEY');
  });

  it('locks the curated Pi 0.84.2 provider list and its environment keys', () => {
    const curated = builtinProviders().filter(isCuratedProvider);
    expect(curated.map((provider) => provider.id)).toEqual([
      'ant-ling',
      'anthropic',
      'baseten',
      'cerebras',
      'deepseek',
      'fireworks',
      'github-copilot',
      'google',
      'groq',
      'huggingface',
      'kimi-coding',
      'minimax',
      'minimax-cn',
      'mistral',
      'moonshotai',
      'moonshotai-cn',
      'nvidia',
      'openai',
      'opencode',
      'opencode-go',
      'openrouter',
      'qwen-token-plan',
      'qwen-token-plan-cn',
      'qwen-token-plan-individual',
      'together',
      'vercel-ai-gateway',
      'xai',
      'xiaomi',
      'xiaomi-token-plan-ams',
      'xiaomi-token-plan-cn',
      'xiaomi-token-plan-sgp',
      'zai',
      'zai-coding-cn',
    ]);
    expect(Object.fromEntries(curated.map((provider) => [provider.id, providerEnvironmentKey(provider.id)]))).toEqual({
      'ant-ling': 'ANT_LING_API_KEY',
      anthropic: 'ANTHROPIC_API_KEY',
      baseten: 'BASETEN_API_KEY',
      cerebras: 'CEREBRAS_API_KEY',
      deepseek: 'DEEPSEEK_API_KEY',
      fireworks: 'FIREWORKS_API_KEY',
      'github-copilot': 'COPILOT_GITHUB_TOKEN',
      google: 'GEMINI_API_KEY',
      groq: 'GROQ_API_KEY',
      huggingface: 'HF_TOKEN',
      'kimi-coding': 'KIMI_API_KEY',
      minimax: 'MINIMAX_API_KEY',
      'minimax-cn': 'MINIMAX_CN_API_KEY',
      mistral: 'MISTRAL_API_KEY',
      moonshotai: 'MOONSHOT_API_KEY',
      'moonshotai-cn': 'MOONSHOT_API_KEY',
      nvidia: 'NVIDIA_API_KEY',
      openai: 'OPENAI_API_KEY',
      opencode: 'OPENCODE_API_KEY',
      'opencode-go': 'OPENCODE_GO_API_KEY',
      openrouter: 'OPENROUTER_API_KEY',
      'qwen-token-plan': 'QWEN_TOKEN_PLAN_API_KEY',
      'qwen-token-plan-cn': 'QWEN_TOKEN_PLAN_CN_API_KEY',
      'qwen-token-plan-individual': 'QWEN_TOKEN_PLAN_API_KEY',
      together: 'TOGETHER_API_KEY',
      'vercel-ai-gateway': 'AI_GATEWAY_API_KEY',
      xai: 'XAI_API_KEY',
      xiaomi: 'XIAOMI_API_KEY',
      'xiaomi-token-plan-ams': 'XIAOMI_TOKEN_PLAN_AMS_API_KEY',
      'xiaomi-token-plan-cn': 'XIAOMI_TOKEN_PLAN_CN_API_KEY',
      'xiaomi-token-plan-sgp': 'XIAOMI_TOKEN_PLAN_SGP_API_KEY',
      zai: 'ZAI_API_KEY',
      'zai-coding-cn': 'ZAI_CODING_CN_API_KEY',
    });
    expect(providerEnvironmentKey('custom-openai')).toBe('MUN_CUSTOM_OPENAI_API_KEY');
  });

  it('registers curated Pi providers and derives catalog defaults from Pi models', () => {
    const registry = createCoreExtensionRegistry();
    const curated = builtinProviders().filter(isCuratedProvider);
    const expectedIds = curated.map((provider) => provider.id).sort();

    expect(registry.piModelProviders().map(({ manifest }) => manifest.id)).toEqual(expectedIds);
    expect(registry.catalog().modelProviders.map((manifest) => manifest.id)).toEqual([...expectedIds, 'custom-openai'].sort());
    expect(registry.piModelProvider('custom-openai')).toBeUndefined();
    expect(registry.modelProvider('opencode-go-v1')).toBeUndefined();
    expect(registry.modelProvider('generic-openai')).toBeUndefined();

    for (const provider of curated) {
      const firstModel = provider.getModels()[0]!;
      const registration = registry.piModelProvider(provider.id)!;
      expect(registration.provider.id).toBe(provider.id);
      expect(registration.manifest).toMatchObject({
        defaultEndpoint: firstModel.baseUrl,
        defaultModel: firstModel.id,
        reasoningEfforts: getSupportedThinkingLevels(firstModel),
      });
      expect(registry.setting(`provider.${provider.id}.api-key`)?.envKey).toBe(providerEnvironmentKey(provider.id));
    }
    expect(registry.setting('provider.custom-openai.api-key')?.envKey).toBe('MUN_CUSTOM_OPENAI_API_KEY');
    expect(registry.setting('provider.opencode-go-v1.api-key')?.envKey).toBe('OPENCODE_GO_API_KEY');
    expect(registry.setting('provider.generic-openai.api-key')?.envKey).toBe('GENERIC_OPENAI_API_KEY');
  });
});
