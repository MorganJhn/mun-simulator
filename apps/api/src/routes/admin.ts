import type { FastifyInstance } from 'fastify';
import type { HarnessApplication } from '../../../../packages/application/src/index.js';
import { ErrorResponseSchema, ProviderParamsSchema, ProviderProbeSchema, RuntimeSettingsSchema } from '../../../../packages/contracts/src/index.js';
import type { RouteContext } from './context.js';

export function registerAdminRoutes(server: FastifyInstance, app: HarnessApplication, ctx: RouteContext) {
  const { guardOperatorGlobal } = ctx;

  server.get('/health',{schema:{response:{200:{type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false}}}},async()=>({ok:true}));
  server.get('/api/v1/settings',{schema:{response:{200:RuntimeSettingsSchema}}},async()=>app.runtimeSettings());
  server.get('/api/v1/scenarios',async()=>app.listScenarios());
  // §14.4: probes do not require an Idempotency-Key — repeated probes with
  // the same configuration are inherently idempotent via the config-hash
  // capability cache (provider_capability_probes).
  server.post('/api/v1/provider-probe',{schema:{body:ProviderProbeSchema,response:{200:{type:'object',additionalProperties:true},400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return app.probeProvider(request.body as {mode?:'mock'|'provider';mockProfile?:'happy_path'|'no_action'|'fault_injection';endpoint?:string;credentialSource?:'opencode_go'|'none'|'explicit_dev';apiKey?:string;model?:string;reasoningEffort?:string});});
  server.post('/api/v1/providers/:providerId/probes',{schema:{params:ProviderParamsSchema,body:ProviderProbeSchema,response:{200:{type:'object',additionalProperties:true},403:ErrorResponseSchema}}},async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return app.probeProvider(request.body as {mode?:'mock'|'provider';mockProfile?:'happy_path'|'no_action'|'fault_injection';endpoint?:string;credentialSource?:'opencode_go'|'none'|'explicit_dev';apiKey?:string;model?:string;reasoningEffort?:string});});
  server.get('/api/v1/providers/probes',{schema:{response:{200:{type:'array'},403:ErrorResponseSchema}}},async(request,reply)=>{if(!guardOperatorGlobal(request,reply))return;return app.listProviderProbes();});
}
