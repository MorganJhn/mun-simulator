import { describe, expect, it } from 'vitest';
import { ToolSchemas } from '../../packages/contracts/src/index.js';
import { providerToolDefinitions } from '../../packages/application/src/execution/provider-invocation.js';

describe('providerToolDefinitions', () => {
  it('does not mark the discriminated raise_motion schema as strict', () => {
    const [tool] = providerToolDefinitions(['raise_motion']);

    expect(tool).toEqual({
      type: 'function',
      function: {
        name: 'raise_motion',
        strict: false,
        parameters: ToolSchemas.raise_motion,
      },
    });
  });
});
