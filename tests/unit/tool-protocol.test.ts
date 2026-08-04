import { describe, expect, it } from 'vitest';
import { toolsFor, validateToolBatch } from '../../packages/domain/src/tools.js';

describe('tool protocol',()=>{
  it('does not expose formal point tools until a point stage enables them',()=>{
    expect(toolsFor('formal_point')).not.toContain('raise_point');
    expect(toolsFor('answer_directed_point')).not.toContain('answer_point');
    expect(toolsFor('formal_point',true)).toContain('raise_point');
    expect(toolsFor('answer_directed_point',true)).toContain('answer_point');
  });
  it('accepts a point only when the caller exposes the point tool',()=>{
    const call={id:'point-1',name:'raise_point' as const,arguments:{opportunity_id:'opp-point',point_type:'order',target:'chair',content:'A procedural question.'}};
    expect(validateToolBatch([call],'formal_point',0,new Set())).toMatchObject({ok:false});
    expect(validateToolBatch([call],'formal_point',0,new Set(),toolsFor('formal_point',true))).toMatchObject({ok:true});
  });
  it('rejects an atomic batch with a terminal action and another call',()=>{
    expect(validateToolBatch([{id:'1',name:'request_floor',arguments:{opportunity_id:'opp'}},{id:'2',name:'inspect_current_state',arguments:{scope:'current'}}],'floor_intent',0,new Set())).toMatchObject({ok:false,error:{code:'invalid_arguments'}});
  });
  it('exposes only the mandatory ballot tool in a procedural vote',()=>{
    expect(validateToolBatch([{id:'1',name:'end_turn',arguments:{opportunity_id:'opp',outcome:'no_action'}}],'procedural_vote',0,new Set())).toMatchObject({ok:false,error:{code:'tool_unavailable'}});
  });
  it('does not apply the conference terminal limit to preparation',()=>{
    expect(validateToolBatch([{id:'1',name:'write_research_bank',arguments:{content:'Research update',expected_revision:0}}],'preparation_research',8,new Set())).toMatchObject({ok:true});
  });
});
