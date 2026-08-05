/**
 * Activity executor (revision directive §5.1, §13).
 *
 * Phase 3 scope: wraps engine execution in first-class activity entities —
 * attempt lifecycle, activity lifecycle, trace nodes, and deterministic
 * preallocation. Provider/tool orchestration migrates into this module in
 * phase 7; for now the engine calls it around its existing loops.
 */
import { HarnessDatabase, SqliteActivityRepository } from '../../persistence/src/index.js';
import { DeterministicIdGenerator } from '../../persistence/src/index.js';
import { ToolSchemas } from '../../contracts/src/index.js';
import type { DelegateView, InvocationReason, RunView, ToolCallInput, ToolResult } from '../../contracts/src/index.js';
import type { ActivityOutcomeType, TraceNodeStatus, TraceNodeType } from '../../domain/src/activity.js';
import type { PlannedActivity, ResolutionPlan } from '../../domain/src/resolution-plan.js';
import { contextLevel } from '../../domain/src/context.js';
import { codePointLength, normalizeText } from '../../domain/src/text.js';
import { toolError, toolsFor, validateToolBatch } from '../../domain/src/tools.js';
import { buildAssignmentPrompt, buildInvocationPrompt, buildProtocolPrompt, PROMPT_TEMPLATE_VERSION } from '../../prompts/src/index.js';
import type { ProviderAdapter, ProviderCallResult, ProviderMessage } from '../../providers/src/index.js';
import { DelegateToolExecutor } from './tool-executor.js';
import type { RuntimeEventService } from './runtime-event-service.js';


