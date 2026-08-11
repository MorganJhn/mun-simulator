import { describe, expect, it } from 'vitest';
import { normalizeScenarioRunDefaults, scenarioRunDefaultsToYaml } from '../../packages/scenario/src/run-defaults.js';

describe('preparation run defaults', () => {
  it('supplies the generated-token and provider resilience defaults for an older scenario', () => {
    const defaults = normalizeScenarioRunDefaults({});

    expect(defaults.limits.preparationGeneratedTokens).toBe(48_000);
    expect(defaults.providerResilience).toEqual({
      maxAttempts: 3,
      streamingIdleTimeoutSeconds: 60,
    });
  });

  it('round-trips explicit preparation defaults to scenario yaml', () => {
    const defaults = normalizeScenarioRunDefaults({
      limits: { preparation_generated_tokens: 72_000 },
      provider_resilience: { max_attempts: 4, streaming_idle_timeout_seconds: 90 },
    });

    expect(scenarioRunDefaultsToYaml(defaults)).toMatchObject({
      limits: { preparation_generated_tokens: 72_000 },
      provider_resilience: { max_attempts: 4, streaming_idle_timeout_seconds: 90 },
    });
  });
});
