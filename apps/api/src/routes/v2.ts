import { sha256Canonical } from '../../../../packages/domain/src/canonical-json.js';
import { decodeMomentCursor } from '../../../../packages/persistence/src/index.js';
import type { FastifyInstance } from 'fastify';
import type { HarnessApplication } from '../../../../packages/application/src/index.js';
import type { ControlAction } from '../../../../packages/domain/src/run-control.js';
import type { SubstreamAction } from '../../../../packages/application/src/substream-service.js';
import { requireDelegateGrant } from '../../../../packages/application/src/visibility.js';
import { ChairCapabilitiesResponseSchema, LiveQuerySchema, StreamQuerySchema, StreamUpdatesQuerySchema, StreamAnchorQuerySchema, StreamAnchorResponseSchema, ChairCommandRequestSchema, ChairCommandResponseSchema, ControllerAssignmentsResponseSchema, ControllerTransitionResponseSchema, DocumentContributionListSchema, ParticipationWindowsResponseSchema, DelegateParamsSchema, DocumentIdParamsSchema, DocumentRevisionParamsSchema, DocumentsListResponseSchema, ErrorResponseSchema, MotionIdParamsSchema, MotionsListResponseSchema, PositionPaperResponseSchema, PositionPaperRevisionResultSchema, RunControlViewSchema, SessionIdParamsSchema, StreamSnapshotResponseSchema, StreamUpdatesResponseSchema, SubstreamActionBodySchema, SubstreamLobbyResponseSchema, SubstreamMessagesQuerySchema, SubstreamMessagesResponseSchema, SubstreamRoomParamsSchema, SubstreamRoomResponseSchema, SubstreamSubmissionBodySchema, SubmissionResultResponseSchema, type ChairCommandRequest, type RoomTurnSubmissionToolArgs } from '../../../../packages/contracts/src/index.js';
import type { RouteContext } from './context.js';
import { NotFoundError, toHttpError } from '../../../../packages/application/src/errors.js';

