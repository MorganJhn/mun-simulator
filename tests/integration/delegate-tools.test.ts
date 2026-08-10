import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { DelegateToolExecutor } from '../../packages/application/src/tool-executor.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import type { ProviderAdapter, ProviderCallInput, ProviderCallResult } from '../../packages/providers/src/index.js';
import { leasedAdvance } from '../../packages/test-support/src/index.js';

describe('delegate tool isolation',()=>{
  it('writes only its own notebook and does not reveal private transcript data',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-tools-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const [china,france]=store.delegates(run.id);const own=new DelegateToolExecutor(store,run.id,china!.id);const other=new DelegateToolExecutor(store,run.id,france!.id);
    expect(own.writeConferenceNotes({content:'Private China note',expectedRevision:0},1)).toMatchObject({ok:true});expect(other.readConferenceNotes()).toMatchObject({ok:true,data:{content:''}});expect(own.searchSources({query:'Outer',maxResults:3})).toMatchObject({ok:true});expect(store.db.prepare('SELECT session_id FROM source_accesses WHERE run_id=?').get(run.id)).toMatchObject({session_id:`ses_${china!.id}_preparation_1`});expect(own.readTranscript({anchorEventId:'missing',maxEvents:1})).toMatchObject({ok:false,error:{code:'anchor_not_visible'}});store.close();
  });
});


/** §Phase-1: put the run into a session stage (session_execution + the
 * matching activeSession + its committee_sessions row). */