// ---- Provider/tool orchestration migrated from SimulationEngine (phase 7, §13.1) ----
type PendingMemoryWrite = {kind:'research'|'notebook';delegateId:string;content:string;codePoints:number};
export type ToolLoopResult = ProviderCallResult & { modelContinuations:number;sourceReads:number;memoryWrites:PendingMemoryWrite[];budgetExhausted?:boolean };
type ActivityLinks = { attemptId: string; activityId: string };
const assistantMessage=(result:ProviderCallResult):ProviderMessage=>({role:'assistant',content:result.content,...(result.toolCalls.length?{toolCalls:result.toolCalls.map((call)=>({id:call.id,name:call.name,arguments:call.arguments}))}:{})});
const toolMessage=(toolCallId:string,content:string):ProviderMessage=>({role:'tool',content,toolCallId});
const storeToolMessage=(store:HarnessDatabase,runId:string,delegateId:string,phase:'preparation'|'conference',invocationId:string,providerCallId:string,content:string,links?:ActivityLinks):void=>{const sessionInfo=store.activeSessionInfo(runId,delegateId,phase);const invocation=store.db.prepare('SELECT invocation_id FROM tool_calls WHERE run_id=? AND provider_call_id=?').get(runId,providerCallId) as {invocation_id:string}|undefined;store.db.prepare('INSERT OR REPLACE INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,staged,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(`pmsg_tool_${providerCallId}`,runId,sessionInfo?.id??null,invocation?.invocation_id??null,1,'tool',content,JSON.stringify(toolMessage(providerCallId,content)),null,null,1,links?.attemptId??null,links?.activityId??null,'staged',new Date().toISOString());};
const conferenceReadTools=new Set(['read_research_bank','read_conference_notes','read_transcript','inspect_current_state']);

export interface AttemptContext {
  attemptId: string;
  runId: string;
  intendedStepSeq: number;
  phaseBefore: string;
  resolutionType: string;
  workerOwner: string;
  workerEpoch: number;
  firstStreamSeq: number;
}

export class ActivityExecutor {
  private readonly ids = new DeterministicIdGenerator();
  private readonly activities: SqliteActivityRepository;

  /** Per (activity, parent) ordinal counters for trace nodes. */
  private readonly nextOrdinal = new Map<string, number>();
  private readonly activityReason: Record<string, InvocationReason> = {
    research_assignment: 'preparation_research',
    preparation_finalization: 'preparation_finalize',
    prepare_motion: 'motion_intent',
    cast_vote: 'procedural_vote',
    request_floor: 'floor_intent',
    deliver_speech: 'recognized_speech',
    listen_to_speech: 'listen_to_utterance',
    raise_point: 'formal_point',
    answer_point: 'answer_directed_point',
  };
  private activityByKey = new Map<string, PlannedActivity>();

  activityKey(activity: PlannedActivity): string {
    const reason = this.activityReason[activity.activityType];
    return reason && activity.actorId ? `${activity.actorId}:${reason}` : 'system';
  }

  activityFor(delegateId: string, reason: InvocationReason): PlannedActivity {
    const activity = this.activityByKey.get(`${delegateId}:${reason}`);
    if (!activity) throw new Error(`No planned activity for ${delegateId}:${reason}`);
    return activity;
  }

  async invoke(run: RunView, delegate: DelegateView, reason: InvocationReason, continuation: number, opportunityId: string, messages: ProviderMessage[], executed: Set<string>, availableToolNames=toolsFor(reason), timeoutMs=run.config.provider.timeoutSeconds*1000, links?: ActivityLinks, ctx?: AttemptContext): Promise<ProviderCallResult> {
    const invocationId=`${run.id}_inv_${String(run.stepSeq+1).padStart(6,'0')}_${delegate.id}_${reason}_${continuation}`;
    const sessionPhase=reason.startsWith('preparation')?'preparation':'conference';const activeSession=this.store.activeSessionInfo(run.id,delegate.id,sessionPhase);
    this.store.db.prepare('INSERT OR REPLACE INTO invocations(id,run_id,delegate_id,reason,status,stage,step_attempt_id,activity_id,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(invocationId,run.id,delegate.id,reason,'running','staged',links?.attemptId??null,links?.activityId??null,JSON.stringify({opportunityId,continuation}),new Date().toISOString());
    try { const allowedToolNames=availableToolNames; const input={runSeed:run.seed,delegateId:delegate.id,country:delegate.country,reason,continuation,opportunityId,messages,allowedToolNames,reasoningEffort:run.config.provider.reasoningEffort,timeoutMs,correlationId:invocationId,tools:allowedToolNames.map((name)=>({type:'function' as const,function:{name,strict:true,parameters:ToolSchemas[name]}}))};this.store.db.prepare('UPDATE invocations SET payload_json=? WHERE id=?').run(JSON.stringify({opportunityId,continuation,promptTemplateVersion:PROMPT_TEMPLATE_VERSION,messages,allowedToolNames}),invocationId);const counted=await this.provider.countTokens({text:JSON.stringify(input)});const estimatedTokens=counted.tokens+8192;const level=contextLevel(estimatedTokens);this.store.db.prepare('INSERT OR REPLACE INTO context_telemetry(id,run_id,delegate_id,session_id,invocation_id,estimated_tokens,level,estimated,staged,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(`ctx_${invocationId}`,run.id,delegate.id,activeSession?.id??null,invocationId,estimatedTokens,level,1,1,links?.attemptId??null,links?.activityId??null,'staged',new Date().toISOString());if(sessionPhase==='conference'&&level==='hard_stop')throw Object.assign(new Error('The conference session reached the recall limit.'),{code:'context_hard_stop',delegateId:delegate.id});const invocationNode=ctx&&links?this.invocationNode(ctx,links.activityId,`Provider invocation ${continuation + 1}`,{invocationId,model:run.config.provider.model,reason}):null;if(ctx&&links)this.childNode(ctx,links.activityId,invocationNode!,'context_delivery','Context delivered',{estimatedTokens,level});const result=await this.provider.complete(input);for(const call of result.toolCalls){if(ctx&&links)this.childNode(ctx,links.activityId,invocationNode!,'tool_call',call.name,{providerCallId:call.id,status:'validated'});}
      const validation=result.toolCalls.some((call)=>!allowedToolNames.includes(call.name as never))?toolError('tool_unavailable','That action is not available during this opportunity.',true):validateToolBatch(result.toolCalls as ToolCallInput[],reason,continuation,new Set(),allowedToolNames);
      const status=validation.ok?'validated':'format_failure';
      this.store.db.prepare('INSERT OR REPLACE INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,staged,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(`pmsg_${invocationId}`,run.id,activeSession?.id??null,invocationId,0,'assistant',result.content,JSON.stringify(assistantMessage(result)),JSON.stringify(result.rawRequest),JSON.stringify(result.rawResponse),1,links?.attemptId??null,links?.activityId??null,'staged',new Date().toISOString());
      for(const call of result.toolCalls){this.store.db.prepare('INSERT OR IGNORE INTO tool_calls(id,run_id,invocation_id,provider_call_id,name,arguments_json,result_json,status,idempotency_hash,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(`tool_${call.id}`,run.id,invocationId,call.id,call.name,JSON.stringify(call.arguments),JSON.stringify(validation),status,call.id,links?.attemptId??null,links?.activityId??null,'staged',new Date().toISOString());}
      this.store.db.prepare("UPDATE invocations SET status=? WHERE id=?").run(status,invocationId);if(!validation.ok)throw Object.assign(new Error(validation.error.message),{code:validation.error.code,response:result,toolResult:validation});if(ctx&&links)this.completeNode(ctx,invocationNode!,'completed',{usage:result.usage,finishReason:result.finishReason??null});return result;
    } catch(error) { if(!(error&&typeof error==='object'&&'response' in error))this.store.db.prepare("UPDATE invocations SET status='failed' WHERE id=?").run(invocationId);throw error; }
  }

  async runToolLoop(ctx: AttemptContext, run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, continuationStart = 0, sourceReadsStart = 0, finalizationStart = 0, pointsEnabled = false): Promise<ToolLoopResult> {
    const activity=this.activityFor(delegate.id,reason);const links:ActivityLinks={attemptId:ctx.attemptId,activityId:activity.id};
    this.startActivity(ctx,activity);
    try{const result=await this.runToolLoopInner(run,delegate,reason,opportunityId,continuationStart,sourceReadsStart,finalizationStart,pointsEnabled,links,ctx);this.completeActivity(ctx,activity,{type:'terminal_action',ref:result.toolCalls[0]?.id??null,summary:`${reason} completed.`});return result;}catch(error){this.failActivity(ctx,activity,error instanceof Error?error:new Error(String(error)));throw error;}
  }

  async runToolLoopInner(run: RunView, delegate: DelegateView, reason: InvocationReason, opportunityId: string, continuationStart = 0, sourceReadsStart = 0, finalizationStart = 0, pointsEnabled = false, links: ActivityLinks, ctx?: AttemptContext): Promise<ToolLoopResult> {
    const phase=reason.startsWith('preparation')?'preparation':'conference';
    const scenario=this.store.scenario(run.id);const session=this.store.activeSessionInfo(run.id,delegate.id,phase);const unseen=this.store.events(run.id,'public').filter((item)=>(item.publicSeq??0)>(session?.cursor??0)).map((item)=>item.content);const baseTools=toolsFor(reason,pointsEnabled);const allowedTools=reason==='preparation_research'&&sourceReadsStart>=run.config.limits.sourceReads?baseTools.filter((tool)=>tool!=='search_sources'&&tool!=='read_source'):baseTools;const mandatory=reason==='procedural_vote'||reason==='recognized_speech'||reason==='listen_to_utterance'||reason==='answer_directed_point';
    const messages:ProviderMessage[]=[
      {role:'system',content:buildProtocolPrompt()},
      {role:'system',content:buildAssignmentPrompt({country:delegate.country,committee:scenario.committee,agenda:scenario.agenda,knowledgeDate:scenario.knowledgeDate})},
      ...(session?.history??[]),
      {role:'user',content:`${buildInvocationPrompt({reason,publicEvents:unseen,phase:run.phase,tools:allowedTools,obligation:mandatory?'mandatory':'optional'})}\n\nProcedure snapshot:\n${JSON.stringify(this.store.state(run.id))}\n\nOpportunity ID: ${opportunityId}.`}
    ];
    const executed=new Set<string>((session?this.store.db.prepare('SELECT DISTINCT tool_calls.provider_call_id FROM tool_calls JOIN provider_messages ON provider_messages.invocation_id=tool_calls.invocation_id WHERE tool_calls.run_id=? AND provider_messages.session_id=? AND provider_messages.staged=0').all(run.id,session.id) as Array<{provider_call_id:string}>:[]).map((row)=>row.provider_call_id)); const deadline=Date.now()+run.config.provider.opportunityTimeoutSeconds*1000;let correctionUsed=false;let sourceReads=sourceReadsStart;let conferenceReads=0;const memoryWrites:PendingMemoryWrite[]=[];
    const maxContinuations=reason==='preparation_finalize'?Math.max(0,2-finalizationStart):phase==='preparation'?Math.max(0,run.config.limits.preparationContinuations-continuationStart):run.config.limits.conferenceContinuations;
    for(let localContinuation=0;localContinuation<maxContinuations;localContinuation+=1){
      const continuation=continuationStart+localContinuation;
      const remaining=Math.min(run.config.provider.timeoutSeconds*1000,deadline-Date.now());if(remaining<=0)return{...this.safeResolution(reason,opportunityId),modelContinuations:localContinuation,sourceReads:sourceReads-sourceReadsStart,memoryWrites:[],budgetExhausted:true};let available=reason==='preparation_research'&&sourceReads>=run.config.limits.sourceReads?baseTools.filter((tool)=>tool!=='search_sources'&&tool!=='read_source'):baseTools;if(phase==='conference'&&conferenceReads>=8)available=available.filter((tool)=>!conferenceReadTools.has(tool));let result:ProviderCallResult;try{result=await this.invoke(run,delegate,reason,continuation,opportunityId,messages,executed,available,remaining,links,ctx);}catch(error){const failure=error as Error&{code?:string;response?:ProviderCallResult;toolResult?:ToolResult};if(!failure.response||!failure.toolResult||failure.toolResult.ok)throw error;if(correctionUsed||failure.toolResult.error.retryable===false)return{...this.safeResolution(reason,opportunityId),modelContinuations:localContinuation+1,sourceReads:sourceReads-sourceReadsStart,memoryWrites:[]};correctionUsed=true;const content=JSON.stringify(failure.toolResult);const correctionPayload=(callId:string,role:'tool'|'user',text:string)=>JSON.stringify({role,content:text,...(role==='tool'?{toolCallId:callId}:{})});if(failure.response.toolCalls.length){messages.push(assistantMessage(failure.response));for(const call of failure.response.toolCalls)messages.push(toolMessage(call.id,content));}else{messages.push({role:'user',content:JSON.stringify(failure.toolResult)});}const sessionInfo=this.store.activeSessionInfo(run.id,delegate.id,phase);const invocationId=`${run.id}_inv_${String(run.stepSeq+1).padStart(6,'0')}_${delegate.id}_${reason}_${continuation}`;if(failure.response.toolCalls.length){for(const [index,call] of failure.response.toolCalls.entries())this.store.db.prepare('INSERT OR REPLACE INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,staged,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(`pmsg_correction_${invocationId}_${index}`,run.id,sessionInfo?.id??null,invocationId,1,'tool',content,correctionPayload(call.id,'tool',content),null,null,1,links.attemptId,links.activityId,'staged',new Date().toISOString());}else this.store.db.prepare('INSERT OR REPLACE INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,staged,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(`pmsg_correction_${invocationId}_user`,run.id,sessionInfo?.id??null,invocationId,1,'user',JSON.stringify(failure.toolResult),correctionPayload('','user',JSON.stringify(failure.toolResult)),null,null,1,links.attemptId,links.activityId,'staged',new Date().toISOString());continue;}
      messages.push(assistantMessage(result));
      const replayed=result.toolCalls.filter((call)=>executed.has(call.id));
      if(replayed.length){if(replayed.length!==result.toolCalls.length)throw Object.assign(new Error('A replayed tool call cannot be combined with a new call.'),{code:'duplicate_tool_call'});messages.push(assistantMessage(result));for(const call of replayed){const saved=this.store.db.prepare('SELECT result_json FROM tool_calls WHERE run_id=? AND provider_call_id=?').get(run.id,call.id) as {result_json:string}|undefined;if(!saved)throw new Error('The original tool result is unavailable.');messages.push(toolMessage(call.id,saved.result_json));storeToolMessage(this.store,run.id,delegate.id,phase,`${run.id}_inv_${String(run.stepSeq+1).padStart(6,'0')}_${delegate.id}_${reason}_${continuation}`,call.id,saved.result_json,links);}continue;}
      const validation=validateToolBatch(result.toolCalls as ToolCallInput[],reason,continuation,executed,available);
      if(!validation.ok)throw Object.assign(new Error(validation.error.message),{code:validation.error.code});
      for(const call of result.toolCalls)executed.add(call.id);
      const resultData=validation.data as {readOnly:boolean;terminal:boolean};
      if(resultData.terminal){const content=JSON.stringify(validation);for(const call of result.toolCalls){storeToolMessage(this.store,run.id,delegate.id,phase,`${run.id}_inv_${String(run.stepSeq+1).padStart(6,'0')}_${delegate.id}_${reason}_${continuation}`,call.id,content,links);messages.push(toolMessage(call.id,content));}return {...result,modelContinuations:localContinuation+1,sourceReads:sourceReads-sourceReadsStart,memoryWrites};}
      const mutation=result.toolCalls.find((call)=>call.name==='write_research_bank'||call.name==='write_conference_notes');
      if(mutation){
        const kind=mutation.name==='write_research_bank'?'research':'notebook';const stored=this.store.readMemory(kind,run.id,delegate.id);const priorWrites=memoryWrites.filter((write)=>write.kind===kind);const current={...stored,revision:stored.revision+priorWrites.length};const content=normalizeText(String(mutation.arguments.content??''));const codePoints=codePointLength(content);const limit=kind==='research'?run.config.limits.bankCodePoints:run.config.limits.notebookCodePoints;const mutationLimit=phase==='conference'&&kind==='notebook'?3:1;
        const toolResult:ToolResult=priorWrites.length>=mutationLimit||priorWrites.some((write)=>write.content===content)?toolError('duplicate_mutation','The Chair can accept only distinct permitted memory updates in this opportunity.',true):Number(mutation.arguments.expected_revision)!==current.revision?toolError('revision_conflict','The stored revision changed. Read the latest revision before you write again.',true):codePoints>limit?toolError('content_too_large','The submitted content exceeds the allowed size.',false):{ok:true,data:{staged:true,kind,revision:current.revision+1,codePoints}};
        this.store.db.prepare('UPDATE tool_calls SET result_json=? WHERE run_id=? AND provider_call_id=?').run(JSON.stringify(toolResult),run.id,mutation.id);const contentResult=JSON.stringify(toolResult);messages.push(toolMessage(mutation.id,contentResult));const sessionInfo=this.store.activeSessionInfo(run.id,delegate.id,phase);const invocation=this.store.db.prepare('SELECT invocation_id FROM tool_calls WHERE run_id=? AND provider_call_id=?').get(run.id,mutation.id) as {invocation_id:string}|undefined;this.store.db.prepare('INSERT OR REPLACE INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,staged,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(`pmsg_tool_${mutation.id}`,run.id,sessionInfo?.id??null,invocation?.invocation_id??null,1,'tool',contentResult,JSON.stringify(toolMessage(mutation.id,contentResult)),null,null,1,links.attemptId,links.activityId,'staged',new Date().toISOString());
        if(!toolResult.ok){if(correctionUsed||toolResult.error.retryable===false)return{...this.safeResolution(reason,opportunityId),modelContinuations:localContinuation+1,sourceReads:sourceReads-sourceReadsStart,memoryWrites:[]};correctionUsed=true;continue;}
        memoryWrites.push({kind,delegateId:delegate.id,content,codePoints});if(kind==='research')return {...result,modelContinuations:localContinuation+1,sourceReads:sourceReads-sourceReadsStart,memoryWrites};continue;
      }
      if(!resultData.readOnly)return {...result,modelContinuations:localContinuation+1,sourceReads:sourceReads-sourceReadsStart,memoryWrites};
      const readBatch=result.toolCalls.filter((call)=>conferenceReadTools.has(call.name)).length;
      if(phase==='conference'&&conferenceReads+readBatch>8){const toolResult=toolError('budget_exhausted','The available reading time for this opportunity has ended.',true);for(const call of result.toolCalls)this.store.db.prepare('UPDATE tool_calls SET result_json=? WHERE run_id=? AND provider_call_id=?').run(JSON.stringify(toolResult),run.id,call.id);const content=JSON.stringify(toolResult);for(const call of result.toolCalls){messages.push(toolMessage(call.id,content));storeToolMessage(this.store,run.id,delegate.id,phase,`${run.id}_inv_${String(run.stepSeq+1).padStart(6,'0')}_${delegate.id}_${reason}_${continuation}`,call.id,content,links);}if(correctionUsed)return{...this.safeResolution(reason,opportunityId),modelContinuations:localContinuation+1,sourceReads:sourceReads-sourceReadsStart,memoryWrites:[]};correctionUsed=true;continue;}
      conferenceReads+=readBatch;
      sourceReads+=result.toolCalls.filter((call)=>call.name==='search_sources'||call.name==='read_source').length;
      for(const call of result.toolCalls){
        const toolResult=this.executeReadOnlyTool(run,delegate,call as ToolCallInput,links);
        this.store.db.prepare('UPDATE tool_calls SET result_json=? WHERE run_id=? AND provider_call_id=?').run(JSON.stringify(toolResult),run.id,call.id);
        const content=JSON.stringify(toolResult);
        messages.push(toolMessage(call.id,content));
        const session=this.store.activeSessionInfo(run.id,delegate.id,phase);const invocation=this.store.db.prepare('SELECT invocation_id FROM tool_calls WHERE run_id=? AND provider_call_id=?').get(run.id,call.id) as {invocation_id:string}|undefined;
        this.store.db.prepare('INSERT OR REPLACE INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,staged,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(`pmsg_tool_${call.id}`,run.id,session?.id??null,invocation?.invocation_id??null,1,'tool',content,JSON.stringify(toolMessage(call.id,content)),null,null,1,links.attemptId,links.activityId,'staged',new Date().toISOString());
      }
    }
    return {...this.safeResolution(reason,opportunityId),modelContinuations:maxContinuations,sourceReads:sourceReads-sourceReadsStart,memoryWrites:[],budgetExhausted:true};
  }

  safeResolution(reason:InvocationReason,opportunityId:string):ProviderCallResult{const callFor:Record<InvocationReason,{name:string;arguments:Record<string,unknown>}>={preparation_research:{name:'end_preparation',arguments:{outcome:'complete'}},preparation_finalize:{name:'end_preparation',arguments:{outcome:'complete'}},motion_intent:{name:'end_turn',arguments:{opportunity_id:opportunityId,outcome:'no_action'}},procedural_vote:{name:'cast_vote',arguments:{opportunity_id:opportunityId,ballot_id:'ballot_current',choice:'no'}},floor_intent:{name:'end_turn',arguments:{opportunity_id:opportunityId,outcome:'no_action'}},recognized_speech:{name:'give_speech',arguments:{opportunity_id:opportunityId,text:''}},listen_to_utterance:{name:'end_turn',arguments:{opportunity_id:opportunityId,outcome:'observation_complete'}},formal_point:{name:'end_turn',arguments:{opportunity_id:opportunityId,outcome:'no_action'}},answer_directed_point:{name:'answer_point',arguments:{opportunity_id:opportunityId,point_event_id:'point_current',text:'The Chair records no further response.'}}};const call=callFor[reason];return{content:'',toolCalls:[{id:`safe_${reason}_${opportunityId}`,name:call.name,arguments:call.arguments}],rawRequest:{},rawResponse:{safeOutcome:true},usage:{inputTokens:0,outputTokens:0}};}

  executeReadOnlyTool(run: RunView, delegate: DelegateView, call: ToolCallInput, links?: ActivityLinks): ToolResult {
    const tools=new DelegateToolExecutor(this.store,run.id,delegate.id,links);
    switch(call.name){
      case 'search_sources': return tools.searchSources({query:String(call.arguments.query),maxResults:Number(call.arguments.max_results)});
      case 'read_source': return tools.readSource({sourceId:String(call.arguments.source_id),chunkIndex:Number(call.arguments.chunk_index)});
      case 'read_research_bank': return tools.readResearchBank();
      case 'read_conference_notes': return tools.readConferenceNotes();
      case 'read_transcript': return tools.readTranscript({anchorEventId:String(call.arguments.anchor_event_id),maxEvents:Number(call.arguments.max_events)});
      case 'inspect_current_state': return tools.inspectCurrentState();
      default: throw new Error(`Tool ${call.name} is not read-only.`);
    }
  }


  constructor(private readonly store: HarnessDatabase, private readonly spine: RuntimeEventService, private readonly provider: ProviderAdapter) {
    this.activities = new SqliteActivityRepository(store.db);
  }

  /** §12.1: attempt row, step_attempt.started, scheduled activities, events. */
  openAttempt(run: RunView, plan: ResolutionPlan, opts?: { workerOwner?: string }): AttemptContext {
    const workerEpoch = plan.workerEpoch;
    const workerOwner = opts?.workerOwner ?? 'engine'; // §16.2: fenced coordinator workers pass their lease owner
    const retryOf = workerEpoch > 1 ? this.latestAttemptId(run.id, plan.intendedStepSeq, workerEpoch) : null;
    const attemptId = this.ids.stepAttemptId(run.id, plan.intendedStepSeq, workerEpoch);
    const started = this.spine.emit({
      runId: run.id,
      eventType: 'step_attempt.started',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      stepAttemptId: attemptId,
      status: 'running',
      summary: `Step attempt ${plan.intendedStepSeq} started.`,
      payload: { attemptId, intendedStepSeq: plan.intendedStepSeq, phaseBefore: plan.phaseBefore, resolutionType: plan.resolutionType, workerEpoch, ...(retryOf ? { retryOfAttemptId: retryOf } : {}) },
    });
    this.store.db.prepare('INSERT INTO step_attempts(id,run_id,retry_of_attempt_id,intended_step_seq,phase_before,resolution_type,status,worker_owner,worker_epoch,first_stream_seq,last_stream_seq,started_at,finished_at,failure_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(attemptId, run.id, retryOf, plan.intendedStepSeq, plan.phaseBefore, plan.resolutionType, 'running', workerOwner, workerEpoch, started.streamSeq, null, started.occurredAt, null, null);
    if (workerOwner !== 'engine') {
      // §16.4: pause_after_step inspects the active attempt; the coordinator
      // clears it on cancel/commit via clearActiveAttempt.
      this.store.db.prepare('UPDATE run_control SET active_attempt_id=? WHERE run_id=? AND worker_owner=?').run(attemptId, run.id, workerOwner);
    }
    for (const activity of plan.activities) {
      this.store.db.prepare('INSERT INTO activities(id,run_id,step_attempt_id,committed_step_id,parent_activity_id,retry_of_activity_id,opportunity_id,actor_id,activity_type,trigger_type,trigger_ref,status,outcome_type,outcome_ref,summary,started_stream_seq,ended_stream_seq,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(activity.id, run.id, attemptId, null, null, null, activity.opportunityId ?? null, activity.actorId, activity.activityType, activity.triggerType, activity.triggerRef ?? null, 'scheduled', null, null, null, started.streamSeq, null, started.occurredAt, null);
      this.spine.emit({
        runId: run.id,
        eventType: 'activity.scheduled',
        authority: 'observational',
        visibility: 'omniscient',
        channel: 'ambient',
        stepAttemptId: attemptId,
        activityId: activity.id,
        ...(activity.actorId ? { actorId: activity.actorId } : {}),
        status: 'scheduled',
        summary: `${activity.activityType} scheduled.`,
        payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType, ...(activity.triggerRef ? { triggerRef: activity.triggerRef } : {}) },
      });
    }
    this.activityByKey = new Map(plan.activities.map((activity) => [this.activityKey(activity), activity]));
    return { attemptId, runId: run.id, intendedStepSeq: plan.intendedStepSeq, phaseBefore: plan.phaseBefore, resolutionType: plan.resolutionType, workerOwner, workerEpoch, firstStreamSeq: started.streamSeq };
  }

  private latestAttemptId(runId: string, intendedStepSeq: number, workerEpoch: number): string | null {
    const row = this.store.db.prepare('SELECT id FROM step_attempts WHERE run_id=? AND intended_step_seq=? AND worker_epoch<? ORDER BY worker_epoch DESC LIMIT 1').get(runId, intendedStepSeq, workerEpoch) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /** §13: mark the activity running, create root + trigger trace nodes. */
  startActivity(ctx: AttemptContext, activity: PlannedActivity): void {
    this.guard(ctx);
    const started = this.spine.emit({
      runId: ctx.runId,
      eventType: 'activity.started',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'ambient',
      stepAttemptId: ctx.attemptId,
      activityId: activity.id,
      ...(activity.actorId ? { actorId: activity.actorId } : {}),
      status: 'running',
      summary: `${activity.activityType} started.`,
      payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType },
    });
    this.activities.updateStatus({ activityId: activity.id, status: 'running', completedAt: null, startedStreamSeq: started.streamSeq });
    const rootId = this.node(ctx, activity.id, null, 0, 'activity_root', 'running', activity.activityType, {});
    this.node(ctx, activity.id, rootId, 1, 'trigger', 'completed', activity.triggerType, { triggerRef: activity.triggerRef ?? null, opportunityId: activity.opportunityId ?? null });
    this.nextOrdinal.set(activity.id, 2);
  }

  /** A provider-invocation node under the activity root (§3.5). */
  invocationNode(ctx: AttemptContext, activityId: string, label: string, metadata: Record<string, unknown>): string {
    this.guard(ctx);
    const rootId = this.rootNodeId(activityId) ?? null;
    return this.node(ctx, activityId, rootId, this.takeOrdinal(ctx, activityId, rootId), 'provider_invocation', 'running', label, metadata);
  }

  /** A child node under an invocation node (tool call, context delivery...). */
  childNode(ctx: AttemptContext, activityId: string, parentNodeId: string, nodeType: TraceNodeType, label: string, metadata: Record<string, unknown>): string {
    this.guard(ctx);
    return this.node(ctx, activityId, parentNodeId, this.takeOrdinal(ctx, activityId, parentNodeId), nodeType, 'running', label, metadata);
  }

  completeNode(ctx: AttemptContext, nodeId: string, status: TraceNodeStatus, outputRef?: unknown): void {
    const node = this.store.db.prepare('SELECT activity_id,parent_node_id,node_type,revision,label FROM activity_trace_nodes WHERE id=?').get(nodeId) as { activity_id: string; parent_node_id: string | null; node_type: string; revision: number; label: string } | undefined;
    if (!node) return;
    const completed = this.spine.emit({
      runId: ctx.runId,
      eventType: 'trace.node_completed',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'trace',
      stepAttemptId: ctx.attemptId,
      activityId: node.activity_id,
      traceNodeId: nodeId,
      status,
      payload: { activityId: node.activity_id, nodeId, parentNodeId: node.parent_node_id, nodeType: node.node_type, revision: node.revision, status, label: node.label },
    });
    this.store.db.prepare('UPDATE activity_trace_nodes SET status=?,revision=revision+1,completed_at=?,output_ref_json=? WHERE id=?').run(status, completed.occurredAt, outputRef === undefined ? null : JSON.stringify(outputRef), nodeId);
  }

  /** §13.1 end: completed activity + outcome node + event. */
  completeActivity(ctx: AttemptContext, activity: PlannedActivity, outcome: { type: ActivityOutcomeType; ref?: string | null; summary: string }): void {
    this.guard(ctx);
    const completed = this.spine.emit({
      runId: ctx.runId,
      eventType: 'activity.completed',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'ambient',
      stepAttemptId: ctx.attemptId,
      activityId: activity.id,
      ...(activity.actorId ? { actorId: activity.actorId } : {}),
      status: 'completed',
      summary: outcome.summary,
      payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType, outcomeType: outcome.type, outcomeRef: outcome.ref ?? null },
    });
    this.activities.updateStatus({ activityId: activity.id, status: 'completed', completedAt: completed.occurredAt, endedStreamSeq: completed.streamSeq, outcomeType: outcome.type, outcomeRef: outcome.ref ?? null, summary: outcome.summary });
    const rootId = this.rootNodeId(activity.id);
    if (rootId) this.completeNode(ctx, rootId, 'completed');
    this.node(ctx, activity.id, rootId ?? null, this.takeOrdinal(ctx, activity.id, rootId ?? null), 'outcome', 'completed', outcome.type, { outcomeRef: outcome.ref ?? null });
  }

  /** Failed activity: failure node + event. */
  failActivity(ctx: AttemptContext, activity: PlannedActivity, error: Error): void {
    const failed = this.spine.emit({
      runId: ctx.runId,
      eventType: 'activity.failed',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'ambient',
      stepAttemptId: ctx.attemptId,
      activityId: activity.id,
      ...(activity.actorId ? { actorId: activity.actorId } : {}),
      status: 'failed',
      summary: error.message,
      payload: { activityId: activity.id, activityType: activity.activityType, actorId: activity.actorId, ordinal: activity.ordinal, triggerType: activity.triggerType, error: { message: error.message } },
    });
    this.activities.updateStatus({ activityId: activity.id, status: 'failed', completedAt: failed.occurredAt, endedStreamSeq: failed.streamSeq, outcomeType: 'failure', outcomeRef: null, summary: error.message });
    const rootId = this.rootNodeId(activity.id);
    if (rootId) this.completeNode(ctx, rootId, 'failed');
    this.node(ctx, activity.id, rootId ?? null, this.takeOrdinal(ctx, activity.id, rootId ?? null), 'failure', 'failed', 'failure', { message: error.message });
  }

  /** §16.4 stop_now: settle activities as cancelled, mark the attempt cancelled, commit nothing. Traces are preserved (nodes were written per activity). */
  cancelAttempt(ctx: AttemptContext): void {
    const row = this.store.db.prepare('SELECT status FROM step_attempts WHERE id=?').get(ctx.attemptId) as { status: string } | undefined;
    if (!row || row.status !== 'running') return;
    const now = new Date().toISOString();
    this.store.db.prepare("UPDATE step_attempts SET status='cancelled',finished_at=? WHERE id=?").run(now, ctx.attemptId);
    this.spine.emit({
      runId: ctx.runId,
      eventType: 'step_attempt.cancelled',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      stepAttemptId: ctx.attemptId,
      status: 'cancelled',
      summary: `Step attempt ${ctx.intendedStepSeq} cancelled by stop_now.`,
      payload: { attemptId: ctx.attemptId, intendedStepSeq: ctx.intendedStepSeq, phaseBefore: ctx.phaseBefore, resolutionType: ctx.resolutionType, workerEpoch: ctx.workerEpoch },
    });
    const open = this.store.db.prepare("SELECT id,activity_type,actor_id,trigger_type FROM activities WHERE step_attempt_id=? AND status IN ('scheduled','running')").all(ctx.attemptId) as Array<{ id: string; activity_type: string; actor_id: string | null; trigger_type: string }>;
    for (const activity of open) {
      this.store.db.prepare("UPDATE activities SET status='cancelled',completed_at=? WHERE id=?").run(now, activity.id);
      this.spine.emit({
        runId: ctx.runId,
        eventType: 'activity.cancelled',
        authority: 'observational',
        visibility: 'omniscient',
        channel: 'ambient',
        stepAttemptId: ctx.attemptId,
        activityId: activity.id,
        ...(activity.actor_id ? { actorId: activity.actor_id } : {}),
        status: 'cancelled',
        summary: `${activity.activity_type} cancelled by stop_now.`,
        payload: { activityId: activity.id, activityType: activity.activity_type, actorId: activity.actor_id, triggerType: activity.trigger_type },
      });
    }
    this.store.db.prepare('UPDATE run_control SET active_attempt_id=NULL WHERE run_id=? AND active_attempt_id=?').run(ctx.runId, ctx.attemptId);
  }

  /** §12.6: attempt failed; every open activity failed. Records stay linked for recovery. */
  failAttempt(ctx: AttemptContext, error: Error): void {
    const failed = this.spine.emit({
      runId: ctx.runId,
      eventType: 'step_attempt.failed',
      authority: 'observational',
      visibility: 'system',
      channel: 'technical',
      stepAttemptId: ctx.attemptId,
      status: 'failed',
      summary: error.message,
      payload: { attemptId: ctx.attemptId, intendedStepSeq: ctx.intendedStepSeq, phaseBefore: ctx.phaseBefore, resolutionType: ctx.resolutionType, workerEpoch: ctx.workerEpoch, error: { message: error.message } },
    });
    this.store.db.prepare('UPDATE step_attempts SET status=?,finished_at=?,failure_json=? WHERE id=?').run('failed', failed.occurredAt, JSON.stringify({ message: error.message }), ctx.attemptId);
    const open = this.store.db.prepare("SELECT id,activity_type,actor_id,trigger_type FROM activities WHERE step_attempt_id=? AND status IN ('scheduled','running','waiting') ORDER BY started_stream_seq").all(ctx.attemptId) as Array<{ id: string; activity_type: string; actor_id: string | null; trigger_type: string }>;
    for (const row of open) {
      this.store.db.prepare("UPDATE activities SET status='failed',completed_at=?,outcome_type='failure',summary=? WHERE id=?").run(failed.occurredAt, error.message, row.id);
      this.spine.emit({
        runId: ctx.runId,
        eventType: 'activity.failed',
        authority: 'observational',
        visibility: 'omniscient',
        channel: 'ambient',
        stepAttemptId: ctx.attemptId,
        activityId: row.id,
        ...(row.actor_id ? { actorId: row.actor_id } : {}),
        status: 'failed',
        summary: error.message,
        payload: { activityId: row.id, activityType: row.activity_type, actorId: row.actor_id, triggerType: row.trigger_type, error: { message: error.message } },
      });
    }
  }

  /** System activities that were planned but never started (pure transitions). */
  completeSystemActivities(ctx: AttemptContext, plan: ResolutionPlan): void {
    for (const activity of plan.activities) {
      if (activity.triggerType !== 'system' && activity.triggerType !== 'context_compaction') continue;
      const row = this.store.db.prepare('SELECT status FROM activities WHERE id=?').get(activity.id) as { status: string } | undefined;
      if (row?.status !== 'scheduled') continue;
      this.startActivity(ctx, activity);
      this.completeActivity(ctx, activity, { type: 'observation', summary: `${activity.activityType} completed.` });
    }
  }

  private guard(ctx: AttemptContext): void {
    const status = this.activities.attemptState(ctx.attemptId);
    if (status !== 'running') throw new Error(`Attempt ${ctx.attemptId} is ${status ?? 'unknown'}; no further activity writes are allowed.`);
  }

  private rootNodeId(activityId: string): string | null {
    const row = this.store.db.prepare('SELECT id FROM activity_trace_nodes WHERE activity_id=? AND parent_node_id IS NULL LIMIT 1').get(activityId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  private takeOrdinal(ctx: AttemptContext, activityId: string, _parentNodeId: string | null): number {
    // Ordinals are unique per ACTIVITY, not per parent: trace node ids are
    // `trn_<activityId>_<ordinal>` and would collide across parents (the
    // trigger under the root and the first tool under an invocation both
    // take ordinal 1), silently dropping child nodes via INSERT OR IGNORE.
    const key = activityId;
    const next = this.nextOrdinal.get(key) ?? 1;
    this.nextOrdinal.set(key, next + 1);
    return next;
  }

  private node(ctx: AttemptContext, activityId: string, parentNodeId: string | null, ordinal: number, nodeType: TraceNodeType, status: TraceNodeStatus, label: string, metadata: Record<string, unknown>): string {
    const nodeId = this.ids.traceNodeId(activityId, ordinal);
    const added = this.spine.emit({
      runId: ctx.runId,
      eventType: 'trace.node_added',
      authority: 'observational',
      visibility: 'omniscient',
      channel: 'trace',
      stepAttemptId: ctx.attemptId,
      activityId,
      traceNodeId: nodeId,
      status,
      summary: label,
      payload: { activityId, nodeId, parentNodeId, nodeType, revision: 1, status, label },
    });
    this.store.db.prepare('INSERT OR IGNORE INTO activity_trace_nodes(id,run_id,activity_id,parent_node_id,ordinal,revision,node_type,status,label,summary,input_ref_json,output_ref_json,metadata_json,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(nodeId, ctx.runId, activityId, parentNodeId, ordinal, 1, nodeType, status, label, label, null, null, JSON.stringify(metadata), added.occurredAt, null);
    return nodeId;
  }
}
