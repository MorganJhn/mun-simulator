import { sha256Canonical } from '../../../../packages/domain/src/canonical-json.js';
import type { FastifyInstance } from 'fastify';
import type { HarnessApplication } from '../../../../packages/application/src/index.js';
import type { ControlAction } from '../../../../packages/domain/src/run-control.js';
import type { SubstreamAction } from '../../../../packages/application/src/substream-service.js';
import { requireDelegateGrant } from '../../../../packages/application/src/visibility.js';
import { ChairCommandRequestSchema, DelegateParamsSchema, DocumentIdParamsSchema, DocumentRevisionParamsSchema, ErrorResponseSchema, MotionIdParamsSchema, SessionIdParamsSchema, SubstreamActionBodySchema, SubstreamMessagesQuerySchema, SubstreamRoomParamsSchema, SubstreamSubmissionBodySchema, type ChairCommandRequest, type RoomTurnSubmissionToolArgs } from '../../../../packages/contracts/src/index.js';
import type { RouteContext } from './context.js';

export function registerV2Routes(server: FastifyInstance, app: HarnessApplication, ctx: RouteContext) {
  const { idempotencyKey, viewOf, reply403, guardOperator, principalFrom, live, substreams, representedDelegate, substreamCommand, IdParamsSchema, ControlActionSchema, ActivityParamsSchema, StepParamsSchema } = ctx;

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
}
