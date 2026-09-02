import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { HarnessApplication } from '../../../../packages/application/src/index.js';
import type { ProviderModelSummary } from '../../../../packages/contracts/src/providers.js';
import {
  DocumentTemplateListSchema,
  DocumentTemplateMutationSchema,
  DocumentTemplateViewSchema,
  ErrorResponseSchema,
  ProviderParamsSchema,
  ProviderProbeSchema,
  RuntimeSettingsSchema,
  SettingsValueMutationSchema,
  type DocumentTemplateMutation,
  ProviderListSchema,
  ProviderSummarySchema,
  ProviderCredentialMutationSchema,
  CustomProviderMutationSchema,
  ProviderModelListSchema,
  ProviderModelSummarySchema,
  ProviderReasoningLevelsSchema,
  ProviderRefreshResultSchema,
  ProviderCapabilityProbeInputSchema,
  ProviderProbeResultSchema,
  ProviderModelParamsSchema,
  SourceSearchConfigViewSchema,
  SourceIndexStatusSchema,
} from '../../../../packages/contracts/src/index.js';
import { canonicalProviderId } from '../../../../packages/providers/src/pi/provider-policy.js';
import type { RouteContext } from './context.js';
import type { ScenarioEditorDraft } from '../../../../packages/scenario/src/index.js';
import { toHttpError } from '../../../../packages/application/src/errors.js';

function mapProviderError(error: unknown): { status: number; code: string; message: string; details: Record<string, unknown> } {
  const view = toHttpError(error);
  const maybe = error as Error & { code?: string; status?: number };
  const code = maybe.code ?? view.code;
  const message = maybe.message ?? view.message;
  // provider_configuration from PiProviderRuntime should be 404 if "not installed", otherwise 400
  if (code === 'provider_configuration' || code === 'configuration') {
    const msg = String(message);
    if (msg.includes('not installed') || msg.includes('not configured')) {
      return { status: 404, code: 'provider_not_found', message, details: {} };
    }
    return { status: 400, code, message, details: {} };
  }
  // toHttpError may have returned 500 for unknown code; preserve code but ensure sensible status
  if (view.status === 500 && (code === 'provider_configuration' || code === 'configuration')) {
    return { status: 400, code, message, details: {} };
  }
  return view;
}

// Shared helper for deterministic mock probe — deduplicates DeterministicMockAdapter branch
// used by both POST /providers/:providerId/probes (canonical) and POST /provider-probe (wrapper).
async function handleMockProbe(
  app: HarnessApplication,
  providerId: string,
  body: { mockProfile?: string; reasoningEffort?: string },
): Promise<Record<string, unknown>> {
  const mockProfile = (body.mockProfile as string) ?? 'happy_path';
  // dynamic import: DeterministicMockAdapter is test-only and not bundled statically — see ts-no-dynamic-import exception
  const { DeterministicMockAdapter } = await import('../../../../packages/providers/src/index.js');
  const adapter = new DeterministicMockAdapter(mockProfile as never);
  const capability = await adapter.probe({ reasoningEffort: (body.reasoningEffort as string) ?? 'high' } as never);
  try {
    const hash = `mock_${providerId}_${mockProfile}`;
    // HarnessApplication store is private — narrow via typed access for probe persistence
    const anyApp = app as unknown as { store?: { saveProviderProbe?: (id: string, pid: string, model: string, hash: string, origin: string, json: string, ts: string) => void } };
    const storeAny = anyApp.store;
    if (storeAny && typeof storeAny.saveProviderProbe === 'function') {
      storeAny.saveProviderProbe(`probe_${hash.slice(0, 20)}`, providerId, 'mock-model', hash, 'local', JSON.stringify(capability), new Date().toISOString());
    }
  } catch {}
  return capability as unknown as Record<string, unknown>;
}

// Strict mock input for canonical probe — additionalProperties:false, wired to contract style.
// Used as union with ProviderCapabilityProbeInputSchema so both shapes are validated at schema level
// without the previous additionalProperties:true loophole.
const MockProbeInputSchema = Type.Object(
  {
    mode: Type.Literal('mock'),
    mockProfile: Type.Optional(Type.Union([Type.Literal('happy_path'), Type.Literal('no_action'), Type.Literal('fault_injection')])),
    reasoningEffort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  },
  { additionalProperties: false },
);

const ProbeBodySchema = Type.Union([ProviderCapabilityProbeInputSchema, MockProbeInputSchema]);

