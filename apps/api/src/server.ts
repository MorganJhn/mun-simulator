import { createHash, createHmac } from 'node:crypto';
import { sha256Canonical } from '../../../packages/domain/src/canonical-json.js';
import Fastify from 'fastify';
import type { FastifyReply } from 'fastify';
import type { HarnessApplication } from '../../../packages/application/src/index.js';
import { SqliteWorkerLeaseRepository } from '../../../packages/persistence/src/index.js';
import { executeFencedSystemCommit } from '../../../packages/application/src/fenced-commit.js';
import type { ProposedDocumentCommit } from '../../../packages/application/src/document-service.js';
import type { CommitEffects } from '../../../packages/persistence/src/index.js';
import { ChairCommandRequestSchema, CommandSchema, CreateRunSchema, DelegateParamsSchema, DocumentIdParamsSchema, DocumentRevisionParamsSchema, ErrorResponseSchema, ExportParamsSchema, MotionIdParamsSchema, ProviderParamsSchema, ProviderProbeSchema, RunIdParamsSchema, RunViewSchema, RuntimeSettingsSchema, SessionIdParamsSchema, StateQuerySchema, SubstreamActionBodySchema, SubstreamMessagesQuerySchema, SubstreamRoomParamsSchema, SubstreamSubmissionBodySchema, ToolCallViewSchema, type ChairCommandRequest, type RoomTurnSubmissionToolArgs, type RunConfig } from '../../../packages/contracts/src/index.js';
import type { ControlAction } from '../../../packages/domain/src/run-control.js';
import { requireDelegateGrant, requireOperator, requireOperatorGlobal, resolvePrincipal, resolveRepresentedDelegate, resolveView, type MUNView, type RequestPrincipal } from '../../../packages/application/src/visibility.js';
import { ConflictError, ForbiddenError, InternalInvariantError, NotFoundError, ProviderError, StaleExpectationError, ValidationError } from '../../../packages/application/src/errors.js';
import { SubstreamService, type SubstreamAction } from '../../../packages/application/src/substream-service.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerRunsRoutes } from './routes/runs.js';
import { registerV2Routes } from './routes/v2.js';
import { registerE2eRoutes } from './routes/e2e.js';
import type { RouteContext } from './routes/context.js';
export function buildServer(app: HarnessApplication) {
  const requestedLogLevel=process.env.MUN_LOG_LEVEL??'info';const logLevel=['fatal','error','warn','info','debug','trace','silent'].includes(requestedLogLevel)?requestedLogLevel:'info';
  const server=Fastify({logger:{level:logLevel},ajv:{customOptions:{removeAdditional:false}}});
  server.setErrorHandler((error,request,reply)=>{if(process.env.MUN_LOG_LEVEL==='debug')console.error('[api error]',(error as Error).stack??(error as Error).message);const known=error as Error&{code?:string;validation?:unknown};const validation=known.validation!==undefined;const missing=/not found/i.test(known.message);const auth=known.code==='visibility_forbidden'||known.code==='delegate_control_forbidden'||known.code==='principal_required'||known.code==='run_access_forbidden';const status=validation?400:missing?404:auth?403:known.code==='run_busy'||known.code==='room_state_conflict'||known.code==='opportunity_conflict'?409:known.code==='invalid_request'||known.code==='invalid_submission'?400:500;return reply.code(status).send({error:{code:validation?'invalid_request':known.code??(missing?'not_found':'internal_error'),message:validation?'The request does not match the API contract.':status===500?'The server could not complete the request.':known.message,request_id:request.id,details:{}}});});
  const idempotencyKey=(request:{id:string;headers:Record<string,unknown>},reply:FastifyReply):string|undefined=>{const value=request.headers['idempotency-key'];if(typeof value==='string'&&value.trim())return value;reply.code(400).send({error:{code:'idempotency_required',message:'Provide an Idempotency-Key header for this request.',request_id:request.id,details:{}}});return undefined;};
  // §12.3/§F1: X-MUN-View / ?view are display preferences, never
  // authorization. An omniscient request resolves to public unless the
  // request carries a trusted operator principal; private endpoints then
  // reject with 403 before touching the store.
  const viewOf=(request:{headers:Record<string,unknown>;query?:unknown}):MUNView=>{const requested=(request.headers['x-mun-view']==='omniscient'||(typeof request.query==='object'&&request.query!==null&&'view' in request.query&&(request.query as {view?:unknown}).view==='omniscient'))?'omniscient':'public';try{return resolveView(resolvePrincipal(request.headers),requested);}catch{return 'public';}};
  const reply403=(request:{id:string},reply:import('fastify').FastifyReply)=>reply.code(403).send({error:{code:'visibility_forbidden',message:'Operator authentication is required for private diagnostics.',request_id:request.id,details:{}}});
  // §remediation 5.3: ONE principal resolution for every request — grants
  // come from the authoritative assignment store, never from headers.
  const principalFrom=(request:{headers:Record<string,unknown>}):RequestPrincipal=>resolvePrincipal(request.headers,(principalId)=>app.delegateGrantsFor(principalId));
  /** Centralized operator gate for Chair/administrative endpoints. The check
   * runs BEFORE idempotency reservation, validation, or any store write. */
  const guardOperator=(request:{id:string;headers:Record<string,unknown>},reply:import('fastify').FastifyReply,runId:string):boolean=>{
    try{requireOperator(principalFrom(request),runId);return true;}catch{reply403(request,reply);return false;}
  };
  /** Server-level operator gate (no run scope): provider probes, settings. */
  const guardOperatorGlobal=(request:{id:string;headers:Record<string,unknown>},reply:import('fastify').FastifyReply):boolean=>{
    try{requireOperatorGlobal(principalFrom(request));return true;}catch{reply403(request,reply);return false;}
  };
  // §audit SEC-01/§55: the ticket secret NEVER falls back to a hard-coded
  // value — a known default would let anyone forge an omniscient ticket for
  // the live stream. With no configured secret, omniscient tickets cannot be
  // minted and no ticket verifies (public EventSource works ticket-free).
  const ticketSecret=process.env.MUN_STREAM_TICKET_SECRET??process.env.MUN_OPERATOR_TOKEN??null;
  const streamTicketTtlMs=Number(process.env.MUN_STREAM_TICKET_TTL_MS??120_000);
  const mintTicket=(runId:string,view:MUNView,now=Date.now()):{ticket:string;expiresAt:string;view:MUNView}|null=>{if(ticketSecret===null)return null;const exp=now+streamTicketTtlMs;const body=Buffer.from(`${runId}.${view}.${exp}`,'utf8').toString('base64url');const signature=createHmac('sha256',ticketSecret).update(body).digest('base64url');return{ticket:`${body}.${signature}`,expiresAt:new Date(exp).toISOString(),view};};
  const verifyTicket=(ticket:string,runId:string,now=Date.now()):MUNView|null=>{if(ticketSecret===null)return null;const dot=ticket.lastIndexOf('.');if(dot<=0)return null;const body=ticket.slice(0,dot);const signature=ticket.slice(dot+1);const expected=createHmac('sha256',ticketSecret).update(body).digest('base64url');if(signature!==expected)return null;const decoded=Buffer.from(body,'base64url').toString('utf8');const parts=decoded.split('.');if(parts.length!==3)return null;const[ticketRun,ticketView,expText]=parts as [string,string,string];if(ticketRun!==runId||(ticketView!=='omniscient'&&ticketView!=='public'))return null;if(Number(expText)<=now)return null;return ticketView;};
  server.addHook('onSend',async(_request,reply,payload)=>{reply.header('Content-Security-Policy',"default-src 'self'; connect-src 'self'; img-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'");return payload;});
  const stream=(request:{params:unknown;headers:Record<string,unknown>;query?:unknown;raw:{on:(event:string,listener:()=>void)=>void}},reply:{hijack:()=>void;raw:{writeHead:(status:number,headers:Record<string,string>)=>void;write:(chunk:string)=>void}})=>{const runId=(request.params as {runId:string}).runId;const lastHeader=request.headers['last-event-id'];const lastEventId=typeof lastHeader==='string'&&Number.isFinite(Number(lastHeader))?Number(lastHeader):0;const view=viewOf(request);reply.hijack();reply.raw.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});const send=(payload:{runId:string;requestId?:string;eventType:string;stepSeq:number;streamSeq:number;visibility?:string})=>{if(payload.runId!==runId||payload.streamSeq<=lastEventId)return;if(view==='public'&&payload.visibility!==undefined&&payload.visibility!=='public'&&payload.visibility!=='system')return;reply.raw.write(`id: ${payload.streamSeq}\nevent: ${payload.eventType}\ndata: ${JSON.stringify(payload)}\n\n`);};// §E3: gap-free replay — page the whole backlog, never a fixed 2000 cap;
