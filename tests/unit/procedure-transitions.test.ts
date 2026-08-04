import { describe, expect, it } from 'vitest';
import { assertTransition } from '../../packages/domain/src/procedure.js';

describe('procedure transitions',()=>{
  it('allows the stage-gated formal point path only after listener processing',()=>{
    expect(()=>assertTransition('listener_batch','formal_point_window')).not.toThrow();
    expect(()=>assertTransition('formal_point_window','point_response')).not.toThrow();
    expect(()=>assertTransition('point_response','floor_window')).not.toThrow();
  });
  it('rejects skipping directly from a speech to a formal point window',()=>{
    expect(()=>assertTransition('speech','formal_point_window')).toThrow('Illegal phase transition');
  });
});
