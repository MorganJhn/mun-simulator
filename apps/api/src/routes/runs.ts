import type { FastifyInstance } from 'fastify';
import type { HarnessApplication } from '../../../../packages/application/src/index.js';
import { CommandSchema, CreateRunSchema, DelegateParamsSchema, ErrorResponseSchema, ExportParamsSchema, ExportsListResponseSchema, HealthResponseSchema, RunDocumentTemplateSnapshotListSchema, RunIdParamsSchema, RunListResponseSchema, RunViewResponseSchema, StateQuerySchema, ToolCallViewSchema, toRunViewResponse, type RunConfig } from '../../../../packages/contracts/src/index.js';
import type { RouteContext } from './context.js';
import { toHttpError } from '../../../../packages/application/src/errors.js';
import { JOURNEY_BODY_SCHEMA, parseTimelineGuard } from '../timeline-guard.js';

export function registerRunsRoutes(server: FastifyInstance, app: HarnessApplication, ctx: RouteContext) {
  const { idempotencyKey, reply403, guardOperator, guardOperatorGlobal, guardPublicRecord, mintTicket } = ctx;

  // Phase A: run creation is an operator operation regardless of
  // provider/mock mode — the gate runs BEFORE idempotency reservation.
  server.post('/api/v1/runs',{schema:{body:CreateRunSchema,response:{201:RunViewResponseSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,422:ErrorResponseSchema}}},async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;const key=idempotencyKey(request,reply);if(!key)return;const body=request.body as {scenarioId?:string;seed?:string;mode?:'mock'|'provider';mockProfile?:'happy_path'|'no_action'|'fault_injection';model?:string;reasoningEffort?:string;provider?:Partial<RunConfig['provider']>;limits?:Partial<RunConfig['limits']>;messaging?:RunConfig['messaging'];diplomacy?:RunConfig['diplomacy'];documentTemplateIds?:Partial<Record<'position_paper'|'working_paper'|'draft_resolution',string>>;mockScripting?:RunConfig['mockScripting']};try{return reply.code(201).send(toRunViewResponse(await app.createRunIdempotent(key,body)));}catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}});
  server.get('/api/v1/runs',{schema:{response:{200:RunListResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return app.store.listRuns().map(toRunViewResponse);});
  server.get('/api/v1/runs/:runId',{schema:{params:RunIdParamsSchema,response:{200:RunViewResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return toRunViewResponse(app.getRun(runId));});
  server.get('/api/v1/runs/:runId/document-templates',{schema:{params:RunIdParamsSchema,response:{200:RunDocumentTemplateSnapshotListSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.runDocumentTemplateSnapshots(runId);});
  server.get('/api/v1/runs/:runId/journey',{schema:{params:RunIdParamsSchema,response:{403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.journey(runId);});
  server.get('/api/v1/runs/:runId/journey/nodes/:nodeId',{schema:{response:{403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const {runId,nodeId}=request.params as {runId:string;nodeId:string};if(!guardOperator(request,reply,runId))return;try{return app.journeyNode(runId,nodeId);}catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}});
  // §12: ONE canonical Journey contract — the shared body schema and the
  // shared guard parser. No route reconstructs a TimelineGuard by hand.
  const journeyMutation=async(request:any,reply:any,kind:'continue'|'complete'|'rollback')=>{const key=idempotencyKey(request,reply);if(!key)return;const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;const body=request.body as {commandId:string;expectedStepSeq:number;expectedPhase:any;expectedActiveBranchId:string;expectedScheduledSessionInstanceId:string|null;checkpointId?:string};if(body.commandId!==key)return reply.code(400).send({error:{code:'idempotency_conflict',message:'The body command ID must match the Idempotency-Key header.',request_id:request.id,details:{}}});try{const guard=parseTimelineGuard(body);const result=kind==='continue'?app.continueJourney(runId,guard):kind==='complete'?app.completeJourney(runId,guard):app.rollbackJourney(runId,String(body.checkpointId??''),guard);return toRunViewResponse(result);}catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}};
  const journeyBody={...JOURNEY_BODY_SCHEMA,properties:{...JOURNEY_BODY_SCHEMA.properties,checkpointId:{type:'string'}}};
  server.post('/api/v1/runs/:runId/journey/continue',{schema:{params:RunIdParamsSchema,body:journeyBody,response:{200:RunViewResponseSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>journeyMutation(request,reply,'continue'));
  server.post('/api/v1/runs/:runId/journey/complete',{schema:{params:RunIdParamsSchema,body:journeyBody,response:{200:RunViewResponseSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>journeyMutation(request,reply,'complete'));
  server.post('/api/v1/runs/:runId/journey/rollback',{schema:{params:RunIdParamsSchema,body:{...journeyBody,required:[...journeyBody.required,'checkpointId']},response:{200:RunViewResponseSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>journeyMutation(request,reply,'rollback'));
  server.post('/api/v1/runs/:runId/journey/voting-slate',{schema:{params:RunIdParamsSchema,body:{...journeyBody,properties:{...journeyBody.properties,documentIds:{type:'array',items:{type:'string'},minItems:1}},required:[...journeyBody.required,'documentIds']},response:{200:RunViewResponseSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>{const key=idempotencyKey(request,reply);if(!key)return;const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;const body=request.body as {commandId:string;expectedStepSeq:number;expectedPhase:any;expectedActiveBranchId:string;expectedScheduledSessionInstanceId:string|null;documentIds:string[]};if(body.commandId!==key)return reply.code(400).send({error:{code:'idempotency_conflict',message:'The body command ID must match the Idempotency-Key header.',request_id:request.id,details:{}}});try{return toRunViewResponse(app.selectVotingSlate(runId,body.documentIds,parseTimelineGuard(body)));}catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}});
  server.post('/api/v1/runs/:runId/commands',{schema:{params:RunIdParamsSchema,body:CommandSchema,response:{200:{type:'object',additionalProperties:true},400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>{const key=idempotencyKey(request,reply);if(!key)return;const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;const command=request.body as {commandId:string;type:'advance_one_step'|'run_to_pause'|'pause'|'resume'|'export'};if(command.commandId!==key)return reply.code(400).send({error:{code:'idempotency_conflict',message:'The body command ID must match the Idempotency-Key header.',request_id:request.id,details:{}}});try{return await app.executeCommand(runId,key,command.type);}catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}});
  server.get('/api/v1/runs/:runId/state',{schema:{params:RunIdParamsSchema,querystring:StateQuerySchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;const query=request.query as {stepSeq?:string};return app.getState(runId,query.stepSeq?Number(query.stepSeq):undefined);});
  server.get('/api/v1/runs/:runId/steps',{schema:{params:RunIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.listSteps(runId);});
  server.get('/api/v1/runs/:runId/events',{schema:{params:RunIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.store.events(runId);});
  // §committee-record: the transcript is the committee public record —
  // public-visibility events only. §post-remediation Revision A: the route
  // is public_record-class (anonymous → spectator principal); the
  // visibility filter is domain semantics, and the payload is identical
  // for every principal (operators never see more here than the public
  // record contains).
  server.get('/api/v1/runs/:runId/transcript',{schema:{params:RunIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request)=>{const runId=(request.params as {runId:string}).runId;guardPublicRecord(request);return app.store.events(runId,'public');});
  // §post-remediation Revision A: the roster is committee-public record —
  // id/country/roster_position/speaking_count facts, no private state.
  server.get('/api/v1/runs/:runId/delegates',{schema:{params:RunIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request)=>{const runId=(request.params as {runId:string}).runId;guardPublicRecord(request);return app.store.delegates(runId);});
  server.get('/api/v1/runs/:runId/preparation',{schema:{params:RunIdParamsSchema,response:{403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.preparationOverview(runId);});
  server.get('/api/v1/runs/:runId/preparation/feed',{schema:{params:RunIdParamsSchema,querystring:{type:'object',properties:{delegateIds:{type:'string'},after:{type:'string'},limit:{type:'string'}},required:['delegateIds'],additionalProperties:false},response:{400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;const query=request.query as {delegateIds:string;after?:string;limit?:string};const delegateIds=query.delegateIds.split(',').map((value)=>value.trim()).filter(Boolean);if(!delegateIds.length)return reply.code(400).send({error:{code:'invalid_request',message:'Select at least one delegate feed.',request_id:request.id,details:{}}});return app.preparationFeed(runId,delegateIds,Number(query.after??0),Number(query.limit??200));});
  server.post('/api/v1/runs/:runId/preparation/commands',{schema:{params:RunIdParamsSchema,body:{type:'object',properties:{commandId:{type:'string',minLength:1},action:{enum:['pause','continue','nudge','extend_budget','accept_incomplete','return_for_revision','approve_review']},delegateIds:{type:'array',items:{type:'string'},uniqueItems:true},task:{enum:['research_foundation','position_paper','conference_notes','final_readiness']},text:{type:'string',maxLength:4000},generatedTokens:{type:'integer',minimum:1},expectedStepSeq:{type:'integer',minimum:0},expectedPhase:{type:'string'}},required:['commandId','action','expectedStepSeq','expectedPhase'],additionalProperties:false},response:{400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>{const key=idempotencyKey(request,reply);if(!key)return;const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;const body=request.body as Parameters<typeof app.preparationCommand>[1];if(body.commandId!==key)return reply.code(400).send({error:{code:'idempotency_conflict',message:'The body command ID must match the Idempotency-Key header.',request_id:request.id,details:{}}});try{return app.preparationCommand(runId,body);}catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}});
  // §19.5: `stepSeq` bounds the delegate memory to revisions committed at or
  // before that step — historical inspection never shows future memory.
  server.get('/api/v1/runs/:runId/delegates/:delegateId/debug',{schema:{params:DelegateParamsSchema,querystring:StateQuerySchema,response:{403:ErrorResponseSchema}}},async(request, reply)=>{const params=request.params as {runId:string;delegateId:string};if(!guardOperator(request,reply,params.runId))return;const stepSeq=(request.query as {stepSeq?:string}).stepSeq?Number((request.query as {stepSeq:string}).stepSeq):undefined;return { delegate:app.store.delegates(params.runId).find((item)=>item.id===params.delegateId),research:stepSeq===undefined?app.store.readMemory('research',params.runId,params.delegateId):app.store.readMemoryAtStep('research',params.runId,params.delegateId,stepSeq),notebook:stepSeq===undefined?app.store.readMemory('notebook',params.runId,params.delegateId):app.store.readMemoryAtStep('notebook',params.runId,params.delegateId,stepSeq) };});
  server.get('/api/v1/runs/:runId/invocations',{schema:{params:RunIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request, reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.listInvocations(runId);});
  server.get('/api/v1/runs/:runId/provider-calls',{schema:{params:RunIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request, reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.listProviderCalls(runId);});
  server.get('/api/v1/runs/:runId/tool-calls',{schema:{params:RunIdParamsSchema,response:{200:{type:'array',items:ToolCallViewSchema},403:ErrorResponseSchema}}},async(request, reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.listToolCalls(runId);});
  server.get('/api/v1/runs/:runId/traces',{schema:{params:RunIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request, reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.traces(runId);});
  server.get('/api/v1/runs/:runId/context',{schema:{params:RunIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request, reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.listContext(runId);});
  server.get('/api/v1/runs/:runId/integrity',{schema:{params:RunIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.integrity(runId);});
  // §audit PERF-09: fast per-run health for interactive surfaces — cheap
  // counts/invariants only; deep integrity stays an explicit verifier.
  server.get('/api/v2/runs/:runId/health',{schema:{params:RunIdParamsSchema,response:{200:HealthResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.fastHealth(runId);});
  // §post-remediation Revision A: export generation stays operator-only
  // (mutating); the operator chooses the projection — public (committee
  // public record) or operator_audit. The audience participates in the
  // idempotent command hash. The body is OPTIONAL and validated manually:
  // Fastify validates missing/text-plain bodies against body schemas with
  // 400s, and bodiless mints must keep working.
  server.post('/api/v1/runs/:runId/exports',{schema:{params:RunIdParamsSchema,response:{400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{const key=idempotencyKey(request,reply);if(!key)return;const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;const body=request.body;let audience:'public'|'operator_audit'='operator_audit';
    if(body!==undefined&&body!==null){
      if(typeof body!=='object'||Array.isArray(body))return reply.code(400).send({error:{code:'invalid_request',message:'The export body must be an object.',request_id:request.id,details:{}}});
      for(const key of Object.keys(body))if(key!=='audience')return reply.code(400).send({error:{code:'invalid_request',message:`Unknown export body field '${key}'.`,request_id:request.id,details:{}}});
      const selected=(body as {audience?:unknown}).audience;
      if(selected!==undefined&&selected!=='public'&&selected!=='operator_audit')return reply.code(400).send({error:{code:'invalid_request',message:'Export audience must be public or operator_audit.',request_id:request.id,details:{}}});
      // §revision 2.0 F: the effective audience is canonicalized HERE — a
      // missing field keeps the default ('operator_audit') and is NEVER
      // passed downstream as undefined. Idempotency hashing therefore sees
      // the same canonical request for the no-body / {} / explicit
      // operator_audit forms, and a changed audience under one key is a
      // genuine conflict.
      if (selected !== undefined) audience = selected;
    }
    return app.executeCommand(runId,key,'export',audience);});
  // §post-remediation Revision A: the export LIST is public_record-class —
  // the spectator sees ONLY audience='public' rows (the authoritative
  // column), the operator sees every export.
  server.get('/api/v1/runs/:runId/exports',{schema:{params:RunIdParamsSchema,response:{200:ExportsListResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request)=>{const runId=(request.params as {runId:string}).runId;const principal=guardPublicRecord(request);return app.listExports(runId,principal.kind==='operator'?undefined:'public');});
  server.get('/api/v1/runs/:runId/exports/*',{schema:{params:ExportParamsSchema,response:{403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;const artifact=(request.params as {runId:string;'*':string})['*'];const principal=guardPublicRecord(request);
    // §post-remediation Revision A: non-operator callers may download ONLY
    // public-record artifacts — the audience column is authoritative. A
    // non-public artifact is 404 (mirrors the documents projection: absent
    // from the committee-public record), never partially served.
    if(principal.kind!=='operator'){
      const publicPaths=new Set(app.listExports(runId,'public').map((row)=>row.path));
      if(!publicPaths.has(artifact))return reply.code(404).send({error:{code:'not_found',message:'Export not found in the committee public record.',request_id:request.id,details:{}}});
    }
    return reply.type('application/octet-stream').send(app.readExport(runId,artifact));});
  // §post-remediation Revision A: minting stays operator-only (the operator
  // distributes tickets out-of-band). The optional body selects the
  // audience — `operator` (default; full record for the operator console)
  // or `public` (committee-public projection for non-operator consumers).
  // The audience is bound into the signed ticket body; a public ticket can
  // never unlock the operator stream. The body is validated manually so a
  // bodiless mint (the operator console's request) keeps working.
  server.post('/api/v1/runs/:runId/stream-ticket',{schema:{params:RunIdParamsSchema,response:{200:{type:'object',properties:{ticket:{type:'string'},expiresAt:{type:'string'},audience:{enum:['operator','public']}},required:['ticket','expiresAt','audience'],additionalProperties:false},400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;const body=request.body;let audience:'operator'|'public'='operator';
    if(body!==undefined&&body!==null){
      if(typeof body!=='object'||Array.isArray(body))return reply.code(400).send({error:{code:'invalid_request',message:'The ticket body must be an object.',request_id:request.id,details:{}}});
      for(const key of Object.keys(body))if(key!=='audience')return reply.code(400).send({error:{code:'invalid_request',message:`Unknown ticket body field '${key}'.`,request_id:request.id,details:{}}});
      const selected=(body as {audience?:unknown}).audience;
      if(selected!==undefined&&selected!=='operator'&&selected!=='public')return reply.code(400).send({error:{code:'invalid_request',message:'Ticket audience must be operator or public.',request_id:request.id,details:{}}});
      // §revision 2.0 F: canonicalize here — a missing field keeps the
      // default; undefined never flows into the mint.
      if (selected !== undefined) audience = selected;
    }
    const minted=mintTicket(runId,audience);if(minted===null)return reply403(request,reply);return minted;});
}
