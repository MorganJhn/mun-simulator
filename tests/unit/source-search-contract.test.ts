// tests/unit/source-search-contract.test.ts
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';
import {
  CreateRunSchema,
  SourceIndexStatusSchema,
  SourceSearchConfigViewSchema,
} from '../../packages/contracts/src/index.js';

describe('source-search contracts', () => {
  it('accepts explicit immutable run search modes', () => {
    expect(Value.Check(CreateRunSchema, {
      scenarioId: 'smoke-paros',
      sourceSearch: { mode: 'lexical_only' },
    })).toBe(true);
    expect(Value.Check(CreateRunSchema, {
      scenarioId: 'smoke-paros',
      sourceSearch: {
        mode: 'adaptive_hybrid',
        modelFingerprint: 'local:model@revision:q8:mean:l2:segment-v1',
      },
    })).toBe(true);
  });

  it('rejects provider and arbitrary-local embedding choices', () => {
    expect(Value.Check(CreateRunSchema, {
      scenarioId: 'smoke-paros',
      sourceSearch: { mode: 'provider' },
    })).toBe(false);
  });

  it('validates source-index and fixed settings views', () => {
    expect(Value.Check(SourceIndexStatusSchema, {
      scenarioId: 'smoke-paros',
      model: { id: 'builtin-minilm-l6-v2', label: 'MiniLM-L6-v2 (bundled)', fingerprint: 'fp', dimensions: 384 },
      state: 'missing',
      totalResources: 2,
      indexedResources: 1,
      pendingResourceIds: ['rules'],
    })).toBe(true);
    expect(Value.Check(SourceSearchConfigViewSchema, {
      selectedModelId: 'builtin-minilm-l6-v2',
      choices: [
        { id: 'builtin-minilm-l6-v2', label: 'MiniLM-L6-v2 (bundled)', availability: 'available', selected: true },
        { id: 'local-model', label: 'Locally hosted model', availability: 'coming_soon', selected: false },
        { id: 'inference-provider', label: 'Inference provider', availability: 'coming_soon', selected: false },
      ],
    })).toBe(true);
  });
});
