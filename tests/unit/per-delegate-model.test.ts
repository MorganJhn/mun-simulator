import { describe, it, expect } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { RunConfigSchema, CreateRunSchema, RunConfigResponseSchema } from '../../packages/contracts/src/run.js';

describe('per-delegate and per-role models', () => {
  it('accepts delegateModels and roleModels in RunConfigSchema', () => {
    const ok = Value.Check(RunConfigSchema, {
      scenarioId: 's',
      seed: 'seed',
      mode: 'provider',
      mockProfile: 'happy_path',
      rosterSize: 3,
      provider: { endpoint: 'https://x', model: 'gpt-4o', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 60, concurrency: 2 },
      limits: { preparationContinuations: 64, sourceReads: 12, bankCodePoints: 16000, notebookCodePoints: 8000, conferenceContinuations: 8, speechRate: 130 },
      delegateModels: { del_1: 'claude-3.5' },
      roleModels: { chair: 'gpt-4o-mini', monitor: 'gpt-4o-mini' },
    });
    expect(ok).toBe(true);
  });

  it('still accepts old config without new fields', () => {
    const ok = Value.Check(RunConfigSchema, {
      scenarioId: 's',
      seed: 'seed',
      mode: 'provider',
      mockProfile: 'happy_path',
      rosterSize: 3,
      provider: { endpoint: 'https://x', model: 'gpt-4o', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 60, concurrency: 2 },
      limits: { preparationContinuations: 64, sourceReads: 12, bankCodePoints: 16000, notebookCodePoints: 8000, conferenceContinuations: 8, speechRate: 130 },
    });
    expect(ok).toBe(true);
  });

  it('accepts delegateModels/roleModels in CreateRunSchema', () => {
    expect(Value.Check(CreateRunSchema, { scenarioId: 'smoke', delegateModels: { del_1: 'claude' } })).toBe(true);
    expect(Value.Check(CreateRunSchema, { scenarioId: 'smoke', roleModels: { chair: 'gpt-mini' } })).toBe(true);
    expect(Value.Check(CreateRunSchema, { scenarioId: 'smoke' })).toBe(true);
  });

  it('accepts delegateModels/roleModels in RunConfigResponseSchema', () => {
    const ok = Value.Check(RunConfigResponseSchema, {
      scenarioId: 's',
      seed: 'seed',
      mode: 'provider',
      mockProfile: 'happy_path',
      rosterSize: 3,
      provider: { endpoint: 'https://x', model: 'gpt-4o', reasoningEffort: 'low', timeoutSeconds: 30, opportunityTimeoutSeconds: 60, concurrency: 2 },
      limits: { preparationContinuations: 64, sourceReads: 12, bankCodePoints: 16000, notebookCodePoints: 8000, conferenceContinuations: 8, speechRate: 130 },
      delegateModels: { del_1: 'claude' },
      roleModels: { chair: 'gpt-mini' },
    });
    expect(ok).toBe(true);
  });
});