function enterSessionStage(store: HarnessDatabase, runId: string, stage: string, overrides: { currentSpeakerId?: string | null; remainingSeconds?: number } = {}): void {
  const state = store.state(runId);
  const sessionId = `${runId}_ses_000001`;
  const remainingSeconds = overrides.remainingSeconds ?? 240;
  state.activeSession = { id: sessionId, kind: 'moderated_caucus', stage, status: 'active', topic: 'Test', totalSeconds: 300, remainingSeconds, origin: { type: 'scenario_fallback' }, suspendedPhase: 'motion_validation', returnPhase: 'motion_window', openedStepSeq: 1, speakerSeconds: 60, priorSpeakerId: null, currentSpeakerId: overrides.currentSpeakerId ?? null };
  state.sessionCount = 1;
  store.db.prepare('INSERT INTO committee_sessions(id,run_id,session_kind,status,stage,topic,total_seconds,remaining_seconds,origin_type,origin_ref_id,suspended_phase,return_phase,config_json,opened_step_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(sessionId, runId, 'moderated_caucus', 'active', stage, 'Test', 300, remainingSeconds, 'scenario_fallback', null, 'motion_validation', 'motion_window', JSON.stringify(state.activeSession), null, new Date().toISOString());
  store.db.prepare("UPDATE runs SET phase='session_execution',state_json=? WHERE id=?").run(JSON.stringify(state), runId);
}

describe('provider tool loop',()=>{
  it('compacts a conference session before a hard-stop provider call',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-context-hard-stop-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegate=store.delegates(run.id)[0]!;
    store.db.prepare("UPDATE agent_sessions SET status='archived' WHERE run_id=?").run(run.id);store.addSession(run.id,delegate.id,'conference',1);enterSessionStage(store, run.id, 'floor_window', { remainingSeconds: 300 });let calls=0;const provider:ProviderAdapter={id:'hard-stop',async countTokens(){return{tokens:270000,method:'byte_estimated'};},async probe(){return{};},async complete(){calls+=1;throw new Error('The provider must not receive a hard-stop call.');}};
    await expect(leasedAdvance(store, new SimulationEngine(store, provider), run.id)).resolves.toMatchObject({phase:'session_execution'});expect(calls).toBe(0);expect(store.db.prepare("SELECT COUNT(*) AS n FROM agent_sessions WHERE run_id=? AND delegate_id=? AND phase='conference' AND status='active'").get(run.id,delegate.id)).toMatchObject({n:1});expect(store.events(run.id).some((item)=>item.type==='session.compacted')).toBe(true);store.close();
  });
  it('returns read-only tool results to the provider before it accepts the final action',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-tools-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegateId=store.delegates(run.id)[0]!.id;
    const inputs:ProviderCallInput[]=[];
    const provider:ProviderAdapter={id:'scripted',async countTokens(){return{tokens:1,method:'byte_estimated'};},async probe(){return{};},async complete(input):Promise<ProviderCallResult>{inputs.push(input);if(inputs.length===1)return{content:'',toolCalls:[{id:'read-bank',name:'read_research_bank',arguments:{revision:'latest'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};return{content:'',toolCalls:[{id:'finish',name:'end_preparation',arguments:{outcome:'complete'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};}};
    const result=await leasedAdvance(store, new SimulationEngine(store, provider), run.id);
    const payload=JSON.parse((store.db.prepare('SELECT payload_json FROM invocations WHERE run_id=? ORDER BY created_at LIMIT 1').get(run.id) as {payload_json:string}).payload_json) as {promptTemplateVersion:string;messages:Array<{role:string;content:string}>};
    expect(result).toMatchObject({outcome: 'committed', phase: 'preparation'});expect(inputs).toHaveLength(2);expect(inputs[0]!.messages).toContainEqual(expect.objectContaining({role:'system',content:expect.stringContaining('human MUN delegate assigned to a country')}));expect(inputs[1]!.messages).toContainEqual(expect.objectContaining({role:'tool'}));expect(payload).toMatchObject({promptTemplateVersion:'v1'});expect(payload.messages).toContainEqual(expect.objectContaining({role:'system',content:expect.stringContaining('human MUN delegate assigned to a country')}));expect(store.state(run.id).prepared).toEqual([delegateId]);expect((store.state(run.id).preparationContinuations as Record<string,number>)[delegateId]).toBe(2);expect(store.events(run.id).some((item)=>item.type==='preparation.delegate_closed')).toBe(true);expect(store.db.prepare("SELECT COUNT(*) AS n FROM context_telemetry WHERE run_id=? AND record_state='committed'").get(run.id)).toMatchObject({n:2});expect(store.db.prepare('SELECT COUNT(*) AS n FROM invocations WHERE run_id=?').get(run.id)).toMatchObject({n:2});store.close();
  });
  it('replays a repeated tool-call ID without treating it as a second action',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-replay-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const inputs:ProviderCallInput[]=[];
    const provider:ProviderAdapter={id:'replay-script',async countTokens(){return{tokens:1,method:'byte_estimated'};},async probe(){return{};},async complete(input):Promise<ProviderCallResult>{inputs.push(input);if(input.continuation<2)return{content:'',toolCalls:[{id:'same-read',name:'read_research_bank',arguments:{revision:'latest'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};return{content:'',toolCalls:[{id:'finish',name:'end_preparation',arguments:{outcome:'complete'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};}};
    await leasedAdvance(store, new SimulationEngine(store, provider), run.id);expect(inputs).toHaveLength(3);expect(inputs[2]!.messages).toContainEqual(expect.objectContaining({role:'tool',content:expect.not.stringContaining('duplicate_tool_call')}));expect(store.db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE run_id=? AND provider_call_id='same-read'").get(run.id)).toMatchObject({n:1});store.close();
  });
  it('§Phase H: a replayed multi-tool assistant turn is sent exactly once (canonical outbound order)',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-replay-order-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegateId=store.delegates(run.id)[0]!.id;
    // Call-time snapshots: the live messages array is mutated in place by
    // later rounds, so each round's outbound sequence must be captured when
    // complete() runs, never read back from the shared reference.
    const snapshots:Array<{delegateId:string;continuation:number;roles:Array<{role:string;toolCallId:string|undefined;toolCallIds:string[]|undefined}>}>=[];const tokenSnapshots:Array<{delegateId:string;continuation:number;roles:Array<{role:string;toolCallId:string|undefined;toolCallIds:string[]|undefined}>}>=[];const capture=(input:{delegateId:string;continuation:number;messages?:Array<{role:string;toolCallId?:string;toolCalls?:Array<{id:string}>}>})=>({delegateId:input.delegateId,continuation:input.continuation,roles:(input.messages ?? []).map((message)=>({role:message.role,toolCallId:message.toolCallId,toolCallIds:message.toolCalls?.map((call)=>call.id)}))});
    const twoReads=(delegateId:string)=>[{id:`r1-${delegateId}`,name:'read_research_bank',arguments:{revision:'latest'}},{id:`r2-${delegateId}`,name:'read_research_bank',arguments:{revision:'latest'}}];
    const provider:ProviderAdapter={id:'replay-order',async countTokens(input){tokenSnapshots.push(capture(JSON.parse(input.text) as {delegateId:string;continuation:number;messages:Array<{role:string;toolCallId?:string;toolCalls?:Array<{id:string}>}>}));return{tokens:1,method:'byte_estimated'};},async probe(){return{};},async complete(input):Promise<ProviderCallResult>{snapshots.push(capture(input));if(input.continuation===0||input.continuation===1)return{content:'',toolCalls:twoReads(input.delegateId),rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};return{content:'',toolCalls:[{id:`finish-${input.delegateId}`,name:'end_preparation',arguments:{outcome:'complete'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};}};
    await leasedAdvance(store, new SimulationEngine(store, provider), run.id);
    const rounds=snapshots.filter((entry)=>entry.delegateId===delegateId);
    expect(rounds.length).toBe(3);
    const replayRound=rounds[1]!;
    // §48: the replay round's outbound tail is assistant(tool_calls) then
    // ONE tool result per replayed call — never a duplicated assistant.
    const tail=replayRound.roles.slice(-3).map((message)=>message.role);
    expect(tail).toEqual(['assistant','tool','tool']);
    const assistantTurns=replayRound.roles.filter((message)=>message.role==='assistant'&&Array.isArray(message.toolCallIds));
    expect(assistantTurns).toHaveLength(1);
    const toolCalls=assistantTurns[0]!.toolCallIds!;
    expect(toolCalls).toEqual([`r1-${delegateId}`,`r2-${delegateId}`]);
    const toolResults=replayRound.roles.slice(-2);
    expect(toolResults.map((message)=>message.toolCallId)).toEqual([`r1-${delegateId}`,`r2-${delegateId}`]);
    // The finish round continues AFTER the replayed results: its snapshot
    // (captured before the terminal append) ends with the replayed
    // assistant(tool_calls) + results, and every round carries exactly ONE
    // assistant turn with tool calls — never a duplicated assistant.
    const finishRound=rounds[2]!;
    expect(finishRound.roles.slice(-3).map((message)=>message.role)).toEqual(['assistant','tool','tool']);
    // Token/context accounting sees the corrected list: countTokens
    // receives the same canonical message sequence for the replay round.
    const tokenRound=tokenSnapshots.find((entry)=>entry.delegateId===delegateId&&entry.continuation===1);
    expect(tokenRound).toBeDefined();
    expect(tokenRound!.roles.slice(-3).map((message)=>message.role)).toEqual(['assistant','tool','tool']);
    expect(tokenRound!.roles.filter((message)=>message.role==='assistant'&&Array.isArray(message.toolCallIds))).toHaveLength(1);
    store.close();
  });
  it('replays a committed call ID when the same conference session receives it again',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-session-replay-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegates=store.delegates(run.id);const speaker=delegates[0]!;const inputs:ProviderCallInput[]=[];
    store.db.prepare("UPDATE agent_sessions SET status='archived' WHERE run_id=?").run(run.id);for(const delegate of delegates)store.addSession(run.id,delegate.id,'conference',1);enterSessionStage(store, run.id, 'listener_batch', { currentSpeakerId: speaker.id });
    const provider:ProviderAdapter={id:'session-replay',async countTokens(){return{tokens:1,method:'byte_estimated'};},async probe(){return{};},async complete(input):Promise<ProviderCallResult>{inputs.push(input);return input.continuation===0?{content:'',toolCalls:[{id:`stable-read-${input.delegateId}`,name:'read_conference_notes',arguments:{revision:'latest'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}}:{content:'',toolCalls:[{id:`end-${input.delegateId}`,name:'end_turn',arguments:{opportunity_id:input.opportunityId,outcome:'observation_complete'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};}};
    const engine=new SimulationEngine(store,provider);await leasedAdvance(store, engine, run.id);enterSessionStage(store, run.id, 'listener_batch', { currentSpeakerId: speaker.id });await leasedAdvance(store, engine, run.id);for(const listener of delegates.slice(1)){expect(store.db.prepare('SELECT COUNT(*) AS n FROM tool_calls WHERE run_id=? AND provider_call_id=?').get(run.id,`stable-read-${listener.id}`)).toMatchObject({n:1});const retry=inputs.filter((input)=>input.delegateId===listener.id&&input.continuation===1).at(-1);expect(retry?.messages).toContainEqual(expect.objectContaining({role:'tool',content:expect.not.stringContaining('duplicate_tool_call')}));}store.close();
  });
  it('gives one private correction after a format failure and accepts the retry',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-tools-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegateId=store.delegates(run.id)[0]!.id;const inputs:ProviderCallInput[]=[];
    const provider:ProviderAdapter={id:'correction-script',async countTokens(){return{tokens:1,method:'byte_estimated'};},async probe(){return{};},async complete(input):Promise<ProviderCallResult>{inputs.push(input);return inputs.length===1?{content:'I will prepare.',toolCalls:[],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}}:{content:'',toolCalls:[{id:'finish',name:'end_preparation',arguments:{outcome:'complete'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};}};
    await expect(leasedAdvance(store, new SimulationEngine(store, provider), run.id)).resolves.toMatchObject({phase:'preparation'});expect(inputs).toHaveLength(2);expect(inputs[1]!.messages).toContainEqual(expect.objectContaining({role:'user',content:expect.stringContaining('invalid_arguments')}));expect(store.state(run.id).prepared).toEqual([delegateId]);store.close();
  });
  it('forces preparation closure after a second format failure',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-tools-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegateId=store.delegates(run.id)[0]!.id;const provider:ProviderAdapter={id:'double-invalid-script',async countTokens(){return{tokens:1,method:'byte_estimated'};},async probe(){return{};},async complete(){return{content:'free text',toolCalls:[],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};}};
    await expect(leasedAdvance(store, new SimulationEngine(store, provider), run.id)).resolves.toMatchObject({phase:'preparation'});expect(store.state(run.id).prepared).toEqual([delegateId]);expect(store.events(run.id).some((item)=>item.type==='preparation.forced_closed')).toBe(true);store.close();
  });
  it('uses finalization-only turns after the research continuation limit',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-tools-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegateId=store.delegates(run.id)[0]!.id;store.db.prepare('UPDATE runs SET state_json=? WHERE id=?').run(JSON.stringify({prepared:[],preparationContinuations:{[delegateId]:16},preparationFinalizations:{},preparationSourceReads:{[delegateId]:12},motionIds:[],orderedMotionIds:[],motionCursor:0,caucusRemaining:0,priorSpeaker:null,currentSpeaker:null}),run.id);let allowed:string[]=[];const provider:ProviderAdapter={id:'finalize-script',async countTokens(){return{tokens:1,method:'byte_estimated'};},async probe(){return{};},async complete(input){allowed=input.allowedToolNames??[];return{content:'',toolCalls:[{id:'finish',name:'end_preparation',arguments:{outcome:'complete'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};}};
    await expect(leasedAdvance(store, new SimulationEngine(store, provider), run.id)).resolves.toMatchObject({phase:'preparation'});expect(store.state(run.id).prepared).toEqual([delegateId]);expect(allowed).toEqual(['read_research_bank','write_research_bank','end_preparation']);expect(store.events(run.id).some((item)=>item.type==='preparation.delegate_closed')).toBe(true);store.close();
  });
  it('moves from the last research turn into finalization before it closes preparation',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-tools-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegateId=store.delegates(run.id)[0]!.id;store.db.prepare('UPDATE runs SET state_json=? WHERE id=?').run(JSON.stringify({prepared:[],preparationContinuations:{[delegateId]:15},preparationFinalizations:{},preparationSourceReads:{},motionIds:[],orderedMotionIds:[],motionCursor:0,caucusRemaining:0,priorSpeaker:null,currentSpeaker:null}),run.id);const reasons:string[]=[];const provider:ProviderAdapter={id:'research-to-finalize',async countTokens(){return{tokens:1,method:'byte_estimated'};},async probe(){return{};},async complete(input){reasons.push(input.reason);return input.reason==='preparation_research'?{content:'',toolCalls:[{id:'read-last',name:'read_research_bank',arguments:{revision:'latest'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}}:{content:'',toolCalls:[{id:'finish-final',name:'end_preparation',arguments:{outcome:'complete'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};}};
    const engine=new SimulationEngine(store,provider);await leasedAdvance(store, engine, run.id);expect(store.state(run.id).prepared).toEqual([]);expect((store.state(run.id).preparationContinuations as Record<string,number>)[delegateId]).toBe(16);await leasedAdvance(store, engine, run.id);expect(store.state(run.id).prepared).toEqual([delegateId]);expect(reasons).toEqual(['preparation_research','preparation_finalize']);store.close();
  });
  it('removes source tools after the preparation source-read limit',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-tools-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegateId=store.delegates(run.id)[0]!.id;store.db.prepare('UPDATE runs SET state_json=? WHERE id=?').run(JSON.stringify({prepared:[],preparationContinuations:{},preparationSourceReads:{[delegateId]:12},motionIds:[],orderedMotionIds:[],motionCursor:0,caucusRemaining:0,priorSpeaker:null,currentSpeaker:null}),run.id);let allowed:string[]=[];const provider:ProviderAdapter={id:'source-limit',async countTokens(){return{tokens:1,method:'byte_estimated'};},async probe(){return{};},async complete(input){allowed=input.allowedToolNames??[];return{content:'',toolCalls:[{id:'finish',name:'end_preparation',arguments:{outcome:'complete'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};}};
    await leasedAdvance(store, new SimulationEngine(store, provider), run.id);expect(allowed).not.toContain('search_sources');expect(allowed).not.toContain('read_source');store.close();
  });
  it('commits each listener note after the model receives its write result',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-listener-notes-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegates=store.delegates(run.id);const speaker=delegates[0]!;const listeners=delegates.slice(1);const inputs:ProviderCallInput[]=[];
    store.db.prepare("UPDATE agent_sessions SET status='archived' WHERE run_id=?").run(run.id);for(const delegate of delegates)store.addSession(run.id,delegate.id,'conference',1);enterSessionStage(store, run.id, 'listener_batch', { currentSpeakerId: speaker.id });
    const provider:ProviderAdapter={id:'listener-notes',async countTokens(){return{tokens:1,method:'byte_estimated'};},async probe(){return{};},async complete(input):Promise<ProviderCallResult>{inputs.push(input);const note=`Listener note from ${input.delegateId}`;if(input.continuation===0)return{content:'',toolCalls:[{id:`note-${input.delegateId}`,name:'write_conference_notes',arguments:{content:note,expected_revision:0}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};return{content:'',toolCalls:[{id:`end-${input.delegateId}`,name:'end_turn',arguments:{opportunity_id:input.opportunityId,outcome:'observation_complete'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};}};
    await expect(leasedAdvance(store, new SimulationEngine(store, provider), run.id)).resolves.toMatchObject({phase:'session_execution'});
    expect((store.state(run.id).activeSession as { stage?: string } | null)?.stage).toBe('floor_window');
    for(const listener of listeners){expect(store.readMemory('notebook',run.id,listener.id)).toMatchObject({content:`Listener note from ${listener.id}`,revision:0});const first=inputs.find((input)=>input.delegateId===listener.id&&input.continuation===0);expect(first?.messages).toContainEqual(expect.objectContaining({role:'user',content:expect.stringContaining('Obligation: mandatory.')}));const second=inputs.find((input)=>input.delegateId===listener.id&&input.continuation===1);expect(second?.messages).toContainEqual(expect.objectContaining({role:'tool',content:expect.stringContaining('staged')}));}
    store.close();
  });
  it('allows three revision-aware notebook mutations in one listener opportunity',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-listener-revisions-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegates=store.delegates(run.id);const speaker=delegates[0]!;const listeners=delegates.slice(1);
    store.db.prepare("UPDATE agent_sessions SET status='archived' WHERE run_id=?").run(run.id);for(const delegate of delegates)store.addSession(run.id,delegate.id,'conference',1);enterSessionStage(store, run.id, 'listener_batch', { currentSpeakerId: speaker.id });
    const provider:ProviderAdapter={id:'listener-revisions',async countTokens(){return{tokens:1,method:'byte_estimated'};},async probe(){return{};},async complete(input):Promise<ProviderCallResult>{if(input.continuation<3)return{content:'',toolCalls:[{id:`note-${input.delegateId}-${input.continuation}`,name:'write_conference_notes',arguments:{content:`Revision ${input.continuation} from ${input.delegateId}`,expected_revision:input.continuation}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};return{content:'',toolCalls:[{id:`end-${input.delegateId}`,name:'end_turn',arguments:{opportunity_id:input.opportunityId,outcome:'observation_complete'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};}};
    await leasedAdvance(store, new SimulationEngine(store, provider), run.id);
    for(const listener of listeners)expect(store.readMemory('notebook',run.id,listener.id)).toMatchObject({revision:2,content:`Revision 2 from ${listener.id}`});store.close();
  });
  it('rejects a listener batch that exceeds the eight-read allowance',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-listener-reads-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegates=store.delegates(run.id);const speaker=delegates[0]!;const inputs:ProviderCallInput[]=[];
    store.db.prepare("UPDATE agent_sessions SET status='archived' WHERE run_id=?").run(run.id);for(const delegate of delegates)store.addSession(run.id,delegate.id,'conference',1);enterSessionStage(store, run.id, 'listener_batch', { currentSpeakerId: speaker.id });
    const provider:ProviderAdapter={id:'listener-reads',async countTokens(){return{tokens:1,method:'byte_estimated'};},async probe(){return{};},async complete(input):Promise<ProviderCallResult>{inputs.push(input);if(input.continuation===0)return{content:'',toolCalls:Array.from({length:9},(_,index)=>({id:`read-${input.delegateId}-${index}`,name:'read_conference_notes',arguments:{revision:'latest'}})),rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};return{content:'',toolCalls:[{id:`end-${input.delegateId}`,name:'end_turn',arguments:{opportunity_id:input.opportunityId,outcome:'observation_complete'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};}};
    await leasedAdvance(store, new SimulationEngine(store, provider), run.id);for(const listener of delegates.slice(1)){const retry=inputs.find((input)=>input.delegateId===listener.id&&input.continuation===1);expect(retry?.messages).toContainEqual(expect.objectContaining({role:'tool',content:expect.stringContaining('budget_exhausted')}));}store.close();
  });
  it('stores full tool-call message payloads in provider_messages and session history',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-payload-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});
    const inputs:ProviderCallInput[]=[];
    const provider:ProviderAdapter={id:'payload-script',async countTokens(){return{tokens:1,method:'byte_estimated'};},async probe(){return{};},async complete(input):Promise<ProviderCallResult>{inputs.push(input);if(inputs.length===1)return{content:'',toolCalls:[{id:'read-bank',name:'read_research_bank',arguments:{revision:'latest'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};return{content:'',toolCalls:[{id:'finish',name:'end_preparation',arguments:{outcome:'complete'}}],rawRequest:{},rawResponse:{},usage:{inputTokens:1,outputTokens:1}};}};
    const engine=new SimulationEngine(store,provider);await leasedAdvance(store, engine, run.id);
    const toolCallId=(item:unknown):string|undefined=>{if(item&&typeof item==='object'&&'toolCallId' in item&&typeof item.toolCallId==='string')return item.toolCallId;return undefined;};const assistantToolIds=(item:unknown):string[]=>{if(!item||typeof item!=='object'||!('toolCalls' in item)||!Array.isArray(item.toolCalls))return[];return item.toolCalls.filter((call):call is {id:string}=>Boolean(call&&typeof call==='object'&&'id' in call&&typeof call.id==='string')).map((call)=>call.id);};
    const messages=store.db.prepare('SELECT role,normalized_content,normalized_payload_json FROM provider_messages WHERE run_id=? ORDER BY created_at,message_order,id').all(run.id) as Array<{role:string;normalized_content:string;normalized_payload_json:string}>;
    // Concurrent invocations interleave rows across sessions, so match by content instead of position.
    const assistant=messages.find((message)=>message.role==='assistant'&&assistantToolIds(JSON.parse(message.normalized_payload_json)).includes('read-bank'));const tool=messages.find((message)=>message.role==='tool'&&toolCallId(JSON.parse(message.normalized_payload_json))==='read-bank');
    expect(JSON.parse(assistant!.normalized_payload_json)).toMatchObject({role:'assistant',content:'',toolCalls:[{id:'read-bank',name:'read_research_bank',arguments:{revision:'latest'}}]});
    expect(JSON.parse(tool!.normalized_payload_json)).toMatchObject({role:'tool',toolCallId:'read-bank',content:expect.stringContaining('"ok":true')});
    // §audit PERF-08: session history materializes from the canonical
    // provider_messages rows (never the history_json blob). Pick the active
    // preparation session whose materialized history holds the scripted call.
    const sessions=store.db.prepare("SELECT delegate_id FROM agent_sessions WHERE run_id=? AND phase='preparation' AND status='active'").all(run.id) as Array<{delegate_id:string}>;
    let materialized: Array<{ role: string; content: string; toolCalls?: Array<{ id: string; name: string }>; toolCallId?: string }> = [];
    for (const session of sessions) {
      const info = store.activeSessionInfo(run.id, session.delegate_id, 'preparation');
      if (info && info.history.some((entry) => entry.role === 'assistant' && assistantToolIds(entry).includes('read-bank'))) { materialized = info.history; break; }
    }
    const historyAssistant=materialized.find((item)=>item.role==='assistant');const historyTool=materialized.find((item)=>toolCallId(item as unknown)==='read-bank');
    expect(historyAssistant).toMatchObject({role:'assistant',content:'',toolCalls:[{id:'read-bank',name:'read_research_bank'}]});
    expect(historyTool).toMatchObject({role:'tool',toolCallId:'read-bank'});
    store.close();
  });
});