// the listener is attached first and appends are buffered, then flushed after
// the replay (send() deduplicates by streamSeq).
const buffered:unknown[]=[];const replayTail=app.spine.latestSeq(runId);const listener=(payload:unknown)=>{if(typeof payload==='object'&&payload!==null&&'runId' in payload&&'eventType' in payload&&'stepSeq' in payload&&'streamSeq' in payload){const event=payload as {runId:string;requestId?:string;eventType:string;stepSeq:number;streamSeq:number;visibility?:string};if(event.runId===runId&&event.streamSeq>replayTail)buffered.push(event);}};app.events.on('run_progress',listener);
    // §audit PERF-05: an open SSE client keeps its run in the poll population.
    app.subscribeLive(runId);
    request.raw.on('close',()=>{app.events.off('run_progress',listener);app.unsubscribeLive(runId);});
    let cursor=lastEventId;while(cursor<replayTail){const page=app.spine.store.list(runId,cursor,500);if(!page.length)break;for(const event of page){if(view!=='public'||event.visibility==='public'||event.visibility==='system')reply.raw.write(`id: ${event.streamSeq}\nevent: ${event.eventType}\ndata: ${JSON.stringify(event)}\n\n`);cursor=event.streamSeq;}}for(const bufferedEvent of buffered.sort((a,b)=>(a as {streamSeq:number}).streamSeq-(b as {streamSeq:number}).streamSeq)){if(typeof bufferedEvent==='object'&&bufferedEvent!==null&&'runId' in bufferedEvent&&'eventType' in bufferedEvent&&'stepSeq' in bufferedEvent&&'streamSeq' in bufferedEvent)send(bufferedEvent as {runId:string;requestId?:string;eventType:string;stepSeq:number;streamSeq:number;visibility?:string});}const current=app.getRun(runId);if(app.spine.latestSeq(runId)<=lastEventId)send({runId,eventType:'run.status_changed',stepSeq:current.stepSeq,streamSeq:app.spine.latestSeq(runId)});request.raw.on('close',()=>app.events.off('run_progress',listener));};
  
  const live=(request:{params:unknown;headers:Record<string,unknown>;query?:unknown;raw:{on:(event:string,listener:()=>void)=>void}},reply:{hijack:()=>void;raw:{writeHead:(status:number,headers:Record<string,string>)=>void;write:(chunk:string)=>void}})=>{const runId=(request.params as {runId:string}).runId;const lastHeader=request.headers['last-event-id'];const lastEventId=typeof lastHeader==='string'&&Number.isFinite(Number(lastHeader))?Number(lastHeader):0;let view=viewOf(request);const ticketParam=typeof request.query==='object'&&request.query!==null?(request.query as {ticket?:unknown}).ticket:undefined;if(typeof ticketParam==='string'){const ticketView=verifyTicket(ticketParam,runId);if(ticketView)view=ticketView;}let lastSent=lastEventId;reply.hijack();reply.raw.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});const write=(id:number,event:string,data:unknown)=>reply.raw.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);const emit=(event:unknown,delta?:{created?:string;updated?:string})=>{const runtime=event as {runId:string;streamSeq:number;eventType:string;occurredAt:string;summary?:string;status?:string;activityId?:string;traceNodeId?:string;payload:Record<string,unknown>;authority:string;visibility:string;channel:string};// §12.2/§22.15: a public subscriber receives no delegate-private or
// omniscient event (and therefore no private moment payload) — the stream
// itself carries only public/system content for public viewers.
if(view==='public'&&runtime.visibility!=='public'&&runtime.visibility!=='system')return;
// §11.4: server publication deduplicates by streamSeq — a restarted poller
// or an overlapping replay must never deliver an event twice.
if(runtime.streamSeq<=lastSent)return;lastSent=runtime.streamSeq;const base={runId:runtime.runId,streamSeq:runtime.streamSeq,occurredAt:runtime.occurredAt,authority:runtime.authority,visibility:runtime.visibility,channel:runtime.channel,payload:runtime.payload,summary:runtime.summary??null};const momentFor=(id:string)=>{const moment=app.projector.moment(id);return moment??{kind:'proceeding',metadata:{}} as {kind:string;metadata:{activityType?:string}};};const createdMoment=delta?.created?momentFor(delta.created):null;const updatedMoment=delta?.updated?momentFor(delta.updated):null;const isRoomTurn=(moment:{kind:string;metadata:{activityType?:string}}|null)=>moment!==null&&moment.kind==='activity'&&(moment.metadata.activityType==='deliberation_room_turn'||moment.metadata.activityType==='administer_deliberation_room');if(delta?.created)write(runtime.streamSeq,'stream.moment_added',{...base,momentId:delta.created,moment:app.projector.moment(delta.created)});if(delta?.updated)write(runtime.streamSeq,'stream.moment_updated',{...base,momentId:delta.updated,moment:app.projector.moment(delta.updated)});if(createdMoment&&isRoomTurn(createdMoment))write(runtime.streamSeq,'substream.moment_added',{...base,momentId:delta!.created,moment:app.projector.moment(delta!.created!)});if(updatedMoment&&isRoomTurn(updatedMoment))write(runtime.streamSeq,'substream.moment_updated',{...base,momentId:delta!.updated,moment:app.projector.moment(delta!.updated!)});const name=sseName(runtime.eventType,runtime.payload);if(name)write(runtime.streamSeq,name,{...base,...(runtime.activityId?{activityId:runtime.activityId}:{}),...(runtime.traceNodeId?{traceNodeId:runtime.traceNodeId}:{}),...(runtime.status?{status:runtime.status}:{})});};// §E3: gap-free handoff — subscribe first, replay the full backlog
// in pages (never a fixed 2000 cap), then flush buffered appends. The replay
// and flush run synchronously in one tick, so any event arriving after the
// flush is delivered directly by the subscription; emit() deduplicates by
// streamSeq so nothing is delivered twice.
app.projector.syncTo(runId,lastEventId);const buffered:unknown[]=[];const replayTail=app.spine.latestSeq(runId);let replayFinished=false;const off=app.spine.subscribe((event)=>{if(event.runId!==runId)return;if(!replayFinished){if(event.streamSeq>replayTail)buffered.push(event);return;}const runtimeEvent=event as import('../../../packages/domain/src/runtime-event.js').RuntimeEvent;if(runtimeEvent.eventType==='proceeding.step_committed')console.error('LIVE_SEEN',runtimeEvent.streamSeq);emit(runtimeEvent,app.projector.applyForSse(runtimeEvent));});app.subscribeLive(runId);
    request.raw.on('close',()=>{off();app.unsubscribeLive(runId);});
    let cursor=lastEventId;while(cursor<replayTail){const page=app.spine.store.list(runId,cursor,500);if(!page.length)break;for(const event of page){emit(event,app.projector.applyForSse(event));cursor=event.streamSeq;}}replayFinished=true;for(const bufferedEvent of buffered.sort((a,b)=>(a as {streamSeq:number}).streamSeq-(b as {streamSeq:number}).streamSeq)){const runtimeEvent=bufferedEvent as import('../../../packages/domain/src/runtime-event.js').RuntimeEvent;emit(runtimeEvent,app.projector.applyForSse(runtimeEvent));}if(app.spine.latestSeq(runId)<=lastSent)write(app.spine.latestSeq(runId),'run.status_changed',{runId,from:null,to:app.getRun(runId).status,streamSeq:app.spine.latestSeq(runId)});};
  const IdParamsSchema={type:'object',properties:{runId:{type:'string'}},required:['runId'],additionalProperties:false};
  const ControlActionSchema={type:'object',properties:{action:{type:'string',enum:['play_next','start_auto','pause_after_step','stop_now','resume']},executionMode:{type:'string',enum:['continuous','boundary']}},required:['action'],additionalProperties:false};
  const ActivityParamsSchema={type:'object',properties:{runId:{type:'string'},activityId:{type:'string'}},required:['runId','activityId'],additionalProperties:false};
  const StepParamsSchema={type:'object',properties:{runId:{type:'string'},stepId:{type:'string'}},required:['runId','stepId'],additionalProperties:false};
  // §Phase-4/§C: v2 substream API — authorization-aware room reads plus the
  // human action/submission path. §remediation 5: X-MUN-Delegate is a
  // SELECTION among the caller's delegate grants, never authority. Read
  // authorization resolves the represented delegate through the principal's
  // grants BEFORE the service loads any private row; writes additionally
  // require a submit_action grant and stay idempotent under the
  // application_commands protocol.
  const substreams = new SubstreamService(app.store);
  // X-MUN-Delegate: the represented delegate for reads (optional) and the
  // acting delegate for writes (required). An unknown delegate is a 400; a
  // delegate the principal has no grant for is a 403 — never a silent
  // spectator. An operator may represent any roster delegate (explicit
  // impersonation: the operator is the authorizing principal).
  const representedDelegate=(request:{id:string;headers:Record<string,unknown>},runId:string):string|undefined=>{
    const header=request.headers['x-mun-delegate'];
    if(header===undefined)return undefined;
    if(typeof header!=='string'||!header.trim())throw Object.assign(new Error('The X-MUN-Delegate header must name a delegate.'),{code:'invalid_request'});
    if(!app.store.getRun(runId))throw new Error('Substream run not found');
    const principal=principalFrom(request);
    const resolved=resolveRepresentedDelegate(principal,runId,header);
    if(resolved===undefined)throw Object.assign(new Error('The principal has no delegate-control grant for the represented delegate.'),{code:'delegate_control_forbidden'});
    if(!app.store.delegates(runId).some((delegate)=>delegate.id===resolved))throw Object.assign(new Error('The X-MUN-Delegate header does not name a delegate of this run.'),{code:'invalid_request'});
    return resolved;
  };
  // §17: canonical request hash; a repeat replays the first result only when
  // run, room, delegate, endpoint kind, AND body all match.
  const substreamCommand=async(request:{id:string;headers:Record<string,unknown>},reply:FastifyReply,runId:string,roomId:string,delegateId:string,type:'substream_action'|'substream_submission',requestBody:unknown,apply:()=>unknown)=>{
    const key=idempotencyKey(request,reply);if(!key)return;
    const commandRequest={runId,roomId,delegateId,type,body:requestBody};
    const requestHash=sha256Canonical(commandRequest);
    try {
      const record=app.store.getCommandRecord(key);
      if(record&&(record.runId!==runId||record.type!==type||record.requestHash!==requestHash))return reply.code(409).send({error:{code:'idempotency_conflict',message:'The Idempotency-Key belongs to a different request.',request_id:request.id,details:{}}});
      if(record&&record.status==='completed')return reply.code(200).send(JSON.parse(record.resultJson??'null'));
      if(record&&record.status==='failed'){const failure=JSON.parse(record.failureJson??'{}') as {message?:string;code?:string};throw Object.assign(new Error(failure.message??'The substream request failed.'),failure.code?{code:failure.code}:{});}
      if(record)return reply.code(202).send({status:record.status});
      app.store.startCommand(key,runId,type,commandRequest);
      const result=apply();
      app.store.completeCommand(key,result);
      return reply.code(200).send(result);
    } catch(error){const known=error as Error&{code?:string};const conflict=known.code==='room_state_conflict'||known.code==='opportunity_conflict'||known.code==='idempotency_conflict';const auth=known.code==='visibility_forbidden'||known.code==='delegate_control_forbidden'||known.code==='principal_required'||known.code==='run_access_forbidden';return reply.code(known.code==='invalid_submission'?400:conflict?409:auth?403:400).send({error:{code:known.code??'invalid_request',message:known.message,request_id:request.id,details:{}}});}
  };
  const ctx: RouteContext = { idempotencyKey, viewOf, reply403, guardOperator, guardOperatorGlobal, principalFrom, mintTicket, stream, live, substreams, representedDelegate, substreamCommand, IdParamsSchema, ControlActionSchema, ActivityParamsSchema, StepParamsSchema };
  registerAdminRoutes(server, app, ctx);
  registerRunsRoutes(server, app, ctx);
  registerV2Routes(server, app, ctx);
  registerE2eRoutes(server, app, ctx);
  return server;
}

