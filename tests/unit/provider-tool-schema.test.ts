import { describe, expect, it } from 'vitest';
import { providerToolDefinitions } from '../../packages/application/src/execution/provider-invocation.js';

describe('providerToolDefinitions', () => {
  it('flattens the discriminated raise_motion schema for providers that reject object unions', () => {
    const [tool] = providerToolDefinitions(['raise_motion']);

    expect(tool).toEqual({
      type: 'function',
      function: {
        name: 'raise_motion',
        strict: false,
        parameters: {
          type: 'object',
          properties: {
            opportunity_id: { type: 'string' },
            motion_type: { type: 'string', enum: ['moderated_caucus', 'unmoderated_caucus', 'consultation_of_whole', 'present_draft_resolution'] },
            topic: { type: 'string' },
            purpose: { type: 'string' },
            total_duration_seconds: { type: 'integer' },
            speaker_time_seconds: { type: 'integer' },
            turn_duration_seconds: { type: 'integer' },
            draft_resolution_id: { type: 'string' },
          },
          required: ['opportunity_id', 'motion_type'],
          additionalProperties: false,
        },
      },
    });
  });
});
