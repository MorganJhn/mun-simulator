import { describe, expect, it } from 'vitest';
import { DeterministicMockAdapter, serializeMessages } from '../../packages/providers/src/index.js';

describe('deterministic provider adapter',()=>{
  it('returns the same normalized tool call for the same invocation',async()=>{
    const adapter=new DeterministicMockAdapter('happy_path');const input={runSeed:'seed',delegateId:'del_1',country:'China',reason:'motion_intent' as const,continuation:0,opportunityId:'opp',signal:new AbortController().signal,deadlineAt:Date.now()+60_000,perRequestTimeoutMs:60_000};expect(await adapter.complete(input)).toEqual(await adapter.complete(input));expect((await adapter.probe()).toolCall).toBe(true);
  });
  it('scripts every required fault category without network access',async()=>{
    const adapter=new DeterministicMockAdapter('fault_injection');const base={runSeed:'seed',country:'China',continuation:0,opportunityId:'fault-opportunity',signal:new AbortController().signal,deadlineAt:Date.now()+60_000,perRequestTimeoutMs:60_000};
    await expect(adapter.complete({...base,delegateId:'del_1',reason:'preparation_research'})).resolves.toMatchObject({toolCalls:[{name:'write_research_bank',arguments:{expected_revision:'invalid'}}]});
    await expect(adapter.complete({...base,delegateId:'del_2',reason:'preparation_research'})).resolves.toMatchObject({content:'Synthetic free text without a tool call.',toolCalls:[]});
    await expect(adapter.complete({...base,delegateId:'del_3',reason:'preparation_research'})).resolves.toMatchObject({toolCalls:[{name:'write_research_bank',arguments:{content:expect.stringMatching(/^X{16001}$/)}}]});
    await expect(adapter.complete({...base,delegateId:'del_1',reason:'recognized_speech'})).resolves.toMatchObject({toolCalls:[{name:'give_speech',arguments:{text:expect.stringMatching(/^synthetic /)}}]});
    await expect(adapter.complete({...base,delegateId:'del_1',reason:'motion_intent'})).resolves.toMatchObject({toolCalls:[{name:'raise_motion',arguments:{total_duration_seconds:60}}]});
    await expect(adapter.complete({...base,delegateId:'del_1',reason:'procedural_vote'})).resolves.toMatchObject({toolCalls:[{name:'cast_vote',arguments:{choice:'abstain'}}]});
    await expect(adapter.complete({...base,delegateId:'del_1',reason:'motion_intent',opportunityId:'fault-timeout'})).rejects.toThrow('Synthetic timeout');
    await expect(adapter.complete({...base,delegateId:'del_1',reason:'motion_intent',opportunityId:'fault-transport'})).rejects.toThrow('Synthetic transport failure');
  });
  it('serializes assistant tool_calls and tool_call_id for the strict gateway',()=>{
    expect(serializeMessages([{role:'user',content:'Hello'}])).toEqual([{role:'user',content:'Hello'}]);
    expect(serializeMessages([{role:'assistant',content:'',toolCalls:[{id:'call-1',name:'probe_read',arguments:{value:'42'}}]}])).toEqual([{role:'assistant',content:null,tool_calls:[{id:'call-1',type:'function',function:{name:'probe_read',arguments:JSON.stringify({value:'42'})}}]}]);
    expect(serializeMessages([{role:'tool',toolCallId:'call-1',content:'{"ok":true}'}])).toEqual([{role:'tool',tool_call_id:'call-1',content:'{"ok":true}'}]);
    expect(serializeMessages([{role:'assistant',content:'Plain text.'}])).toEqual([{role:'assistant',content:'Plain text.'}]);
  });
});