export const sseName=(eventType:string,payload:Record<string,unknown>):string|null=>{
  // §Phase-7: committed domain events ride inside the runtime envelope —
  // dispatch on the domain type for document/chair/session names.
  if(eventType==='proceeding.public_event_committed'){
    const type=String(payload.type??'');
    if(type.startsWith('document.'))return 'document.updated';
    if(type.startsWith('chair.')||type==='session.opened'||type==='session.closed'||type.startsWith('session.')&&(type.includes('opened')||type.includes('closed')))return 'chair.capabilities_changed';
    if(type.startsWith('cotw.'))return 'chair.capabilities_changed';
    if(type.startsWith('motion.'))return 'motion.updated';
    return null;
  }
  switch(eventType){case 'activity.scheduled':case 'activity.started':case 'activity.waiting':case 'activity.completed':case 'activity.failed':case 'activity.cancelled':case 'activity.abandoned':return 'activity.updated';case 'trace.node_added':return 'trace.node_added';case 'trace.node_updated':return 'trace.node_updated';case 'trace.node_completed':return 'trace.node_completed';case 'proceeding.step_committed':return 'step.committed';case 'run.status_changed':return 'run.status_changed';case 'control.play_next_requested':case 'control.auto_start_requested':case 'control.pause_after_step_requested':case 'control.stop_now_requested':case 'control.resume_requested':return 'run.control_updated';case 'session.draft_resolution_presentation_opened':case 'session.draft_resolution_presentation_closed':return 'session.updated';case 'document.presentation_committed':case 'document.presentation_absent':return 'document.presentation_updated';case 'document.question_selected':case 'document.question_answered':case 'document.question_unanswered':case 'document.no_questions':return 'document.question_updated';case 'delegate.opportunity_opened':case 'delegate.window_closed':case 'delegate.submission_updated':return 'participation.updated';default:return null;}};
