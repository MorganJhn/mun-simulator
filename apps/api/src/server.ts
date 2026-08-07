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
  server.get('/health',{schema:{response:{200:{type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false}}}},async()=>({ok:true}));
  server.get('/api/v1/settings',{schema:{response:{200:RuntimeSettingsSchema}}},async()=>app.runtimeSettings());
  server.get('/api/v1/scenarios',async()=>app.listScenarios());
  // §14.4: probes do not require an Idempotency-Key — repeated probes with
  // the same configuration are inherently idempotent via the config-hash
  // capability cache (provider_capability_probes).
  server.post('/api/v1/provider-probe',{schema:{body:ProviderProbeSchema,response:{200:{type:'object',additionalProperties:true},400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return app.probeProvider(request.body as {mode?:'mock'|'provider';mockProfile?:'happy_path'|'no_action'|'fault_injection';endpoint?:string;credentialSource?:'opencode_go'|'none'|'explicit_dev';apiKey?:string;model?:string;reasoningEffort?:string});});
  server.post('/api/v1/providers/:providerId/probes',{schema:{params:ProviderParamsSchema,body:ProviderProbeSchema,response:{200:{type:'object',additionalProperties:true},403:ErrorResponseSchema}}},async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return app.probeProvider(request.body as {mode?:'mock'|'provider';mockProfile?:'happy_path'|'no_action'|'fault_injection';endpoint?:string;credentialSource?:'opencode_go'|'none'|'explicit_dev';apiKey?:string;model?:string;reasoningEffort?:string});});
  server.get('/api/v1/providers/probes',{schema:{response:{200:{type:'array'},403:ErrorResponseSchema}}},async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return app.listProviderProbes();});
  server.post('/api/v1/runs',{schema:{body:CreateRunSchema,response:{201:RunViewSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,422:ErrorResponseSchema}}},async(request,reply)=>{const key=idempotencyKey(request,reply);if(!key)return;const body=request.body as {scenarioId?:string;seed?:string;mode?:'mock'|'provider';mockProfile?:'happy_path'|'no_action'|'fault_injection';model?:string;reasoningEffort?:string;provider?:Partial<RunConfig['provider']>;limits?:Partial<RunConfig['limits']>;mockScripting?:RunConfig['mockScripting']};if(body.mode==='provider'&&!guardOperatorGlobal(request,reply))return;try{return reply.code(201).send(await app.createRunIdempotent(key,body));}catch(error){const known=error as Error & {code?:string};return reply.code(known.code==='provider_capability_error'?422:400).send({error:{code:known.code??'invalid_request',message:known.message,request_id:request.id,details:{}}});}});
  server.get('/api/v1/runs',{schema:{response:{200:{type:'array',items:RunViewSchema}}}},async()=>app.store.listRuns());
  server.get('/api/v1/runs/:runId',{schema:{params:RunIdParamsSchema,response:{200:RunViewSchema,404:ErrorResponseSchema}}},async(request)=>app.getRun((request.params as {runId:string}).runId));
  server.post('/api/v1/runs/:runId/commands',{schema:{params:RunIdParamsSchema,body:CommandSchema,response:{200:{type:'object',additionalProperties:true},400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>{const key=idempotencyKey(request,reply);if(!key)return;const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;const command=request.body as {commandId:string;type:'advance_one_step'|'run_to_pause'|'pause'|'resume'|'export'};if(command.commandId!==key)return reply.code(400).send({error:{code:'idempotency_conflict',message:'The body command ID must match the Idempotency-Key header.',request_id:request.id,details:{}}});try{return await app.executeCommand(runId,key,command.type);}catch(error){const known=error as Error & {code?:string};const conflict=known.code==='run_busy'||known.code==='run_worker_alive'||known.code==='run_completed'||known.code==='recovery_conflict';return reply.code(conflict?409:400).send({error:{code:known.code??'invalid_request',message:known.message,request_id:request.id,details:{}}});}});
  server.get('/api/v1/runs/:runId/state',{schema:{params:RunIdParamsSchema,querystring:StateQuerySchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;const query=request.query as {stepSeq?:string};return app.getState(runId,query.stepSeq?Number(query.stepSeq):undefined);});
  server.get('/api/v1/runs/:runId/steps',{schema:{params:RunIdParamsSchema}},async(request)=>app.listSteps((request.params as {runId:string}).runId));
  server.get('/api/v1/runs/:runId/events',{schema:{params:RunIdParamsSchema}},async(request)=>{const runId=(request.params as {runId:string}).runId;const view=viewOf(request);return app.store.events(runId,view==='public'?'public':undefined);});
  server.get('/api/v1/runs/:runId/transcript',{schema:{params:RunIdParamsSchema}},async(request)=>app.store.events((request.params as {runId:string}).runId,'public'));
  server.get('/api/v1/runs/:runId/delegates',{schema:{params:RunIdParamsSchema}},async(request)=>app.store.delegates((request.params as {runId:string}).runId));
  // §19.5: `stepSeq` bounds the delegate memory to revisions committed at or
  // before that step — historical inspection never shows future memory.
  server.get('/api/v1/runs/:runId/delegates/:delegateId/debug',{schema:{params:DelegateParamsSchema,querystring:StateQuerySchema}},async(request, reply)=>{const params=request.params as {runId:string;delegateId:string};const stepSeq=(request.query as {stepSeq?:string}).stepSeq?Number((request.query as {stepSeq:string}).stepSeq):undefined;if(viewOf(request)==='public')return reply403(request, reply);return { delegate:app.store.delegates(params.runId).find((item)=>item.id===params.delegateId),research:stepSeq===undefined?app.store.readMemory('research',params.runId,params.delegateId):app.store.readMemoryAtStep('research',params.runId,params.delegateId,stepSeq),notebook:stepSeq===undefined?app.store.readMemory('notebook',params.runId,params.delegateId):app.store.readMemoryAtStep('notebook',params.runId,params.delegateId,stepSeq) };});
  server.get('/api/v1/runs/:runId/invocations',{schema:{params:RunIdParamsSchema}},async(request, reply)=>{if(viewOf(request)==='public')return reply403(request, reply);return app.listInvocations((request.params as {runId:string}).runId);});
  server.get('/api/v1/runs/:runId/provider-calls',{schema:{params:RunIdParamsSchema}},async(request, reply)=>{if(viewOf(request)==='public')return reply403(request, reply);return app.listProviderCalls((request.params as {runId:string}).runId);});
  server.get('/api/v1/runs/:runId/tool-calls',{schema:{params:RunIdParamsSchema,response:{200:{type:'array',items:ToolCallViewSchema}}}},async(request, reply)=>{if(viewOf(request)==='public')return reply403(request, reply);return app.listToolCalls((request.params as {runId:string}).runId);});
  server.get('/api/v1/runs/:runId/traces',{schema:{params:RunIdParamsSchema}},async(request, reply)=>{if(viewOf(request)==='public')return reply403(request, reply);return app.traces((request.params as {runId:string}).runId);});
  server.get('/api/v1/runs/:runId/context',{schema:{params:RunIdParamsSchema}},async(request, reply)=>{if(viewOf(request)==='public')return reply403(request, reply);return app.listContext((request.params as {runId:string}).runId);});
  server.get('/api/v1/runs/:runId/integrity',{schema:{params:RunIdParamsSchema}},async(request,reply)=>{if(viewOf(request)==='public')return reply403(request,reply);return app.integrity((request.params as {runId:string}).runId);});
  // §audit PERF-09: fast per-run health for interactive surfaces — cheap
  // counts/invariants only; deep integrity stays an explicit verifier.
  server.get('/api/v2/runs/:runId/health',{schema:{params:RunIdParamsSchema}},async(request,reply)=>{if(viewOf(request)==='public')return reply403(request,reply);return app.fastHealth((request.params as {runId:string}).runId);});
  server.post('/api/v1/runs/:runId/exports',{schema:{params:RunIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const key=idempotencyKey(request,reply);if(!key)return;const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.executeCommand(runId,key,'export');});
  server.get('/api/v1/runs/:runId/exports',{schema:{params:RunIdParamsSchema}},async(request)=>{const runId=(request.params as {runId:string}).runId;const view=viewOf(request);return app.listExports(runId,view==='public'?'public':undefined);});
  const stream=(request:{params:unknown;headers:Record<string,unknown>;query?:unknown;raw:{on:(event:string,listener:()=>void)=>void}},reply:{hijack:()=>void;raw:{writeHead:(status:number,headers:Record<string,string>)=>void;write:(chunk:string)=>void}})=>{const runId=(request.params as {runId:string}).runId;const lastHeader=request.headers['last-event-id'];const lastEventId=typeof lastHeader==='string'&&Number.isFinite(Number(lastHeader))?Number(lastHeader):0;const view=viewOf(request);reply.hijack();reply.raw.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});const send=(payload:{runId:string;requestId?:string;eventType:string;stepSeq:number;streamSeq:number;visibility?:string})=>{if(payload.runId!==runId||payload.streamSeq<=lastEventId)return;if(view==='public'&&payload.visibility!==undefined&&payload.visibility!=='public'&&payload.visibility!=='system')return;reply.raw.write(`id: ${payload.streamSeq}\nevent: ${payload.eventType}\ndata: ${JSON.stringify(payload)}\n\n`);};// §E3: gap-free replay — page the whole backlog, never a fixed 2000 cap;
// the listener is attached first and appends are buffered, then flushed after
// the replay (send() deduplicates by streamSeq).
const buffered:unknown[]=[];const replayTail=app.spine.latestSeq(runId);const listener=(payload:unknown)=>{if(typeof payload==='object'&&payload!==null&&'runId' in payload&&'eventType' in payload&&'stepSeq' in payload&&'streamSeq' in payload){const event=payload as {runId:string;requestId?:string;eventType:string;stepSeq:number;streamSeq:number;visibility?:string};if(event.runId===runId&&event.streamSeq>replayTail)buffered.push(event);}};app.events.on('run_progress',listener);
    // §audit PERF-05: an open SSE client keeps its run in the poll population.
    app.subscribeLive(runId);
    request.raw.on('close',()=>{app.events.off('run_progress',listener);app.unsubscribeLive(runId);});
    let cursor=lastEventId;while(cursor<replayTail){const page=app.spine.store.list(runId,cursor,500);if(!page.length)break;for(const event of page){if(view!=='public'||event.visibility==='public'||event.visibility==='system')reply.raw.write(`id: ${event.streamSeq}\nevent: ${event.eventType}\ndata: ${JSON.stringify(event)}\n\n`);cursor=event.streamSeq;}}for(const bufferedEvent of buffered.sort((a,b)=>(a as {streamSeq:number}).streamSeq-(b as {streamSeq:number}).streamSeq)){if(typeof bufferedEvent==='object'&&bufferedEvent!==null&&'runId' in bufferedEvent&&'eventType' in bufferedEvent&&'stepSeq' in bufferedEvent&&'streamSeq' in bufferedEvent)send(bufferedEvent as {runId:string;requestId?:string;eventType:string;stepSeq:number;streamSeq:number;visibility?:string});}const current=app.getRun(runId);if(app.spine.latestSeq(runId)<=lastEventId)send({runId,eventType:'run.status_changed',stepSeq:current.stepSeq,streamSeq:app.spine.latestSeq(runId)});request.raw.on('close',()=>app.events.off('run_progress',listener));};
  server.get('/api/v1/runs/:runId/exports/*',{schema:{params:ExportParamsSchema}},async(request,reply)=>{if(viewOf(request)==='public')return reply403(request,reply);const params=request.params as {runId:string;'*':string};return reply.type('application/octet-stream').send(app.readExport(params.runId,params['*']));});
  server.post('/api/v1/runs/:runId/stream-ticket',{schema:{params:RunIdParamsSchema,response:{200:{type:'object',properties:{ticket:{type:'string'},expiresAt:{type:'string'},view:{type:'string'}},required:['ticket','expiresAt','view'],additionalProperties:false},403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;const view=viewOf(request);if(view!=='omniscient')return reply403(request,reply);const minted=mintTicket(runId,view);if(minted===null)return reply403(request,reply);return minted;});
  server.get('/api/v1/runs/:runId/events/stream',{schema:{params:RunIdParamsSchema}},stream);
  server.get('/api/v1/runs/:runId/stream',{schema:{params:RunIdParamsSchema}},stream);
  const live=(request:{params:unknown;headers:Record<string,unknown>;query?:unknown;raw:{on:(event:string,listener:()=>void)=>void}},reply:{hijack:()=>void;raw:{writeHead:(status:number,headers:Record<string,string>)=>void;write:(chunk:string)=>void}})=>{const runId=(request.params as {runId:string}).runId;const lastHeader=request.headers['last-event-id'];const lastEventId=typeof lastHeader==='string'&&Number.isFinite(Number(lastHeader))?Number(lastHeader):0;let view=viewOf(request);const ticketParam=typeof request.query==='object'&&request.query!==null?(request.query as {ticket?:unknown}).ticket:undefined;if(typeof ticketParam==='string'){const ticketView=verifyTicket(ticketParam,runId);if(ticketView)view=ticketView;}let lastSent=lastEventId;reply.hijack();reply.raw.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});const write=(id:number,event:string,data:unknown)=>reply.raw.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);const sseName=(eventType:string,payload:Record<string,unknown>):string|null=>{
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
  switch(eventType){case 'activity.scheduled':case 'activity.started':case 'activity.waiting':case 'activity.completed':case 'activity.failed':case 'activity.cancelled':case 'activity.abandoned':return 'activity.updated';case 'trace.node_added':return 'trace.node_added';case 'trace.node_updated':return 'trace.node_updated';case 'trace.node_completed':return 'trace.node_completed';case 'proceeding.step_committed':return 'step.committed';case 'run.status_changed':return 'run.status_changed';case 'control.play_next_requested':case 'control.auto_start_requested':case 'control.pause_after_step_requested':case 'control.stop_now_requested':case 'control.resume_requested':return 'run.control_updated';case 'session.draft_resolution_presentation_opened':case 'session.draft_resolution_presentation_closed':return 'session.updated';case 'document.presentation_committed':case 'document.presentation_absent':return 'document.presentation_updated';case 'document.question_selected':case 'document.question_answered':case 'document.question_unanswered':case 'document.no_questions':return 'document.question_updated';case 'delegate.opportunity_opened':return 'delegate.opportunity_opened';default:return null;}};const emit=(event:unknown,delta?:{created?:string;updated?:string})=>{const runtime=event as {runId:string;streamSeq:number;eventType:string;occurredAt:string;summary?:string;status?:string;activityId?:string;traceNodeId?:string;payload:Record<string,unknown>;authority:string;visibility:string;channel:string};// §12.2/§22.15: a public subscriber receives no delegate-private or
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
app.projector.syncTo(runId,lastEventId);const buffered:unknown[]=[];const replayTail=app.spine.latestSeq(runId);let replayFinished=false;const off=app.spine.subscribe((event)=>{if(event.runId!==runId)return;if(!replayFinished){if(event.streamSeq>replayTail)buffered.push(event);return;}const runtimeEvent=event as import('../../../packages/domain/src/runtime-event.js').RuntimeEvent;emit(runtimeEvent,app.projector.applyForSse(runtimeEvent));});app.subscribeLive(runId);
    request.raw.on('close',()=>{off();app.unsubscribeLive(runId);});
    let cursor=lastEventId;while(cursor<replayTail){const page=app.spine.store.list(runId,cursor,500);if(!page.length)break;for(const event of page){emit(event,app.projector.applyForSse(event));cursor=event.streamSeq;}}replayFinished=true;for(const bufferedEvent of buffered.sort((a,b)=>(a as {streamSeq:number}).streamSeq-(b as {streamSeq:number}).streamSeq)){const runtimeEvent=bufferedEvent as import('../../../packages/domain/src/runtime-event.js').RuntimeEvent;emit(runtimeEvent,app.projector.applyForSse(runtimeEvent));}if(app.spine.latestSeq(runId)<=lastSent)write(app.spine.latestSeq(runId),'run.status_changed',{runId,from:null,to:app.getRun(runId).status,streamSeq:app.spine.latestSeq(runId)});};
  const IdParamsSchema={type:'object',properties:{runId:{type:'string'}},required:['runId'],additionalProperties:false};
  const ControlActionSchema={type:'object',properties:{action:{type:'string',enum:['play_next','start_auto','pause_after_step','stop_now','resume']},executionMode:{type:'string',enum:['continuous','boundary']}},required:['action'],additionalProperties:false};
  const ActivityParamsSchema={type:'object',properties:{runId:{type:'string'},activityId:{type:'string'}},required:['runId','activityId'],additionalProperties:false};
  const StepParamsSchema={type:'object',properties:{runId:{type:'string'},stepId:{type:'string'}},required:['runId','stepId'],additionalProperties:false};
  // §10.2: full-state snapshot, paginated by stable moment ordering (offset).
  server.get('/api/v2/runs/:runId/stream',{schema:{params:IdParamsSchema}},async(request)=>{const query=request.query as {after?:string;limit?:string};const offset=query.after!==undefined&&Number.isFinite(Number(query.after))?Math.max(0,Number(query.after)):0;const limit=Math.min(200,Math.max(1,Number(query.limit??100)));return app.streamSnapshot((request.params as {runId:string}).runId,offset,limit,viewOf(request));});
  // §Phase-2: generic motion views — typed payloads, not database rows.
  server.get('/api/v2/runs/:runId/motions',{schema:{params:IdParamsSchema}},async(request)=>app.store.listMotions((request.params as {runId:string}).runId));
  server.get('/api/v2/runs/:runId/motions/:motionId',{schema:{params:MotionIdParamsSchema}},async(request)=>{const params=request.params as {runId:string;motionId:string};const motion=app.store.get(params.runId,params.motionId);if(!motion)throw new Error(`Motion ${params.motionId} not found`);return motion;});
  // §Phase-3: committee document reads — private scope requires the
  // operator view; public viewers never see private documents.
  server.get('/api/v2/runs/:runId/documents',{schema:{params:IdParamsSchema}},async(request)=>app.listDocuments((request.params as {runId:string}).runId,viewOf(request)));
  server.get('/api/v2/runs/:runId/documents/:documentId',{schema:{params:DocumentIdParamsSchema}},async(request,reply)=>{const params=request.params as {runId:string;documentId:string};const view=viewOf(request);if(!app.getDocument(params.runId,params.documentId,view))throw new Error(`Document ${params.documentId} not found`);return app.getDocument(params.runId,params.documentId,view);});
  server.get('/api/v2/runs/:runId/documents/:documentId/revisions',{schema:{params:DocumentIdParamsSchema}},async(request)=>app.listDocumentRevisions((request.params as {runId:string;documentId:string}).runId,(request.params as {runId:string;documentId:string}).documentId,viewOf(request)));
  server.get('/api/v2/runs/:runId/documents/:documentId/revisions/:revision',{schema:{params:DocumentRevisionParamsSchema}},async(request)=>{const params=request.params as {runId:string;documentId:string;revision:number};const revision=app.getDocumentRevision(params.runId,params.documentId,params.revision,viewOf(request));if(!revision)throw new Error(`Revision ${params.revision} not found`);return revision;});
  // §Phase-6: draft-resolution presentation reads — the question lifecycle
  // for one presentation session, and the presentation history for a
  // document (public viewers see the public trace facts).
  server.get('/api/v2/runs/:runId/sessions/:sessionId/questions',{schema:{params:SessionIdParamsSchema}},async(request)=>{const params=request.params as {runId:string;sessionId:string};return app.store.draftQuestionRows(params.runId,params.sessionId);});
  server.get('/api/v2/runs/:runId/documents/:documentId/presentations',{schema:{params:DocumentIdParamsSchema}},async(request)=>{const params=request.params as {runId:string;documentId:string};return app.presentationHistory(params.runId,params.documentId,viewOf(request));});
  // §Phase-6 e2e: seed an approved FROZEN draft resolution with sponsors
  // (roster positions 1-2). The e2e boot only — the route does not exist in
  // production boots (MUN_E2E is never set outside tests/e2e). Commits go
  // through a real fenced worker attempt, exactly like the engine.
  if (process.env.MUN_E2E === '1') {
    const e2eNow = (): string => new Date().toISOString();
    // §audit DOC-02 (§16): the e2e seed goes through the SAME reusable
    // fenced-commit primitive as every direct document commit — one fencing
    // protocol, no duplicated half-versions.
    const e2eCommit = (runId: string, type: string, summary: string, events: ProposedDocumentCommit['events'], effects: CommitEffects): void => {
      executeFencedSystemCommit(app.store, new SqliteWorkerLeaseRepository(app.store.db), { runId, resolutionType: type, summary, events, effects, now: e2eNow() });
    };
    server.post('/api/v1/e2e/runs/:runId/script-motions',{schema:{params:IdParamsSchema,body:{type:'object',properties:{motions:{type:'object'}},required:['motions'],additionalProperties:false}}},async(request,reply)=>{
      const runId = (request.params as { runId: string }).runId;
      if (!guardOperator(request, reply, runId)) return;
      const body = request.body as { motions: Record<string, { motionType: 'present_draft_resolution'; draftResolutionId: string }> };
      return app.replaceMockScript(runId, body.motions);
    });
    server.post('/api/v1/e2e/runs/:runId/seed-draft-resolution',{schema:{params:IdParamsSchema}},async(request,reply)=>{
      const runId = (request.params as { runId: string }).runId;
      if (!guardOperator(request, reply, runId)) return;
      const chair = app.store.delegates(runId)[0];
      if (!chair) throw new Error('No delegates');
      const created = app.documents.createDocument({ runId, delegateId: chair.id, documentType: 'draft_resolution', title: 'Transparency and verification measures', topic: 'Transparency and verification measures', context: 'preparation' });
      e2eCommit(runId, 'document.created', 'document.created', created.events, created.effects);
      const documentId = created.effects.documentCreates?.[0]?.id;
      if (!documentId) throw new Error('No document id');
      for (const sponsor of [app.store.delegates(runId)[0], app.store.delegates(runId)[1]]) {
        if (!sponsor) continue;
        const role = app.documents.setRoles({ runId, documentId, delegateId: sponsor.id, role: 'sponsor', action: 'add' });
        e2eCommit(runId, 'document.role_changed', 'document.role_changed', role.events, role.effects);
      }
      const revision = app.documents.listRevisions(runId, documentId).find((item) => item.revision === 0);
      if (!revision) throw new Error('No revision 0');
      const submitted = app.documents.submitDocument({ runId, documentId, delegateId: chair.id, opportunityId: 'opp_1', submittedRevision: 0, contentHash: revision.contentHash });
      e2eCommit(runId, 'document.submitted', 'document.submitted', submitted.events, submitted.effects);
      const approved = app.documents.reviewDraftResolution({ runId, delegateId: chair.id, action: 'approve_draft_resolution', documentId, expectedRevision: 0, assignedSymbol: 'A/RES/2026/1' });
      e2eCommit(runId, 'document.approved', 'document.approved', approved.events, approved.effects);
      return { documentId };
    });
  }
  // §10.2: incremental updates paged by runtime-event sequence — the only
  // incremental cursor. Never mixes materialized-row state with the cursor.
  server.get('/api/v2/runs/:runId/stream-updates',{schema:{params:IdParamsSchema}},async(request)=>{const query=request.query as {after?:string;limit?:string};const after=query.after!==undefined&&Number.isFinite(Number(query.after))?Math.max(0,Number(query.after)):0;const limit=Math.min(200,Math.max(1,Number(query.limit??100)));return app.streamUpdates((request.params as {runId:string}).runId,after,limit,viewOf(request));});
  server.get('/api/v2/runs/:runId/live',{schema:{params:IdParamsSchema}},live);
  server.get('/api/v2/runs/:runId/activities/:activityId',{schema:{params:ActivityParamsSchema}},async(request, reply)=>{const params=request.params as {runId:string;activityId:string};if(viewOf(request)==='public')return reply403(request, reply);return app.activityDetail(params.runId,params.activityId);});
  server.get('/api/v2/runs/:runId/activities/:activityId/trace',{schema:{params:ActivityParamsSchema}},async(request, reply)=>{const params=request.params as {runId:string;activityId:string};if(viewOf(request)==='public')return reply403(request, reply);return app.activityTrace(params.runId,params.activityId);});
  server.get('/api/v2/runs/:runId/steps/:stepId',{schema:{params:StepParamsSchema}},async(request, reply)=>{const params=request.params as {runId:string;stepId:string};if(viewOf(request)==='public')return reply403(request, reply);return app.stepDetail(params.runId,params.stepId);});
  server.get('/api/v2/runs/:runId/control',{schema:{params:IdParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.controlView(runId);});
  // §Phase-7: procedural Chair control — a SEPARATE command type and
  // endpoint from execution control. Capabilities are server-computed;
  // the frontend never infers eligibility. §remediation 4.2: BOTH routes
  // require an authenticated operator principal; the POST gate runs before
  // idempotency reservation, validation, or any store insert.
  server.get('/api/v2/runs/:runId/chair-capabilities',{schema:{params:IdParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.chairCapabilities(runId);});
  server.post('/api/v2/runs/:runId/chair-commands',{schema:{params:IdParamsSchema,body:ChairCommandRequestSchema,response:{400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema,409:ErrorResponseSchema,500:ErrorResponseSchema}}},async(request,reply)=>{
    const runId=(request.params as {runId:string}).runId;
    if(!guardOperator(request,reply,runId))return;
    const key=idempotencyKey(request,reply);if(!key)return;
    try{return await app.submitChairCommand(runId,key,request.body as ChairCommandRequest);}
    catch(error){const known=error as Error & {code?:string;details?:unknown};
      const status=known.code==='stale_expectations'||known.code==='idempotency_conflict'||known.code==='document_not_approved'?409:known.code==='invalid_request'?400:known.code==='not_found'?404:500;
      return reply.code(status).send({error:{code:known.code??'internal_error',message:known.message,request_id:request.id,details:(known.details as Record<string,unknown>)??{}}});}
  });
  // §Phase-7 controller-neutral delegate surface: assignments, durable
  // opportunities, submissions, direct notes. Private data is never served
  // to public viewers.
  server.get('/api/v2/runs/:runId/controllers',{schema:{params:IdParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.listControllerAssignments(runId);});
  server.post('/api/v2/runs/:runId/controllers',{schema:{params:IdParamsSchema,body:{type:'object',properties:{delegateId:{type:'string'},controllerType:{enum:['agent','human','assisted']},principalId:{type:'string'}},required:['delegateId','controllerType'],additionalProperties:false},response:{400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string};if(!guardOperator(request,reply,params.runId))return;
    const body=request.body as {delegateId:string;controllerType:'agent'|'human'|'assisted';principalId?:string};
    try{return app.assignDelegateController(params.runId,body.delegateId,body.controllerType,body.principalId);}
    catch(error){const known=error as Error & {code?:string};return reply.code(known.code==='not_found'?404:400).send({error:{code:known.code??'internal_error',message:known.message,request_id:request.id,details:{}}});}
  });
  // §audit CTRL-01 (§11): atomic controller transition (current assignment is
  // ended, the new one inserted, exactly-one-effective invariant). The
  // expectedStepSeq guard rejects stale transitions.
  server.post('/api/v2/runs/:runId/delegates/:delegateId/controller',{schema:{params:{type:'object',properties:{runId:{type:'string'},delegateId:{type:'string'}},required:['runId','delegateId'],additionalProperties:false},body:{type:'object',properties:{controllerType:{enum:['agent','human','assisted']},principalId:{type:'string'},expectedStepSeq:{type:'number'}},required:['controllerType','expectedStepSeq'],additionalProperties:false},response:{400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string;delegateId:string};
    if(!guardOperator(request,reply,params.runId))return;
    const body=request.body as {controllerType:'agent'|'human'|'assisted';principalId?:string;expectedStepSeq:number};
    try{
      const assignment=app.changeDelegateController(params.runId,params.delegateId,body.controllerType,body.expectedStepSeq,body.principalId);
      return {changed:assignment!==null,assignment};
    }
    catch(error){const known=error as Error & {code?:string};return reply.code(known.code==='not_found'?404:known.code==='invalid_request'?409:400).send({error:{code:known.code??'internal_error',message:known.message,request_id:request.id,details:{}}});}
  });
  server.get('/api/v2/runs/:runId/opportunities',{schema:{params:IdParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.listParticipationWindows(runId);});
  server.post('/api/v2/runs/:runId/opportunities/:opportunityId/submissions',{schema:{params:{type:'object',properties:{runId:{type:'string'},opportunityId:{type:'string'}},required:['runId','opportunityId'],additionalProperties:false},body:{type:'object',properties:{delegateId:{type:'string'},actionType:{type:'string'},payload:{type:'object'},expectedStepSeq:{type:'number'},expectedPhase:{type:'string'},expectedSessionId:{type:['string','null']},expectedOpportunityRevision:{type:'number'}},required:['delegateId','actionType','payload','expectedStepSeq','expectedPhase','expectedOpportunityRevision'],additionalProperties:false},response:{400:ErrorResponseSchema,403:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>{
    const key=idempotencyKey(request,reply);if(!key)return;
    const params=request.params as {runId:string;opportunityId:string};
    const body=request.body as {delegateId:string;actionType:string;payload:Record<string,unknown>;expectedStepSeq:number;expectedPhase:string;expectedSessionId?:string|null;expectedOpportunityRevision:number};
    // §remediation 6: identity is server-derived. A delegate principal needs
    // a submit_action grant; the operator impersonates explicitly through
    // the active assignment (recorded as the authorizing principal).
    const principal=principalFrom(request);
    if(principal.kind!=='operator')requireDelegateGrant(principal,params.runId,body.delegateId,'submit_action');
    try{
      const actor=app.delegateActorFor(params.runId,body.delegateId,principal.principalId??null);
      const submitted=app.submitDelegateAction(params.runId,actor,{opportunityId:params.opportunityId,delegateId:body.delegateId,actionType:body.actionType,payload:body.payload,expectedStepSeq:body.expectedStepSeq,expectedPhase:body.expectedPhase,expectedSessionId:body.expectedSessionId??null,expectedOpportunityRevision:body.expectedOpportunityRevision,commandId:key});
      // §remediation 7.5: a VALIDATED submission is the resume trigger for a
      // run blocked on delegate input — a new fenced attempt consumes it.
      if(submitted.status==='validated'){
        const control=app.controlView(params.runId);
        if(control.desiredState==='paused'&&control.blockingReason==='awaiting_delegate_input')app.applyControl(params.runId,'resume');
      }
      return submitted;
    }
    catch(error){const known=error as Error & {code?:string};const auth=known.code==='delegate_control_forbidden'||known.code==='principal_required'||known.code==='visibility_forbidden';const conflict=known.code==='idempotency_conflict';return reply.code(auth?403:conflict?409:400).send({error:{code:known.code??'internal_error',message:known.message,request_id:request.id,details:{}}});}
  });
  server.get('/api/v2/runs/:runId/submissions',{schema:{params:IdParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.listDelegateSubmissions(runId);});
  server.get('/api/v2/runs/:runId/notes',{schema:{params:IdParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.listDirectNotes(runId);});
  server.post('/api/v2/runs/:runId/notes',{schema:{params:IdParamsSchema,body:{type:'object',properties:{senderDelegateId:{type:'string'},recipientKind:{enum:['delegate','group','chair','all']},recipientJson:{type:'string'},subject:{type:'string'},text:{type:'string'},contextKind:{type:'string'},contextId:{type:['string','null']}},required:['senderDelegateId','recipientKind','recipientJson','text'],additionalProperties:false},response:{400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{
    const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;
    try{return app.sendDirectNote(runId,request.body as Parameters<typeof app.sendDirectNote>[1]);}
    catch(error){const known=error as Error & {code?:string};return reply.code(known.code==='not_found'?404:400).send({error:{code:known.code??'internal_error',message:known.message,request_id:request.id,details:{}}});}
  });
  // §Phase-7 position-paper workflow (Phase 3 substrate; private).
  server.get('/api/v2/runs/:runId/delegates/:delegateId/position-paper',{schema:{params:DelegateParamsSchema,response:{403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string;delegateId:string};if(!guardOperator(request,reply,params.runId))return;
    const paper=app.positionPaper(params.runId,params.delegateId);
    if(!paper)return reply.code(404).send({error:{code:'not_found',message:'No position paper for this delegate.',request_id:request.id,details:{}}});
    return paper;
  });
  server.post('/api/v2/runs/:runId/delegates/:delegateId/position-paper/revisions',{schema:{params:DelegateParamsSchema,body:{type:'object',properties:{title:{type:'string'},topic:{type:'string'},clauses:{type:'array',items:{type:'object',properties:{section:{enum:['preambulatory','operative']},text:{type:'string'}},required:['section','text'],additionalProperties:false}}},required:['title'],additionalProperties:false},response:{400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string;delegateId:string};if(!guardOperator(request,reply,params.runId))return;
    try{return app.revisePositionPaper(params.runId,params.delegateId,request.body as {title:string;topic?:string;clauses?:Array<{section:'preambulatory'|'operative';text:string}>});}
    catch(error){const known=error as Error & {code?:string};return reply.code(400).send({error:{code:known.code??'internal_error',message:known.message,request_id:request.id,details:{}}});}
  });
  server.post('/api/v2/runs/:runId/delegates/:delegateId/position-paper/submit',{schema:{params:DelegateParamsSchema,response:{400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string;delegateId:string};if(!guardOperator(request,reply,params.runId))return;
    try{app.submitPositionPaper(params.runId,params.delegateId);return {submitted:true};}
    catch(error){const known=error as Error & {code?:string};return reply.code(known.code==='not_found'?404:400).send({error:{code:known.code??'internal_error',message:known.message,request_id:request.id,details:{}}});}
  });
  server.post('/api/v2/runs/:runId/control',{schema:{params:IdParamsSchema,body:ControlActionSchema,response:{200:{type:'object',additionalProperties:true},202:{type:'object',additionalProperties:true},400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>{
    const runId=(request.params as {runId:string}).runId;
    if(!guardOperator(request,reply,runId))return;
    const body=request.body as {action:ControlAction;executionMode?:'continuous'|'boundary'};
    // §3.3: executionMode is only valid with start_auto.
    if(body.executionMode!==undefined&&body.action!=='start_auto')return reply.code(400).send({error:{code:'invalid_request',message:'executionMode is only valid with start_auto.',request_id:request.id,details:{}}});
    // §17: the Idempotency-Key is the command ID; a repeated control action
    // with the same key is a no-op replay of the persisted intent.
    const key=idempotencyKey(request,reply);if(!key)return;
    const mode=body.executionMode??(body.action==='start_auto'?'continuous':undefined);
    const commandRequest={runId,action:body.action,...(mode===undefined?{}:{executionMode:mode})};
    // §14.1/§16.2: canonical request hash; a repeat is a no-op replay only
    // when run, action, execution mode, AND hash all match.
    const requestHash=sha256Canonical(commandRequest);
    try {
      const record=app.store.getCommandRecord(key);
      if(record&&record.runId!==runId)return reply.code(409).send({error:{code:'idempotency_conflict',message:'The Idempotency-Key belongs to a different run.',request_id:request.id,details:{}}});
      if(record&&(record.type!==`control.${body.action}`||record.requestHash!==requestHash))return reply.code(409).send({error:{code:'idempotency_conflict',message:'The Idempotency-Key belongs to a different request.',request_id:request.id,details:{}}});
      if(record&&record.status==='completed')return reply.code(200).send(JSON.parse(record.resultJson??'null'));
      if(record&&record.status==='failed')return reply.code(400).send({error:{code:'invalid_request',message:(JSON.parse(record.failureJson??'{}') as {message?:string}).message??'The control request failed.',request_id:request.id,details:{}}});
      if(record)return reply.code(202).send({status:record.status});
      // §14.2/§14.3: command record + control mutation + runtime event commit
      // in one transaction; the command is terminal (completed) immediately.
      app.acceptControl(key,runId,body.action,mode);
      // §16.4: return 202 immediately; simulation continues asynchronously.
      return reply.code(202).send({action:body.action,status:'accepted',...(mode===undefined?{}:{executionMode:mode})});
    } catch(error){const known=error as Error&{code?:string};const conflict=known.code==='run_worker_alive'||known.code==='run_completed'||known.code==='idempotency_conflict'||known.code==='recovery_conflict';return reply.code(known.code==='run_not_found'?404:conflict?409:400).send({error:{code:known.code??'invalid_request',message:known.message,request_id:request.id,details:{}}});}
  });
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
  server.get('/api/v2/runs/:runId/substreams',{schema:{params:IdParamsSchema}},async(request)=>{const runId=(request.params as {runId:string}).runId;return substreams.listSubstreams(runId,viewOf(request));});
  server.get('/api/v2/runs/:runId/substreams/:roomId',{schema:{params:SubstreamRoomParamsSchema}},async(request)=>{const params=request.params as {runId:string;roomId:string};return substreams.getSubstream(params.runId,params.roomId,viewOf(request),representedDelegate(request,params.runId));});
  server.get('/api/v2/runs/:runId/substreams/:roomId/messages',{schema:{params:SubstreamRoomParamsSchema,querystring:SubstreamMessagesQuerySchema}},async(request)=>{const params=request.params as {runId:string;roomId:string};const query=request.query as {after?:string;limit?:string};const after=query.after!==undefined&&Number.isFinite(Number(query.after))?Math.max(0,Number(query.after)):0;const limit=query.limit!==undefined&&Number.isFinite(Number(query.limit))?Number(query.limit):100;return substreams.listMessages(params.runId,params.roomId,viewOf(request),representedDelegate(request,params.runId),after,limit);});
  server.get('/api/v2/runs/:runId/substreams/:roomId/members',{schema:{params:SubstreamRoomParamsSchema}},async(request)=>{const params=request.params as {runId:string;roomId:string};return substreams.listMembers(params.runId,params.roomId,viewOf(request),representedDelegate(request,params.runId));});
  server.post('/api/v2/runs/:runId/substreams/:roomId/actions',{schema:{params:SubstreamRoomParamsSchema,body:SubstreamActionBodySchema,response:{400:ErrorResponseSchema,403:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string;roomId:string};
    const delegateId=representedDelegate(request,params.runId);
    if(delegateId===undefined)return reply.code(400).send({error:{code:'invalid_request',message:'Provide an X-MUN-Delegate header naming the acting delegate.',request_id:request.id,details:{}}});
    requireDelegateGrant(principalFrom(request),params.runId,delegateId,'submit_action');
    const body=request.body as {expected_parent_session_id:string;expected_cycle:number;action:SubstreamAction};
    return substreamCommand(request,reply,params.runId,params.roomId,delegateId,'substream_action',body,()=>substreams.applyAction(params.runId,params.roomId,delegateId,{expectedParentSessionId:body.expected_parent_session_id,expectedCycle:body.expected_cycle,action:body.action}));
  });
  server.post('/api/v2/runs/:runId/substreams/:roomId/submissions',{schema:{params:SubstreamRoomParamsSchema,body:SubstreamSubmissionBodySchema,response:{400:ErrorResponseSchema,403:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string;roomId:string};
    const delegateId=representedDelegate(request,params.runId);
    if(delegateId===undefined)return reply.code(400).send({error:{code:'invalid_request',message:'Provide an X-MUN-Delegate header naming the acting delegate.',request_id:request.id,details:{}}});
    requireDelegateGrant(principalFrom(request),params.runId,delegateId,'submit_action');
    const body=request.body as {expected_parent_session_id:string;expected_cycle:number;expected_room_seq:number;submission:RoomTurnSubmissionToolArgs};
    return substreamCommand(request,reply,params.runId,params.roomId,delegateId,'substream_submission',body,()=>substreams.submitTurn(params.runId,params.roomId,delegateId,{expectedParentSessionId:body.expected_parent_session_id,expectedCycle:body.expected_cycle,expectedRoomSeq:body.expected_room_seq,submission:body.submission}));
  });
  return server;
}
