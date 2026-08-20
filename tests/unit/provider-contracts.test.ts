import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import {
  CustomProviderMutationSchema,
  ProviderCapabilityProbeInputSchema,
  ProviderCredentialMutationSchema,
  ProviderListSchema,
  ProviderModelListSchema,
  ProviderProbeResultSchema,
  ProviderReasoningLevelsSchema,
  ProviderRefreshResultSchema,
  RunConfigResponseSchema,
  RunConfigSchema,
  toRunConfigResponse,
  type RunConfig,
} from '../../packages/contracts/src/index.js';

describe('canonical provider contracts', () => {
  it('accepts sanitized provider summaries', () => {
    expect(Value.Check(ProviderListSchema, {
      providers: [{
        id: 'openai',
        title: 'OpenAI',
        kind: 'builtin',
        credential: { configured: false, source: 'none' },
        modelCount: 2,
      }],
    })).toBe(true);
  });

  it('accepts a credential replacement without echoing it in a summary', () => {
    expect(Value.Check(ProviderCredentialMutationSchema, { apiKey: 'sk-secret' })).toBe(true);
  });

  it('accepts custom-provider configuration', () => {
    expect(Value.Check(CustomProviderMutationSchema, {
      baseUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'llama3.1:8b',
      protocol: 'auto',
    })).toBe(true);
  });

  it('accepts sanitized model summaries', () => {
    expect(Value.Check(ProviderModelListSchema, {
      models: [{
        id: 'gpt-4.1-mini',
        name: 'GPT-4.1 mini',
        api: 'openai-responses',
        contextWindow: 1_000_000,
        maxTokens: 32_768,
        reasoning: true,
      }],
    })).toBe(true);
  });

  it('accepts model-specific reasoning-level responses', () => {
    expect(Value.Check(ProviderReasoningLevelsSchema, {
      reasoningLevels: ['low', 'medium', 'high'],
    })).toBe(true);
  });

  it('accepts explicit refresh results', () => {
    expect(Value.Check(ProviderRefreshResultSchema, {
      models: [],
      refreshedAt: '2026-08-20T00:00:00.000Z',
      stale: false,
      error: null,
    })).toBe(true);
  });

  it('requires an explicit model for a capability probe', () => {
    expect(Value.Check(ProviderCapabilityProbeInputSchema, {
      modelId: 'gpt-4.1-mini',
    })).toBe(true);
    expect(Value.Check(ProviderCapabilityProbeInputSchema, {})).toBe(false);
  });

  it('keeps capability payloads open while closing the probe result envelope', () => {
    expect(Value.Check(ProviderProbeResultSchema, {
      connected: true,
      protocol: 'openai-responses',
      models: [],
      reasoningLevels: ['medium'],
      capabilities: { streaming: { supported: true } },
      cached: false,
      error: null,
    })).toBe(true);
    expect(Value.Check(ProviderProbeResultSchema, {
      connected: true,
      protocol: 'openai-responses',
      models: [],
      reasoningLevels: [],
      capabilities: {},
      cached: false,
      error: null,
      unexpected: true,
    })).toBe(false);
  });

  it('preserves a non-secret custom-provider snapshot without exposing credentials', () => {
    const config: RunConfig & {
      provider: RunConfig['provider'] & {
        apiKey: string;
        customProvider: NonNullable<RunConfig['provider']['customProvider']> & { apiKey: string };
      };
    } = {
      scenarioId: 'scenario_1',
      seed: 'seed_1',
      mode: 'provider',
      mockProfile: 'happy_path',
      rosterSize: 1,
      provider: {
        endpoint: 'https://legacy.example/v1',
        model: 'llama3.1:8b',
        reasoningEffort: 'medium',
        timeoutSeconds: 30,
        opportunityTimeoutSeconds: 60,
        concurrency: 1,
        customProvider: {
          baseUrl: 'http://127.0.0.1:11434/v1',
          protocol: 'openai-completions',
          apiKey: 'nested-secret',
        },
        apiKey: 'must-not-leave-the-server',
      },
      limits: {
        preparationContinuations: 0,
        sourceReads: 0,
        bankCodePoints: 1,
        notebookCodePoints: 1,
        conferenceContinuations: 1,
        speechRate: 1,
      },
    };

    const response = toRunConfigResponse(config);

    expect(response.provider.customProvider).toEqual({
      baseUrl: 'http://127.0.0.1:11434/v1',
      protocol: 'openai-completions',
    });
    expect(response.provider).not.toHaveProperty('apiKey');
    expect(response.provider.customProvider).not.toHaveProperty('apiKey');
  });

  it('rejects secrets from closed run-provider envelopes', () => {
    const runConfigWithSecrets = {
      scenarioId: 'scenario_1',
      seed: 'seed_1',
      mode: 'provider',
      mockProfile: 'happy_path',
      rosterSize: 1,
      provider: {
        endpoint: 'https://legacy.example/v1',
        model: 'llama3.1:8b',
        reasoningEffort: 'medium',
        timeoutSeconds: 30,
        opportunityTimeoutSeconds: 60,
        concurrency: 1,
        apiKey: 'provider-secret',
        customProvider: {
          baseUrl: 'http://127.0.0.1:11434/v1',
          protocol: 'openai-completions',
        },
      },
      limits: {
        preparationContinuations: 0,
        sourceReads: 0,
        bankCodePoints: 1,
        notebookCodePoints: 1,
        conferenceContinuations: 1,
        speechRate: 1,
      },
    };

    expect(Value.Check(RunConfigSchema, runConfigWithSecrets)).toBe(false);
    expect(Value.Check(RunConfigResponseSchema, runConfigWithSecrets)).toBe(false);
  });
});
