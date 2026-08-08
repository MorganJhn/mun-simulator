import { createHmac } from 'node:crypto';
import { sha256Canonical } from '../../../packages/domain/src/canonical-json.js';
import Fastify, { type FastifyReply } from 'fastify';
import { buildLiveUpdate, signalsFor, type HarnessApplication, type LiveUpdateEnvelope } from '../../../packages/application/src/index.js';
import type { RuntimeDelivery, MomentDelta } from '../../../packages/application/src/runtime-delivery-broker.js';
import type { RuntimeEvent } from '../../../packages/domain/src/runtime-event.js';
import { toHttpError } from '../../../packages/application/src/errors.js';
import { requireOperator, requireOperatorGlobal, resolvePrincipal, resolveRepresentedDelegate, resolveView, type MUNView, type RequestPrincipal } from '../../../packages/application/src/visibility.js';
import { SubstreamService } from '../../../packages/application/src/substream-service.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerRunsRoutes } from './routes/runs.js';
import { registerV2Routes } from './routes/v2.js';
import { registerE2eRoutes } from './routes/e2e.js';
import type { RouteContext } from './routes/context.js';
export function buildServer(app: HarnessApplication) {
  const requestedLogLevel=process.env.MUN_LOG_LEVEL??'info';const logLevel=['fatal','error','warn','info','debug','trace','silent'].includes(requestedLogLevel)?requestedLogLevel:'info';
  const server=Fastify({logger:{level:logLevel},ajv:{customOptions:{removeAdditional:false}}});
  server.setErrorHandler((error,request,reply)=>{if(process.env.MUN_LOG_LEVEL==='debug')console.error('[api error]',(error as Error).stack??(error as Error).message);const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});});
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
  
  const live=async(request:{id:string;params:unknown;headers:Record<string,unknown>;query?:unknown;raw:{on:(event:string,listener:()=>void)=>void};log:{warn:(obj:Record<string,unknown>,msg:string)=>void}},reply:{hijack:()=>void;code:(status:number)=>{send:(body:unknown)=>unknown};raw:{writeHead:(status:number,headers:Record<string,string>)=>void;write:(chunk:string)=>boolean;end:()=>void;once:(event:'drain',listener:()=>void)=>void}})=>{
    const runId=(request.params as {runId:string}).runId;
    // §corrective F1: cursor precedence is deterministic — max(valid
    // Last-Event-ID header, valid ?after= query). Native EventSource retries
    // send Last-Event-ID; the operator console's explicit reconnects send
    // ?after=<last processed sequence>. A reconnect from cursor N means "the
    // client has fully processed durable event N".
    const lastHeader=request.headers['last-event-id'];
    const headerCursor=typeof lastHeader==='string'&&Number.isFinite(Number(lastHeader))&&Number(lastHeader)>=0?Number(lastHeader):0;
    const query=(request.query??{}) as {after?:unknown;ticket?:unknown};
    const afterQuery=typeof query.after==='string'&&Number.isFinite(Number(query.after))&&Number(query.after)>=0?Number(query.after):NaN;
    const cursor=Number.isFinite(afterQuery)?Math.max(headerCursor,afterQuery):headerCursor;
    let view=viewOf(request);
    if(typeof query.ticket==='string'){
      // §fixes F1: a supplied-but-invalid/expired ticket is a hard 403 — the
      // stream must never silently downgrade to public.
      const ticketView=verifyTicket(query.ticket,runId);
      if(ticketView===null){reply.code(403).send({error:{code:'invalid_ticket',message:'The stream ticket is invalid or expired.',request_id:request.id,details:{}}});return;}
      view=ticketView;
    }
    // §7.3: a client-supplied cursor beyond the durable tail indicates
    // corrupted/stale client state. Reject explicitly BEFORE hijacking —
    // never clamp silently, or the client would silently miss every real
    // event until the stream catches up.
    const durableTail=app.spine.latestSeq(runId);
    if(cursor>durableTail){
      reply.code(409).send({error:{code:'stream_cursor_ahead',message:`The requested stream cursor ${cursor} is ahead of the durable tail ${durableTail}.`,request_id:request.id,details:{requested:cursor,latest:durableTail}}});
      return;
    }
    reply.hijack();reply.raw.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'});

    // §7.6: backpressure-aware frame writer. `write()` returning false means
    // the socket buffer is full; large replays must wait for 'drain' instead
    // of buffering unboundedly in the kernel.
    const writeChunk=(chunk:string):Promise<void>=>{
      if(reply.raw.write(chunk))return Promise.resolve();
      return new Promise((resolve)=>reply.raw.once('drain',resolve));
    };

    // §7.5: keepalive comment frame every 15s so proxies and the client do
    // not time the connection out during quiet periods. No event id is
    // assigned to comment frames.
    const keepalive=setInterval(()=>{if(!closed)reply.raw.write(': keepalive\n\n');},15_000);
    keepalive.unref?.();

    // §corrective post-9afd2cc §5: the SSE route is protocol hardening for
    // callback ordering. The server enforces contiguous durable ordering
    // itself (the route sees EVERY runtime event, including events later
    // hidden by view filtering) instead of asking the browser to infer
    // hidden sequences. Out-of-order callbacks are buffered; a connection
    // never advances its internal cursor across an absent lower event.
    let nextExpected=cursor+1;
    const pending=new Map<number,RuntimeDelivery>();
    // §7.4: the reorder buffer is bounded. If a lower event never arrives
    // (or the client stops draining), the connection is closed and the
    // client reconnects from its last emitted id; durable replay heals it.
    // Arbitrary lower events are never discarded.
    const MAX_PENDING_LIVE_EVENTS=5_000;
    let closed=false;
    let detach:()=>void=()=>{};

    // ONE durable frame per runtime sequence. The envelope carries every
    // client-visible consequence (moment delta, substream delta, signals),
    // so a reconnect can never skip one consequence of a sequence while
    // replaying another.
    const writeEnvelope=(envelope:LiveUpdateEnvelope)=>{void writeChunk(`id: ${envelope.streamSeq}\nevent: live.update\ndata: ${JSON.stringify(envelope)}\n\n`);};
    const closeOverflow=()=>{
      if(closed)return;
      closed=true;
      clearInterval(keepalive);
      detach();
      app.unsubscribeLive(runId);
      reply.raw.end();
    };
    const applyOne=(event:RuntimeEvent, delta:MomentDelta)=>{
      const envelope=buildLiveUpdate(event,delta,(id)=>app.projector.moment(id),view);
      // Hidden events advance nextExpected but emit no frame.
      if(envelope!==null)writeEnvelope(envelope);
    };
    const enqueue=(delivery:RuntimeDelivery)=>{
      const event=delivery.event;
      if(closed||event.streamSeq<nextExpected)return;
      if(pending.size>=MAX_PENDING_LIVE_EVENTS){
        request.log.warn({runId,nextExpected,arriving:event.streamSeq,limit:MAX_PENDING_LIVE_EVENTS},'live reorder buffer overflow; closing SSE connection for durable replay');
        closeOverflow();
        return;
      }
      pending.set(event.streamSeq,delivery);
      while(true){
        const next=pending.get(nextExpected);
        if(next===undefined)break;
        pending.delete(nextExpected);
        try{
          applyOne(next.event,next.delta);
        }catch{
          // Do not advance across a projection/application failure.
          pending.set(nextExpected,next);
          break;
        }
        nextExpected+=1;
      }
    };

    // §E3: gap-free handoff — subscribe first, record the replay tail, replay
    // the backlog in bounded pages, then flush buffered appends; anything
    // arriving after the flush is delivered directly through the reorder
    // buffer, so out-of-order callbacks still emit in ascending order.
    // §8/§9: the live edge subscribes to BROKER DELIVERIES — the broker has
    // already applied the projector for delivery, so no second application
    // happens here. Replayed history is resolved from the deterministic
    // projection-effects table (§9.4) via StreamQueryService (§9.5) — the
    // read path is never an accidental projection writer.
    const buffered:RuntimeDelivery[]=[];let replayFinished=false;
    // Ensure the projection covers the tail BEFORE capturing it: deliveries
    // during the ensure are ≤ the captured tail and are replayed from the
    // store (the listener drops them while replay is unfinished).
    app.streamQuery.ensureProjectedToCapturedTail(runId);
    const replayTail=app.spine.latestSeq(runId);
    const off=app.liveDeliveries.subscribe((delivery)=>{if(delivery.event.runId!==runId)return;if(!replayFinished){if(delivery.event.streamSeq>replayTail)buffered.push(delivery);return;}enqueue(delivery);});
    detach=off;
    app.subscribeLive(runId);
    request.raw.on('close',()=>{if(closed)return;closed=true;clearInterval(keepalive);off();app.unsubscribeLive(runId);});
    let pageCursor=cursor;
    while(pageCursor<replayTail){
      const page=app.spine.store.list(runId,pageCursor,500);
      if(page.length===0)break;
      for(const event of page){
        if(event.streamSeq>replayTail)break;
        const delta=app.streamQuery.updateFor(event);
        // Defensive fallback for an event the projection never applied (the
        // ensure covered the tail, so this is unreachable in practice):
        // applying is idempotent and records the effect row.
        enqueue({event,delta:delta??app.projector.applyForSse(event)});
        // Backpressure: wait for the socket to drain between pages of
        // replay; enqueue() emits synchronously through the buffer.
        await writeChunk('');
      }
      pageCursor=page[page.length-1]!.streamSeq;
    }
    replayFinished=true;
    for(const bufferedEvent of buffered.sort((a,b)=>a.event.streamSeq-b.event.streamSeq))enqueue(bufferedEvent);
  };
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
  // §corrective F1: the single-signal compatibility name is the FIRST signal
  // of the canonical signal mapping (live.update envelopes carry all of them).
  return signalsFor(eventType,payload)[0]??null;
}
