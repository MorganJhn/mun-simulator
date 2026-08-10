import type { FastifyInstance } from 'fastify';
import type { HarnessApplication } from '../../../../packages/application/src/index.js';
import { ErrorResponseSchema, ProviderParamsSchema, ProviderProbeSchema, RuntimeSettingsSchema } from '../../../../packages/contracts/src/index.js';
import type { RouteContext } from './context.js';
import type { ScenarioEditorDraft } from '../../../../packages/scenario/src/index.js';

export function registerAdminRoutes(server: FastifyInstance, app: HarnessApplication, ctx: RouteContext) {
  const { guardOperatorGlobal } = ctx;

  server.get('/health',{schema:{response:{200:{type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false}}}},async()=>({ok:true}));
  server.get('/api/v1/settings',{schema:{response:{200:RuntimeSettingsSchema,403:ErrorResponseSchema}}},async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return app.runtimeSettings();});
  server.get('/api/v1/scenarios',{schema:{response:{403:ErrorResponseSchema}}},async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return app.listScenarios();});
  server.get('/api/v1/scenarios/:scenarioId',async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return app.getScenarioDraft((request.params as {scenarioId:string}).scenarioId);});
  server.post('/api/v1/scenarios',async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return reply.code(201).send(app.saveScenarioDraft(request.body as ScenarioEditorDraft,'create'));});
  server.put('/api/v1/scenarios/:scenarioId',async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;const scenarioId=(request.params as {scenarioId:string}).scenarioId;const body=request.body as ScenarioEditorDraft;if(body.id!==scenarioId)return reply.code(400).send({error:{code:'scenario_id_mismatch',message:'The scenario ID does not match the route.',request_id:request.id,details:{}}});return app.saveScenarioDraft(body,'update');});
  // §14.4: probes do not require an Idempotency-Key — repeated probes with
  // the same configuration are inherently idempotent via the config-hash
  // capability cache (provider_capability_probes).
  server.post('/api/v1/provider-probe',{schema:{body:ProviderProbeSchema,response:{200:{type:'object',additionalProperties:true},400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return app.probeProvider(request.body as {mode?:'mock'|'provider';mockProfile?:'happy_path'|'no_action'|'fault_injection';endpoint?:string;credentialSource?:'opencode_go'|'none'|'explicit_dev';apiKey?:string;model?:string;reasoningEffort?:string});});
  server.post('/api/v1/providers/:providerId/probes',{schema:{params:ProviderParamsSchema,body:ProviderProbeSchema,response:{200:{type:'object',additionalProperties:true},403:ErrorResponseSchema}}},async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return app.probeProvider(request.body as {mode?:'mock'|'provider';mockProfile?:'happy_path'|'no_action'|'fault_injection';endpoint?:string;credentialSource?:'opencode_go'|'none'|'explicit_dev';apiKey?:string;model?:string;reasoningEffort?:string});});
  server.get('/api/v1/providers/probes',{schema:{response:{200:{type:'array'},403:ErrorResponseSchema}}},async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return app.listProviderProbes();});
}