export function registerAdminRoutes(server: FastifyInstance, app: HarnessApplication, ctx: RouteContext) {
  server.get('/health',{config:{securityClass:'public'},schema:{response:{200:{type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false}}}},async()=>({ok:true}));
  server.get('/api/v1/settings',{config:{securityClass:'operator'},schema:{response:{200:RuntimeSettingsSchema,403:ErrorResponseSchema}}},async(request,reply)=>{return app.runtimeSettings();});
  // §settings (first-class): generic value routes — §13: these are the
  // ONLY settings routes; the dedicated provider/web-search credential
  // routes are retired with their tables (the keys live in settings_store). A new config item is a
  // registered SettingManifest — nothing else changes. Secrets are never
  // echoed by any response.
  server.put('/api/v1/settings/values/:settingId',{config:{securityClass:'operator'},schema:{body:SettingsValueMutationSchema,response:{200:{type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false},400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{
    try{app.setSettingValue((request.params as {settingId:string}).settingId,(request.body as {value:string}).value);return {ok:true};}catch(error){const view=mapProviderError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}});
  server.delete('/api/v1/settings/values/:settingId',{config:{securityClass:'operator'},schema:{response:{400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{
    app.clearSettingValue((request.params as {settingId:string}).settingId);reply.raw.statusCode=204;return reply.send();});
  // §LLM monitor: one-click preset — persists canonical LLM judge defaults (mode llm, every 20% of budget, brief_nudge, default prompt).
  server.post('/api/v1/settings/monitor/apply-llm-defaults', { config:{securityClass:'operator'} }, async (request, reply) => {
    try {
      app.providerConfig.applyDefaultLlmMonitorConfig();
      return { ok: true, settings: app.runtimeSettings().settings };
    } catch (error) {
      const view = mapProviderError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }});
    }
  });
  server.get('/api/v1/extensions/catalog',{config:{securityClass:'operator'}},async(request,reply)=>{return app.extensionCatalog();});
  // source search preflight (Task 10)
  server.get('/api/v1/source-search/config', { config:{securityClass:'operator'}, schema:{ response:{ 200: SourceSearchConfigViewSchema, 403: ErrorResponseSchema } } }, async () => app.sourceSearchConfig());
  server.get('/api/v1/scenarios/:scenarioId/source-index', { config:{securityClass:'operator'}, schema:{ response:{ 200: SourceIndexStatusSchema, 403: ErrorResponseSchema, 404: ErrorResponseSchema } } }, async (request, reply) => {
    try { return app.sourceIndexStatus((request.params as { scenarioId: string }).scenarioId); } catch (error) { const view = toHttpError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }}); }
  });
  server.post('/api/v1/scenarios/:scenarioId/source-index', { config:{securityClass:'operator'}, schema:{ response:{ 202: SourceIndexStatusSchema, 403: ErrorResponseSchema, 404: ErrorResponseSchema } } }, async (request, reply) => {
    try { const status = app.scheduleSourceIndex((request.params as { scenarioId: string }).scenarioId); return reply.code(202).send(status); } catch (error) { const view = toHttpError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }}); }
  });
  server.get('/api/v1/scenarios',{config:{securityClass:'operator'},schema:{response:{403:ErrorResponseSchema}}},async(request,reply)=>{return app.listScenarios();});
  server.get('/api/v1/scenarios/:scenarioId',{config:{securityClass:'operator'}},async(request,reply)=>{return app.getScenarioDraft((request.params as {scenarioId:string}).scenarioId);});
  server.post('/api/v1/scenarios',{config:{securityClass:'operator'}},async(request,reply)=>{return reply.code(201).send(app.saveScenarioDraft(request.body as ScenarioEditorDraft,'create'));});
  server.put('/api/v1/scenarios/:scenarioId',{config:{securityClass:'operator'}},async(request,reply)=>{const scenarioId=(request.params as {scenarioId:string}).scenarioId;const body=request.body as ScenarioEditorDraft;if(body.id!==scenarioId)return reply.code(400).send({error:{code:'scenario_id_mismatch',message:'The scenario ID does not match the route.',request_id:request.id,details:{}}});return app.saveScenarioDraft(body,'update');});

  // --- Canonical Provider API (Task 8) ---

  // GET /api/v1/providers
  server.get('/api/v1/providers', { config:{securityClass:'operator'}, schema:{ response:{200:ProviderListSchema,403:ErrorResponseSchema}}}, async (request, reply) => {
    try {
      const providers = await app.providerConfig.listProviders();
      return { providers };
    } catch (error) {
      const view = mapProviderError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }});
    }
  });

  // PUT /api/v1/providers/:providerId/credential
  server.put('/api/v1/providers/:providerId/credential', { config:{securityClass:'operator'}, schema:{ params:ProviderParamsSchema, body:ProviderCredentialMutationSchema, response:{200:ProviderSummarySchema,400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}}, async (request, reply) => {
    try {
      const params = request.params as { providerId: string };
      const body = request.body as { apiKey: string };
      const summary = await app.providerConfig.putProviderCredential(params.providerId, body.apiKey);
      // §catalog: log models to catalog immediately on authentication (spec 2026-08-22)
      try {
        const canonical = canonicalProviderId(params.providerId);
        const models = await app.providerConfig.listProviderModels(canonical);
        if (models.length) app.catalog.upsert(canonical, models);
      } catch {}
      return summary;
    } catch (error) {
      const view = mapProviderError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }});
    }
  });

  // DELETE /api/v1/providers/:providerId/credential — deterministic 204, uses canonicalProviderId
  server.delete('/api/v1/providers/:providerId/credential', { config:{securityClass:'operator'}, schema:{ params:ProviderParamsSchema, response:{204:{type:'null'},403:ErrorResponseSchema,404:ErrorResponseSchema}}}, async (request, reply) => {
    try {
      const params = request.params as { providerId: string };
      const canonical = canonicalProviderId(params.providerId);
      await app.providerConfig.deleteProviderCredential(canonical);
      return reply.code(204).send();
    } catch (error) {
      const view = mapProviderError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }});
    }
  });

  // GET /api/v1/providers/:providerId/models — canonical (returns ProviderModelSummary[])
  server.get('/api/v1/providers/:providerId/models', { config:{securityClass:'operator'}, schema:{ params:ProviderParamsSchema, response:{200:ProviderModelListSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}}, async (request, reply) => {
    try {
      const params = request.params as { providerId: string };
      const models = await app.providerConfig.listProviderModels(params.providerId);
      return { models };
    } catch (error) {
      const view = mapProviderError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }});
    }
  });

  // POST /api/v1/providers/:providerId/models/refresh — deterministic 200, stale flag, never inference
  server.post('/api/v1/providers/:providerId/models/refresh', { config:{securityClass:'operator'}, schema:{ params:ProviderParamsSchema, response:{200:ProviderRefreshResultSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}}, async (request, reply) => {
    try {
      const params = request.params as { providerId: string };
      const canonical = canonicalProviderId(params.providerId);
      const allProviders = await app.providerConfig.listProviders();
      const foundProvider = allProviders.find((p)=> p.id === canonical);
      if (!foundProvider) {
        throw Object.assign(new Error(`Provider is not installed: ${params.providerId}.`), { code: 'provider_configuration' });
      }
      const canonicalId = foundProvider.id;
      let errorSummary: { code:string; message:string } | null = null;
      try {
        await app.piRuntime.models.refresh({ allowNetwork: true, providers: [canonicalId] });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const code = (e as Error & {code?:string}).code ?? 'refresh_failed';
        errorSummary = { code, message: msg };
      }
      let models: Array<{ id:string; name:string; api:string; contextWindow:number; maxTokens:number; reasoning:boolean }> = [];
      try { models = await app.providerConfig.listProviderModels(params.providerId); } catch {}
      const refreshedAt = new Date().toISOString();
      // §catalog: if provider is authenticated, refresh should also sync catalog via service
      if (models.length && app.providerConfig.isAuthenticated(canonicalId)) {
        try { app.catalog.upsert(canonicalId, models as unknown as ProviderModelSummary[]); } catch {}
      }
      return { models, refreshedAt, stale: errorSummary !== null, error: errorSummary };
    } catch (error) {
      const view = mapProviderError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }});
    }
  });

  // GET /api/v1/models/catalog — grouped authenticated catalog (source of truth for pickers)
  server.get('/api/v1/models/catalog', { config:{securityClass:'operator'}, schema:{ response:{200: Type.Object({ providers: Type.Array(Type.Object({ providerId: Type.String(), providerName: Type.String(), models: Type.Array(ProviderModelSummarySchema) }, { additionalProperties: false }))}, { additionalProperties: false }), 403: ErrorResponseSchema}}}, async (request, reply) => {
    try {
      const providers = app.catalog.listAuthenticated();
      return { providers };
    } catch (error) {
      const view = mapProviderError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }});
    }
  });

  // GET /api/v1/providers/:providerId/models/:modelId/reasoning-levels
  server.get('/api/v1/providers/:providerId/models/:modelId/reasoning-levels', {
    config:{securityClass:'operator'},
    schema:{
      params: ProviderModelParamsSchema,
      response:{200:ProviderReasoningLevelsSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}
    }
  }, async (request, reply) => {
    try {
      const params = request.params as { providerId: string; modelId: string };
      const levels = await app.providerConfig.listProviderReasoningLevels(params.providerId, params.modelId);
      return { reasoningLevels: levels };
    } catch (error) {
      const view = mapProviderError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }});
    }
  });

  // PUT /api/v1/providers/custom-openai
  server.put('/api/v1/providers/custom-openai', { config:{securityClass:'operator'}, schema:{ body:CustomProviderMutationSchema, response:{200:ProviderSummarySchema,400:ErrorResponseSchema,403:ErrorResponseSchema}}}, async (request, reply) => {
    try {
      const body = request.body as { baseUrl:string; modelId:string; modelName?:string; protocol:'auto'|'openai-responses'|'openai-completions'; apiKey?:string };
      const summary = await app.providerConfig.configureCustomProvider(body);
      // §catalog: custom provider's model is explicit, not discovered — upsert single entry
      try {
        const model: ProviderModelSummary = {
          id: body.modelId,
          name: body.modelName ?? body.modelId,
          api: body.protocol === 'openai-completions' ? 'openai-completions' : 'openai-responses',
          contextWindow: 128_000,
          maxTokens: 4096,
          reasoning: false,
        };
        app.catalog.upsert('custom-openai', [model]);
      } catch {}
      return summary;
    } catch (error) {
      const view = mapProviderError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }});
    }
  });

  // POST /api/v1/providers/:providerId/probes — ONLY route that may do inference (billable)
  // Canonical input is {modelId} validated strictly via ProviderCapabilityProbeInputSchema (additionalProperties:false).
  // Legacy mock {mode:'mock'} is validated via MockProbeInputSchema and shares handleMockProbe helper.
  // Response uses ProviderProbeResultSchema for canonical; mock returns DeterministicMockAdapter shape (permissive union).
  server.post('/api/v1/providers/:providerId/probes', { config:{securityClass:'operator'}, schema:{ params:ProviderParamsSchema, body: ProbeBodySchema, response:{200: Type.Union([ProviderProbeResultSchema, Type.Object({ basicResponse: Type.Boolean() }, { additionalProperties: true })]),400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}}, async (request, reply) => {
    try {
      const params = request.params as { providerId: string };
      const body = request.body as { modelId?: string; mode?: string; mockProfile?: string; reasoningEffort?: string };
      if (typeof body.modelId === 'string') {
        const result = await app.providerConfig.probeProviderCapabilities(params.providerId, { modelId: body.modelId });
        // §catalog: explicit probes also log models to catalog on success
        try {
          if ((result as { connected?: boolean; models?: ProviderModelSummary[] }).connected) {
            const probedModels = (result as { models?: ProviderModelSummary[] }).models;
            if (probedModels?.length) {
              const canonical = canonicalProviderId(params.providerId);
              app.catalog.upsert(canonical, probedModels);
            }
          }
        } catch {}
        return result;
      }
      if (body.mode === 'mock') {
        return await handleMockProbe(app, params.providerId, body);
      }
      reply.raw.statusCode = 400; return reply.send({ error:{ code:'invalid_request', message:'modelId is required', request_id: request.id, details:{} }});
    } catch (error) {
      const view = mapProviderError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }});
    }
  });

  // --- Compatibility wrappers ---

  // Legacy POST /api/v1/provider-probe — delegates to canonical probe, shares handleMockProbe
  server.post('/api/v1/provider-probe',{config:{securityClass:'operator'},schema:{body:ProviderProbeSchema,response:{200:{type:'object',additionalProperties:true},400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{
    try {
      const body = request.body as { id?:string; mode?:'mock'|'provider'; mockProfile?:string; endpoint?:string; credentialSource?:string; apiKey?:string; model?:string; reasoningEffort?:string };
      if (body.mode === 'mock' || !body.model) {
        if (body.id === 'deterministic-mock-v1' || body.mode === 'mock') {
          return await handleMockProbe(app, body.id ?? 'deterministic-mock-v1', body);
        }
        return await app.probeProvider(body as never);
      }
      const providerId = body.id ?? 'opencode-go';
      const modelId = body.model;
      const result = await app.providerConfig.probeProviderCapabilities(providerId, { modelId });
      return result;
    } catch (error) {
      const view = mapProviderError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }});
    }
  });

  // Legacy GET /api/v1/providers/:providerId/reasoning-efforts — delegates to canonical reasoning levels
  server.get('/api/v1/providers/:providerId/reasoning-efforts',{config:{securityClass:'operator'},schema:{params:ProviderParamsSchema,querystring:{type:'object',properties:{endpoint:{type:'string',maxLength:2048},model:{type:'string',maxLength:256}},additionalProperties:false},response:{200:{type:'object',properties:{reasoningEfforts:{type:'array',items:{type:'string'}}},required:['reasoningEfforts'],additionalProperties:false},403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{
    try {
      const providerId=(request.params as {providerId:string}).providerId;
      const query=request.query as {endpoint?:string;model?:string} | undefined;
      const modelId = query?.model ?? (await app.providerConfig.listProviderModels(providerId).then((ms)=> ms[0]?.id ?? 'deepseek-v4-flash').catch(()=> 'deepseek-v4-flash'));
      const levels = await app.providerConfig.listProviderReasoningLevels(providerId, modelId);
      return {reasoningEfforts: levels };
    } catch (error) {
      const view = mapProviderError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }});
    }
  });

  // GET /api/v1/providers/:providerId/connection — metadata/auth readiness only (does NOT infer)
  server.get('/api/v1/providers/:providerId/connection',{config:{securityClass:'operator'},schema:{params:ProviderParamsSchema,querystring:{type:'object',properties:{endpoint:{type:'string',maxLength:2048},model:{type:'string',maxLength:256}},additionalProperties:false},response:{200:{type:'object',properties:{connected:{type:'boolean'},endpoint:{type:'string'},models:{type:'array',items:{type:'string'}},reasoningEfforts:{type:'array',items:{type:'string'}},error:{type:'string'}},required:['connected','endpoint','models','reasoningEfforts'],additionalProperties:false},403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{
    try {
      const providerId=(request.params as {providerId:string}).providerId;
      const query=request.query as {endpoint?:string;model?:string} | undefined;
      const result=await app.testProviderConnection({id:providerId,...(query?.endpoint?{endpoint:query.endpoint}:{}),...(query?.model?{model:query.model}:{})});
      return result;
    } catch (error) {
      const view = mapProviderError(error); reply.raw.statusCode = view.status; return reply.send({ error:{ code: view.code, message: view.message, request_id: request.id, details: view.details }});
    }
  });

  server.get('/api/v1/providers/probes',{config:{securityClass:'operator'},schema:{response:{200:{type:'array'},403:ErrorResponseSchema}}},async(request,reply)=>{return app.listProviderProbes();});
  const TemplateIdParamsSchema={type:'object',properties:{templateId:{type:'string'}},required:['templateId'],additionalProperties:false};
  server.get('/api/v1/document-templates',{config:{securityClass:'operator'},schema:{response:{200:DocumentTemplateListSchema,403:ErrorResponseSchema}}},async(request,reply)=>{return app.listDocumentTemplates();});
  server.get('/api/v1/document-templates/:templateId',{config:{securityClass:'operator'},schema:{params:TemplateIdParamsSchema,response:{200:DocumentTemplateViewSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{const item=app.getDocumentTemplate((request.params as {templateId:string}).templateId);if(!item)return reply.code(404).send({error:{code:'not_found',message:'Document template not found.',request_id:request.id,details:{}}});return item;});
  server.post('/api/v1/document-templates',{config:{securityClass:'operator'},schema:{body:DocumentTemplateMutationSchema,response:{201:DocumentTemplateViewSchema,400:ErrorResponseSchema,403:ErrorResponseSchema}}},async(request,reply)=>{try{return reply.code(201).send(app.createDocumentTemplate(request.body as DocumentTemplateMutation));}catch(error){const view=mapProviderError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}});
  server.put('/api/v1/document-templates/:templateId',{config:{securityClass:'operator'},schema:{params:TemplateIdParamsSchema,body:DocumentTemplateMutationSchema,response:{200:DocumentTemplateViewSchema,400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{try{return app.updateDocumentTemplate((request.params as {templateId:string}).templateId,request.body as DocumentTemplateMutation);}catch(error){const view=mapProviderError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}});
  server.delete('/api/v1/document-templates/:templateId',{config:{securityClass:'operator'},schema:{params:TemplateIdParamsSchema,response:{400:ErrorResponseSchema,403:ErrorResponseSchema,404:ErrorResponseSchema}}},async(request,reply)=>{try{app.deleteDocumentTemplate((request.params as {templateId:string}).templateId);reply.raw.statusCode=204;return reply.send();}catch(error){const view=mapProviderError(error);reply.raw.statusCode=view.status;return reply.send({error:{code:view.code,message:view.message,request_id:request.id,details:view.details}});}});
}
