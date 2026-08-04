import { describe, expect, it } from 'vitest';
import { contextLevel, effectiveRecallLimit, estimateTokens } from '../../packages/domain/src/context.js';

describe('context accounting',()=>{
  it('uses the fixed recall thresholds',()=>{expect(contextLevel(209_999)).toBe('normal');expect(contextLevel(210_000)).toBe('warning');expect(contextLevel(240_000)).toBe('compact');expect(contextLevel(270_000)).toBe('hard_stop');});
  it('uses a conservative UTF-8 byte estimate',()=>{expect(estimateTokens('😀')).toBe(2);expect(effectiveRecallLimit(100_000)).toBe(83_616);});
});
