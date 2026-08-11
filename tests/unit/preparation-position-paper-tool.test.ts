import { describe, expect, it } from 'vitest';
import { ToolSchemas } from '../../packages/contracts/src/index.js';
import { toolsFor } from '../../packages/domain/src/tools.js';

describe('preparation position-paper tool', () => {
  it('exposes a structured whole-paper write during both preparation modes', () => {
    expect(toolsFor('preparation_research')).toContain('write_position_paper');
    expect(toolsFor('preparation_finalize')).toContain('write_position_paper');
    expect(ToolSchemas.write_position_paper).toBeDefined();
  });
});