export function registerV2Routes(server: FastifyInstance, app: HarnessApplication, ctx: RouteContext) {
  const { idempotencyKey, guardOperator, guardAuthenticated, guardPublicRecord, principalFrom, live, substreams, representedDelegate, substreamCommand, IdParamsSchema, ControlActionSchema, ActivityParamsSchema, StepParamsSchema } = ctx;

  // §corrective F2: full-state snapshot with STABLE keyset pagination.
  // `before`/`after` are opaque moment cursors (never numeric offsets — the
  // live tail grows while older pages are retained, and offsets would shift
  // underneath loaded pages). `limit` caps the page (default 100, max 200).
  server.get('/api/v2/runs/:runId/stream',{schema:{params:IdParamsSchema,querystring:StreamQuerySchema,response:{200:StreamSnapshotResponseSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request)=>{const runId=(request.params as {runId:string}).runId;
    // §post-remediation Revision A: public_record-class — non-operator
    // principals (including anonymous spectators) read the committee-public
    // projection; the operator console keeps the full record.
    const principal=guardPublicRecord(request);
    const audience: 'operator_audit' | 'committee_public_record' = principal.kind==='operator'?'operator_audit':'committee_public_record';
    const query=request.query as {before?:string;after?:string;limit?:string};const limit=Math.min(200,Math.max(1,Number(query.limit??100)));if(query.before!==undefined)return app.streamSnapshot(runId,{limit,before:decodeMomentCursor(query.before)},audience);if(query.after!==undefined)return app.streamSnapshot(runId,{limit,after:decodeMomentCursor(query.after)},audience);return app.streamSnapshot(runId,{limit},audience);});
  // §revision 2.0 D: direct historical navigation — resolve a committed
  // step to its first stream moment (persisted lookup, no page walking).
  // Operator-only: the web rewind picker's deep-history path.
  server.get('/api/v2/runs/:runId/stream-anchor',{schema:{params:IdParamsSchema,querystring:StreamAnchorQuerySchema,response:{200:StreamAnchorResponseSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.streamAnchor(runId,Number((request.query as {stepSeq:string}).stepSeq));});
  // §Phase-2: generic motion views — typed payloads, not database rows.
  // §post-remediation Revision A: motions are committee-public procedural
  // facts (proposer, type, payload, ruling) — public_record-class.
  server.get('/api/v2/runs/:runId/motions',{schema:{params:IdParamsSchema,response:{200:MotionsListResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request)=>{const runId=(request.params as {runId:string}).runId;guardPublicRecord(request);return app.store.listMotions(runId);});
  server.get('/api/v2/runs/:runId/motions/:motionId',{schema:{params:MotionIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request)=>{const params=request.params as {runId:string;motionId:string};guardPublicRecord(request);const motion=app.store.get(params.runId,params.motionId);if(!motion)throw new NotFoundError(`Motion ${params.motionId} not found`);return motion;});
  // §Phase-3: committee document reads — the public-record class serves
  // public-scope documents only (committee_public_record projection);
  // private/committee scope is operator-audit only.
  server.get('/api/v2/runs/:runId/documents',{schema:{params:IdParamsSchema,response:{200:DocumentsListResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request)=>{const runId=(request.params as {runId:string}).runId;const principal=guardPublicRecord(request);return app.listDocuments(runId,principal.kind==='operator'?'operator_audit':'committee_public_record');});
  server.get('/api/v2/runs/:runId/documents/:documentId',{schema:{params:DocumentIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request)=>{const params=request.params as {runId:string;documentId:string};const principal=guardPublicRecord(request);const document=app.getDocument(params.runId,params.documentId,principal.kind==='operator'?'operator_audit':'committee_public_record');if(!document)throw new NotFoundError(`Document ${params.documentId} not found`);return document;});
  server.get('/api/v2/runs/:runId/documents/:documentId/revisions',{schema:{params:DocumentIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request)=>{const params=request.params as {runId:string;documentId:string};const principal=guardPublicRecord(request);return app.listDocumentRevisions(params.runId,params.documentId,principal.kind==='operator'?'operator_audit':'committee_public_record');});
  server.get('/api/v2/runs/:runId/documents/:documentId/revisions/:revision',{schema:{params:DocumentRevisionParamsSchema,response:{403:ErrorResponseSchema}}},async(request)=>{const params=request.params as {runId:string;documentId:string;revision:number};const principal=guardPublicRecord(request);const revision=app.getDocumentRevision(params.runId,params.documentId,params.revision,principal.kind==='operator'?'operator_audit':'committee_public_record');if(!revision)throw new NotFoundError(`Revision ${params.revision} not found`);return revision;});
  server.get('/api/v2/runs/:runId/documents/:documentId/contributions',{schema:{params:DocumentIdParamsSchema,response:{200:DocumentContributionListSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const params=request.params as {runId:string;documentId:string};if(!guardOperator(request,reply,params.runId))return;return app.documentContributions(params.runId,params.documentId);});
  // §Phase-6: draft-resolution presentation reads — the question lifecycle
  // for one presentation session, and the presentation history for a
  // document (operator console surface).
  server.get('/api/v2/runs/:runId/sessions/:sessionId/questions',{schema:{params:SessionIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const params=request.params as {runId:string;sessionId:string};if(!guardOperator(request,reply,params.runId))return;return app.store.draftQuestionRows(params.runId,params.sessionId);});
  server.get('/api/v2/runs/:runId/documents/:documentId/presentations',{schema:{params:DocumentIdParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const params=request.params as {runId:string;documentId:string};if(!guardOperator(request,reply,params.runId))return;return app.presentationHistory(params.runId,params.documentId,'operator_audit');});
  // §10.2: incremental updates paged by runtime-event sequence — the only
  // incremental cursor. Never mixes materialized-row state with the cursor.
  server.get('/api/v2/runs/:runId/stream-updates',{schema:{params:IdParamsSchema,querystring:StreamUpdatesQuerySchema,response:{200:StreamUpdatesResponseSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request)=>{const runId=(request.params as {runId:string}).runId;
    // §post-remediation Revision A: public_record-class like the snapshot
    // and the SSE edge — non-operator principals see the committee-public
    // projection.
    const principal=guardPublicRecord(request);
    const audience: 'operator_audit' | 'committee_public_record' = principal.kind==='operator'?'operator_audit':'committee_public_record';
    const query=request.query as {after?:string;limit?:string};const after=query.after!==undefined&&Number.isFinite(Number(query.after))?Math.max(0,Number(query.after)):0;const limit=Math.min(200,Math.max(1,Number(query.limit??100)));return app.streamUpdates(runId,after,limit,audience);});
  server.get('/api/v2/runs/:runId/live',{schema:{params:IdParamsSchema,querystring:LiveQuerySchema}},live);
  // §post-remediation Revision A: committee-public run metadata — the
  // subset that needs no operator/private authorization. The full run view
  // (which carries provider configuration) stays operator-only.
  server.get('/api/v2/runs/:runId/public-record',{schema:{params:IdParamsSchema,response:{200:{type:'object',properties:{id:{type:'string'},status:{type:'string'},phase:{type:'string'},stepSeq:{type:'integer'},createdAt:{type:'string'},updatedAt:{type:'string'}},required:['id','status','phase','stepSeq','createdAt','updatedAt'],additionalProperties:false},403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request)=>{const runId=(request.params as {runId:string}).runId;guardPublicRecord(request);const run=app.getRun(runId);return {id:run.id,status:run.status,phase:run.phase,stepSeq:run.stepSeq,createdAt:run.createdAt,updatedAt:run.updatedAt};});
  server.get('/api/v2/runs/:runId/activities/:activityId',{schema:{params:ActivityParamsSchema,response:{403:ErrorResponseSchema}}},async(request, reply)=>{const params=request.params as {runId:string;activityId:string};if(!guardOperator(request,reply,params.runId))return;return app.activityDetail(params.runId,params.activityId);});
  server.get('/api/v2/runs/:runId/activities/:activityId/trace',{schema:{params:ActivityParamsSchema,response:{403:ErrorResponseSchema}}},async(request, reply)=>{const params=request.params as {runId:string;activityId:string};if(!guardOperator(request,reply,params.runId))return;return app.activityTrace(params.runId,params.activityId);});
  server.get('/api/v2/runs/:runId/steps/:stepId',{schema:{params:StepParamsSchema,response:{403:ErrorResponseSchema}}},async(request, reply)=>{const params=request.params as {runId:string;stepId:string};if(!guardOperator(request,reply,params.runId))return;return app.stepDetail(params.runId,params.stepId);});
  server.get('/api/v2/runs/:runId/control',{schema:{params:IdParamsSchema,response:{200:RunControlViewSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.controlView(runId);});
  // §Phase-7: procedural Chair control — a SEPARATE command type and
  // endpoint from execution control. Capabilities are server-computed;
  // the frontend never infers eligibility. §remediation 4.2: BOTH routes
  // require an authenticated operator principal; the POST gate runs before
  // idempotency reservation, validation, or any store insert.
  server.get('/api/v2/runs/:runId/chair-capabilities',{schema:{params:IdParamsSchema,response:{200:ChairCapabilitiesResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.chairCapabilities(runId);});
  server.post('/api/v2/runs/:runId/chair-commands',{schema:{params:IdParamsSchema,body:ChairCommandRequestSchema,response:{200:ChairCommandResponseSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema,409:ErrorResponseSchema,500:ErrorResponseSchema}}},async(request,reply)=>{
    const runId=(request.params as {runId:string}).runId;
    if(!guardOperator(request,reply,runId))return;
    const key=idempotencyKey(request,reply);if(!key)return;
    try{return app.submitChairCommand(runId,key,request.body as ChairCommandRequest);}
    catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}
  });
  // §Phase-7 controller-neutral delegate surface: assignments, durable
  // opportunities, submissions, direct notes. Private data is never served
  // to public viewers.
  server.get('/api/v2/runs/:runId/controllers',{schema:{params:IdParamsSchema,response:{200:ControllerAssignmentsResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.listControllerAssignments(runId);});
  // §corrective S7 (§9.2): POST /controllers was REMOVED — all controller
  // writes flow through the transition route below (POST
  // /runs/:runId/delegates/:delegateId/controller with expectedStepSeq).
  // §audit CTRL-01 (§11): atomic controller transition (current assignment is
  // ended, the new one inserted, exactly-one-effective invariant). The
  // expectedStepSeq guard rejects stale transitions.
  server.post('/api/v2/runs/:runId/delegates/:delegateId/controller',{schema:{params:{type:'object',properties:{runId:{type:'string'},delegateId:{type:'string'}},required:['runId','delegateId'],additionalProperties:false},body:{type:'object',properties:{controllerType:{enum:['agent','human','assisted']},principalId:{type:'string'},expectedStepSeq:{type:'number'}},required:['controllerType','expectedStepSeq'],additionalProperties:false},response:{200:ControllerTransitionResponseSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string;delegateId:string};
    if(!guardOperator(request,reply,params.runId))return;
    const body=request.body as {controllerType:'agent'|'human'|'assisted';principalId?:string;expectedStepSeq:number};
    try{
      const assignment=app.changeDelegateController(params.runId,params.delegateId,body.controllerType,body.expectedStepSeq,body.principalId);
      return {changed:assignment!==null,assignment};
    }
    catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}
  });
  server.get('/api/v2/runs/:runId/opportunities',{schema:{params:IdParamsSchema,response:{200:ParticipationWindowsResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.listParticipationWindows(runId);});
  server.post('/api/v2/runs/:runId/opportunities/:opportunityId/submissions',{schema:{params:{type:'object',properties:{runId:{type:'string'},opportunityId:{type:'string'}},required:['runId','opportunityId'],additionalProperties:false},body:{type:'object',properties:{delegateId:{type:'string'},actionType:{type:'string'},payload:{type:'object'},expectedStepSeq:{type:'number'},expectedPhase:{type:'string'},expectedSessionId:{type:['string','null']},expectedOpportunityRevision:{type:'number'},expectedContextVersion:{type:'number'}},required:['delegateId','actionType','payload','expectedStepSeq','expectedPhase','expectedOpportunityRevision','expectedContextVersion'],additionalProperties:false},response:{200:SubmissionResultResponseSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>{
    const key=idempotencyKey(request,reply);if(!key)return;
    const params=request.params as {runId:string;opportunityId:string};
    const body=request.body as {delegateId:string;actionType:string;payload:Record<string,unknown>;expectedStepSeq:number;expectedPhase:string;expectedSessionId?:string|null;expectedOpportunityRevision:number;expectedContextVersion:number};
    // §remediation 6: identity is server-derived. A delegate principal needs
    // a submit_action grant; the operator impersonates explicitly through
    // the active assignment (recorded as the authorizing principal).
    const principal=principalFrom(request);
    if(principal===null||principal.kind!=='operator')requireDelegateGrant(principal,params.runId,body.delegateId,'submit_action');
    try{
      const actor=app.delegateActorFor(params.runId,body.delegateId,principal?.principalId??null);
      const submitted=app.submitDelegateAction(params.runId,actor,{opportunityId:params.opportunityId,delegateId:body.delegateId,actionType:body.actionType,payload:body.payload,expectedStepSeq:body.expectedStepSeq,expectedPhase:body.expectedPhase,expectedSessionId:body.expectedSessionId??null,expectedOpportunityRevision:body.expectedOpportunityRevision,expectedContextVersion:body.expectedContextVersion,commandId:key});
      // §Phase E (§29.4): a VALIDATED submission is the deferred-wake trigger
      // for a run paused on a participation window. continue_deferred starts
      // execution (preserving mode/budget) ONLY when every required response
      // is present — never a premature wake on partial responses, and never
      // on a stopped run. Unlike the old §7.5 resume call, this actually
      // transitions the run to running (resume converged to paused).
      if(submitted.status==='validated')app.continueDeferred(params.runId);
      return submitted;
    }
    catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}
  });
  server.get('/api/v2/runs/:runId/submissions',{schema:{params:IdParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;return app.listDelegateSubmissions(runId);});
  server.get('/api/v2/runs/:runId/notes',{schema:{params:IdParamsSchema,querystring:{type:'object',properties:{delegateId:{type:'string'},otherDelegateId:{type:'string'},activityId:{type:'string'}},additionalProperties:false},response:{403:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;const query=request.query as {delegateId?:string;otherDelegateId?:string;activityId?:string};let rows=app.listDirectNotes(runId);if(query.delegateId)rows=rows.filter((row)=>String(row.sender_delegate_id)===query.delegateId||String(row.recipient_json).includes(`"${query.delegateId}"`));if(query.otherDelegateId)rows=rows.filter((row)=>String(row.sender_delegate_id)===query.otherDelegateId||String(row.recipient_json).includes(`"${query.otherDelegateId}"`));if(query.activityId)rows=rows.filter((row)=>String(row.context_id)===query.activityId);return rows;});
  server.post('/api/v2/runs/:runId/notes',{schema:{params:IdParamsSchema,body:{type:'object',properties:{senderDelegateId:{type:'string'},recipientKind:{enum:['delegate','group','chair','all']},recipientJson:{type:'string'},subject:{type:'string'},text:{type:'string'},contextKind:{type:'string'},contextId:{type:['string','null']}},required:['senderDelegateId','recipientKind','recipientJson','text'],additionalProperties:false},response:{400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{
    const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;
    try{return app.sendDirectNote(runId,request.body as Parameters<typeof app.sendDirectNote>[1]);}
    catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}
  });
  server.get('/api/v2/runs/:runId/guidance',{schema:{params:IdParamsSchema,response:{403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{
    const runId=(request.params as {runId:string}).runId;if(!guardOperator(request,reply,runId))return;
    return app.listOperatorGuidance(runId);
  });
  server.post('/api/v2/runs/:runId/delegates/:delegateId/guidance',{schema:{params:DelegateParamsSchema,body:{type:'object',properties:{text:{type:'string',minLength:1,maxLength:4000}},required:['text'],additionalProperties:false},response:{400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string;delegateId:string};if(!guardOperator(request,reply,params.runId))return;
    const key=idempotencyKey(request,reply);if(!key)return;
    try{return app.sendOperatorGuidance(params.runId,params.delegateId,(request.body as {text:string}).text,key);}
    catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}
  });
  // §Phase-7 position-paper workflow (Phase 3 substrate; private).
  server.get('/api/v2/runs/:runId/delegates/:delegateId/position-paper',{schema:{params:DelegateParamsSchema,response:{200:PositionPaperResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string;delegateId:string};if(!guardOperator(request,reply,params.runId))return;
    const paper=app.positionPaper(params.runId,params.delegateId);
    if(!paper)return reply.code(404).send({error:{code:'not_found',message:'No position paper for this delegate.',request_id:request.id,details:{}}});
    return paper;
  });
  server.post('/api/v2/runs/:runId/delegates/:delegateId/position-paper/revisions',{schema:{params:DelegateParamsSchema,body:{type:'object',properties:{title:{type:'string'},topic:{type:'string'},clauses:{type:'array',items:{type:'object',properties:{section:{enum:['preambulatory','operative']},text:{type:'string'}},required:['section','text'],additionalProperties:false}}},required:['title','topic','clauses'],additionalProperties:false},response:{200:PositionPaperRevisionResultSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string;delegateId:string};if(!guardOperator(request,reply,params.runId))return;
    try{return app.revisePositionPaper(params.runId,params.delegateId,request.body as {title:string;topic:string;clauses:Array<{section:'preambulatory'|'operative';text:string}>});}
    catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}
  });
  server.post('/api/v2/runs/:runId/delegates/:delegateId/position-paper/submit',{schema:{params:DelegateParamsSchema,response:{400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string;delegateId:string};if(!guardOperator(request,reply,params.runId))return;
    try{app.submitPositionPaper(params.runId,params.delegateId);return {submitted:true};}
    catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}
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
    } catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}
  });
  // §Phase-4/§C: substream reads are delegate-class — an authenticated
  // operator (full audit) or a delegate principal (delegate_private
  // projection). Anonymous requests are rejected; there is no public lobby.
  server.get('/api/v2/runs/:runId/substreams',{schema:{params:IdParamsSchema,response:{200:SubstreamLobbyResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const runId=(request.params as {runId:string}).runId;if(!guardAuthenticated(request,reply))return;const audience=principalFrom(request)?.kind==='operator'?'operator_audit':'delegate_private';return substreams.listSubstreams(runId,audience);});
  server.get('/api/v2/runs/:runId/substreams/:roomId',{schema:{params:SubstreamRoomParamsSchema,response:{200:SubstreamRoomResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const params=request.params as {runId:string;roomId:string};if(!guardAuthenticated(request,reply))return;const audience=principalFrom(request)?.kind==='operator'?'operator_audit':'delegate_private';return substreams.getSubstream(params.runId,params.roomId,audience,representedDelegate(request,params.runId));});
  server.get('/api/v2/runs/:runId/substreams/:roomId/messages',{schema:{params:SubstreamRoomParamsSchema,querystring:SubstreamMessagesQuerySchema,response:{200:SubstreamMessagesResponseSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const params=request.params as {runId:string;roomId:string};if(!guardAuthenticated(request,reply))return;const audience=principalFrom(request)?.kind==='operator'?'operator_audit':'delegate_private';const query=request.query as {before?:string;after?:string;limit?:string};const parseSeq=(value:string|undefined):number|undefined=>value!==undefined&&Number.isFinite(Number(value))?Math.max(0,Number(value)):undefined;const limit=query.limit!==undefined&&Number.isFinite(Number(query.limit))?Number(query.limit):100;const options:{before?:number;after?:number;limit?:number}={limit};const before=parseSeq(query.before);const after=parseSeq(query.after);if(before!==undefined)options.before=before;if(after!==undefined)options.after=after;return substreams.listMessagesPage(params.runId,params.roomId,audience,representedDelegate(request,params.runId),options);});
  server.get('/api/v2/runs/:runId/substreams/:roomId/members',{schema:{params:SubstreamRoomParamsSchema,response:{403:ErrorResponseSchema}}},async(request,reply)=>{const params=request.params as {runId:string;roomId:string};if(!guardAuthenticated(request,reply))return;const audience=principalFrom(request)?.kind==='operator'?'operator_audit':'delegate_private';return substreams.listMembers(params.runId,params.roomId,audience,representedDelegate(request,params.runId));});
  server.post('/api/v2/runs/:runId/substreams/:roomId/actions',{schema:{params:SubstreamRoomParamsSchema,body:SubstreamActionBodySchema,response:{400:ErrorResponseSchema,403:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string;roomId:string};
    if(!guardAuthenticated(request,reply))return;
    const delegateId=representedDelegate(request,params.runId);
    if(delegateId===undefined)return reply.code(400).send({error:{code:'invalid_request',message:'Provide an X-MUN-Delegate header naming the acting delegate.',request_id:request.id,details:{}}});
    requireDelegateGrant(principalFrom(request),params.runId,delegateId,'submit_action');
    const body=request.body as {expected_parent_session_id:string;expected_cycle:number;action:SubstreamAction};
    return substreamCommand(request,reply,params.runId,params.roomId,delegateId,'substream_action',body,()=>substreams.applyAction(params.runId,params.roomId,delegateId,{expectedParentSessionId:body.expected_parent_session_id,expectedCycle:body.expected_cycle,action:body.action}));
  });
  server.post('/api/v2/runs/:runId/substreams/:roomId/submissions',{schema:{params:SubstreamRoomParamsSchema,body:SubstreamSubmissionBodySchema,response:{400:ErrorResponseSchema,403:ErrorResponseSchema,409:ErrorResponseSchema}}},async(request,reply)=>{
    const params=request.params as {runId:string;roomId:string};
    if(!guardAuthenticated(request,reply))return;
    const delegateId=representedDelegate(request,params.runId);
    if(delegateId===undefined)return reply.code(400).send({error:{code:'invalid_request',message:'Provide an X-MUN-Delegate header naming the acting delegate.',request_id:request.id,details:{}}});
    requireDelegateGrant(principalFrom(request),params.runId,delegateId,'submit_action');
    const body=request.body as {expected_parent_session_id:string;expected_cycle:number;expected_room_seq:number;submission:RoomTurnSubmissionToolArgs};
    return substreamCommand(request,reply,params.runId,params.roomId,delegateId,'substream_submission',body,()=>substreams.submitTurn(params.runId,params.roomId,delegateId,{expectedParentSessionId:body.expected_parent_session_id,expectedCycle:body.expected_cycle,expectedRoomSeq:body.expected_room_seq,submission:body.submission}));
  });
}
