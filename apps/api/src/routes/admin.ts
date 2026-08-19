import type { FastifyInstance } from 'fastify';
import type { HarnessApplication } from '../../../../packages/application/src/index.js';
import { DocumentTemplateListSchema, DocumentTemplateMutationSchema, DocumentTemplateViewSchema, ErrorResponseSchema, ProviderParamsSchema, ProviderProbeSchema, RuntimeSettingsSchema, SettingsValueMutationSchema, type DocumentTemplateMutation } from '../../../../packages/contracts/src/index.js';
import type { RouteContext } from './context.js';
import type { ScenarioEditorDraft } from '../../../../packages/scenario/src/index.js';
import { toHttpError } from '../../../../packages/application/src/errors.js';

export function registerAdminRoutes(server: FastifyInstance, app: HarnessApplication, ctx: RouteContext) {
  const { guardOperatorGlobal } = ctx;

  server.get('/health',{config:{securityClass:'public'},schema:{response:{200:{type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false}}}},async()=>({ok:true}));
  server.get('/api/v1/settings',{config:{securityClass:'operator'},schema:{response:{200:RuntimeSettingsSchema,403:ErrorResponseSchema}}},async(request,reply)=>{return app.runtimeSettings();});
  // §settings (first-class): generic value routes — §13: these are the
  // ONLY settings routes; the dedicated provider/web-search credential
  // routes are retired with their tables (the keys live in settings_store). A new config item is a
  // registered SettingManifest — nothing else changes. Secrets are never
  // echoed by any response.
  server.put('/api/v1/settings/values/:settingId',{config:{securityClass:'operator'},schema:{body:SettingsValueMutationSchema,response:{200:{type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false},400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{try{app.setSettingValue((request.params as {settingId:string}).settingId,(request.body as {value:string}).value);return {ok:true};}catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}});
  server.delete('/api/v1/settings/values/:settingId',{config:{securityClass:'operator'},schema:{response:{400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{app.clearSettingValue((request.params as {settingId:string}).settingId);reply.raw.statusCode=204;return reply.send();});
  server.get('/api/v1/extensions/catalog',{config:{securityClass:'operator'}},async(request,reply)=>{return app.extensionCatalog();});
  server.get('/api/v1/scenarios',{config:{securityClass:'operator'},schema:{response:{403:ErrorResponseSchema}}},async(request,reply)=>{return app.listScenarios();});
  server.get('/api/v1/scenarios/:scenarioId',{config:{securityClass:'operator'}},async(request,reply)=>{return app.getScenarioDraft((request.params as {scenarioId:string}).scenarioId);});
  server.post('/api/v1/scenarios',{config:{securityClass:'operator'}},async(request,reply)=>{return reply.code(201).send(app.saveScenarioDraft(request.body as ScenarioEditorDraft,'create'));});
  server.put('/api/v1/scenarios/:scenarioId',{config:{securityClass:'operator'}},async(request,reply)=>{const scenarioId=(request.params as {scenarioId:string}).scenarioId;const body=request.body as ScenarioEditorDraft;if(body.id!==scenarioId)return reply.code(400).send({error:{code:'scenario_id_mismatch',message:'The scenario ID does not match the route.',request_id:request.id,details:{}}});return app.saveScenarioDraft(body,'update');});
  // §14.4: probes do not require an Idempotency-Key — repeated probes with
  // the same configuration are inherently idempotent via the config-hash
  // capability cache (provider_capability_probes).
  server.post('/api/v1/provider-probe',{config:{securityClass:'operator'},schema:{body:ProviderProbeSchema,response:{200:{type:'object',additionalProperties:true},400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{return app.probeProvider(request.body as {id?:string;mode?:'mock'|'provider';mockProfile?:'happy_path'|'no_action'|'fault_injection';endpoint?:string;credentialSource?:'opencode_go'|'none'|'explicit_dev';apiKey?:string;model?:string;reasoningEffort?:string});});
  server.post('/api/v1/providers/:providerId/probes',{config:{securityClass:'operator'},schema:{params:ProviderParamsSchema,body:ProviderProbeSchema,response:{200:{type:'object',additionalProperties:true},403:ErrorResponseSchema}}},async(request,reply)=>{return app.probeProvider({...(request.body as {mode?:'mock'|'provider';mockProfile?:'happy_path'|'no_action'|'fault_injection';endpoint?:string;credentialSource?:'opencode_go'|'none'|'explicit_dev';apiKey?:string;model?:string;reasoningEffort?:string}),id:(request.params as {providerId:string}).providerId});});
  server.get('/api/v1/providers/:providerId/reasoning-efforts',{config:{securityClass:'operator'},schema:{params:ProviderParamsSchema,querystring:{type:'object',properties:{endpoint:{type:'string',maxLength:2048},model:{type:'string',maxLength:256}},additionalProperties:false},response:{200:{type:'object',properties:{reasoningEfforts:{type:'array',items:{type:'string'}}},required:['reasoningEfforts'],additionalProperties:false},403:ErrorResponseSchema}}},async(request,reply)=>{
    const providerId=(request.params as {providerId:string}).providerId;
    const query=request.query as {endpoint?:string;model?:string} | undefined;
    const reasoningEfforts=await app.listProviderReasoningEfforts({id:providerId,...(query?.endpoint?{endpoint:query.endpoint}:{}),...(query?.model?{model:query.model}:{})});
    return {reasoningEfforts};
  });
  server.get('/api/v1/providers/:providerId/models',{config:{securityClass:'operator'},schema:{params:ProviderParamsSchema,querystring:{type:'object',properties:{endpoint:{type:'string',maxLength:2048}},additionalProperties:false},response:{200:{type:'object',properties:{models:{type:'array',items:{type:'string'}}},required:['models'],additionalProperties:false},403:ErrorResponseSchema}}},async(request,reply)=>{
    const providerId=(request.params as {providerId:string}).providerId;
    const query=request.query as {endpoint?:string} | undefined;
    const models=await app.listProviderModels({id:providerId,...(query?.endpoint?{endpoint:query.endpoint}:{})});
    return {models};
  });
  server.get('/api/v1/providers/:providerId/connection',{config:{securityClass:'operator'},schema:{params:ProviderParamsSchema,querystring:{type:'object',properties:{endpoint:{type:'string',maxLength:2048},model:{type:'string',maxLength:256}},additionalProperties:false},response:{200:{type:'object',properties:{connected:{type:'boolean'},endpoint:{type:'string'},models:{type:'array',items:{type:'string'}},reasoningEfforts:{type:'array',items:{type:'string'}},error:{type:'string'}},required:['connected','endpoint','models','reasoningEfforts'],additionalProperties:false},403:ErrorResponseSchema}}},async(request,reply)=>{
    const providerId=(request.params as {providerId:string}).providerId;
    const query=request.query as {endpoint?:string;model?:string} | undefined;
    const result=await app.testProviderConnection({id:providerId,...(query?.endpoint?{endpoint:query.endpoint}:{}),...(query?.model?{model:query.model}:{})});
    return result;
  });
  server.get('/api/v1/providers/probes',{config:{securityClass:'operator'},schema:{response:{200:{type:'array'},403:ErrorResponseSchema}}},async(request,reply)=>{return app.listProviderProbes();});
  const TemplateIdParamsSchema={type:'object',properties:{templateId:{type:'string'}},required:['templateId'],additionalProperties:false};
  server.get('/api/v1/document-templates',{config:{securityClass:'operator'},schema:{response:{200:DocumentTemplateListSchema,403:ErrorResponseSchema}}},async(request,reply)=>{return app.listDocumentTemplates();});
  server.get('/api/v1/document-templates/:templateId',{config:{securityClass:'operator'},schema:{params:TemplateIdParamsSchema,response:{200:DocumentTemplateViewSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const item=app.getDocumentTemplate((request.params as {templateId:string}).templateId);if(!item)return reply.code(404).send({error:{code:'not_found',message:'Document template not found.',request_id:request.id,details:{}}});return item;});
  server.post('/api/v1/document-templates',{config:{securityClass:'operator'},schema:{body:DocumentTemplateMutationSchema,response:{201:DocumentTemplateViewSchema,400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{try{return reply.code(201).send(app.createDocumentTemplate(request.body as DocumentTemplateMutation));}catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}});
  server.put('/api/v1/document-templates/:templateId',{config:{securityClass:'operator'},schema:{params:TemplateIdParamsSchema,body:DocumentTemplateMutationSchema,response:{200:DocumentTemplateViewSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{try{return app.updateDocumentTemplate((request.params as {templateId:string}).templateId,request.body as DocumentTemplateMutation);}catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}});
  server.delete('/api/v1/document-templates/:templateId',{config:{securityClass:'operator'},schema:{params:TemplateIdParamsSchema,response:{400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{try{app.deleteDocumentTemplate((request.params as {templateId:string}).templateId);reply.raw.statusCode=204;return reply.send();}catch(error){const view=toHttpError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}});
}
