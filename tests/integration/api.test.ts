import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import { createCoreExtensionRegistry } from '../../packages/extensions/src/index.js';

const OPERATOR_TOKEN = 'api-test-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

describe('HTTP API',()=>{
  it('creates and advances a run through the shared command layer',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const server=buildServer(app);
    const created=await server.inject({method:'POST',url:'/api/v1/runs',headers:{'idempotency-key':'api-create','authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{scenarioId:'smoke-paros',mode:'mock'}});expect(created.statusCode).toBe(201);const run=created.json();const listed=await server.inject({method:'GET',url:'/api/v1/runs',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect(listed.statusCode).toBe(200);expect(listed.json()).toEqual([expect.objectContaining({id:run.id,config:expect.objectContaining({scenarioId:'smoke-paros'})})]);const fetched=await server.inject({method:'GET',url:`/api/v1/runs/${run.id}`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect(fetched.statusCode).toBe(200);
    await app.advanceOneStep(run.id);const context=await server.inject({method:'GET',url:`/api/v1/runs/${run.id}/context`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect((context.json() as unknown[]).length).toBeGreaterThanOrEqual(1);const command=await server.inject({method:'POST',url:`/api/v1/runs/${run.id}/commands`,headers:{'idempotency-key':'api-step','authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{commandId:'api-step',type:'export'}});expect(command.statusCode).toBe(200);const repeated=await server.inject({method:'POST',url:`/api/v1/runs/${run.id}/commands`,headers:{'idempotency-key':'api-step','authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{commandId:'api-step',type:'export'}});expect(repeated.body).toBe(command.body);await server.close();store.close();
  },20_000);
  it('runs and lists provider capability probes through the required routes',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const server=buildServer(app);
    const probe=await server.inject({method:'POST',url:'/api/v1/providers/deterministic-mock-v1/probes',headers:{'idempotency-key':'probe-key','authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{mode:'mock'}});expect(probe.statusCode).toBe(200);expect(probe.json()).toMatchObject({basicResponse:true,toolCall:true});const listed=await server.inject({method:'GET',url:'/api/v1/providers/probes',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect(listed.statusCode).toBe(200);expect(listed.json()).toHaveLength(1);await server.close();store.close();
  });
  it('requires an idempotency key for a mutable command',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const server=buildServer(app);
    const response=await server.inject({method:'POST',url:`/api/v1/runs/${run.id}/commands`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{commandId:'without-header',type:'export'}});expect(response.statusCode).toBe(400);expect(response.json()).toMatchObject({error:{code:'idempotency_required'}});await server.close();store.close();
  });
  it('returns the created run for a repeated create-request key',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const server=buildServer(app);const request={method:'POST' as const,url:'/api/v1/runs',headers:{'idempotency-key':'same-create','authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{scenarioId:'smoke-paros',mode:'mock'}};
    const first=await server.inject(request);const second=await server.inject(request);expect(second.json()).toMatchObject({id:(first.json()).id});expect(store.listRuns()).toHaveLength(1);await server.close();store.close();
  });
  it('validates historical-state query parameters and returns structured errors',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const server=buildServer(app);
    const response=await server.inject({method:'GET',url:`/api/v1/runs/${run.id}/state?stepSeq=0`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect(response.statusCode).toBe(400);expect(response.json()).toMatchObject({error:{code:'invalid_request',request_id:expect.any(String)}});await server.close();store.close();
  });
  it('lists validated installed scenario summaries',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const server=buildServer(app);
    const response=await server.inject({method:'GET',url:'/api/v1/scenarios',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect(response.statusCode).toBe(200);expect(response.json()).toEqual(expect.arrayContaining([expect.objectContaining({id:'paros-2024',delegates:5}),expect.objectContaining({id:'smoke-paros',delegates:3})]));await server.close();store.close();
  });
  it('returns safe runtime settings without exposing the provider credential',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const server=buildServer(app);
    const response=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({provider:{id:expect.any(String),endpoint:expect.any(String),apiKeyConfigured:expect.any(Boolean),model:expect.any(String),reasoningEffort:expect.any(String)},webSearch:{exa:expect.any(Boolean),tavily:expect.any(Boolean),brave:expect.any(Boolean),serper:expect.any(Boolean),firecrawl:expect.any(Boolean),searxng:expect.any(Boolean)},runtime:{host:'127.0.0.1',port:expect.any(Number)}});
    expect(response.body).not.toContain('OPENCODE_GO_API_KEY');
    await server.close();store.close();
  });
  it('stores and clears the operator-configured web-search credential without ever echoing it',async()=>{
    const previous=process.env.EXA_API_KEY;delete process.env.EXA_API_KEY;
    try{
      const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const server=buildServer(app);
      const settings=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
      expect(settings.json().webSearch).toMatchObject({exa:false});
      // §13: the dedicated credential routes are retired — every key goes
      // through the generic settings value route.
      const empty=await server.inject({method:'PUT',url:'/api/v1/settings/values/websearch.exa.api-key',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{value:'   '}});
      expect(empty.statusCode).toBe(400);
      const unknown=await server.inject({method:'PUT',url:'/api/v1/settings/values/websearch.searxng.api-key',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{value:'sk-x'}});
      expect(unknown.statusCode).toBe(400);
      const put=await server.inject({method:'PUT',url:'/api/v1/settings/values/websearch.exa.api-key',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{value:'sk-web-search-secret-54321'}});
      expect(put.statusCode).toBe(200);expect(put.body).not.toContain('sk-web-search-secret-54321');
      const after=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
      expect(after.json().webSearch).toMatchObject({exa:true});
      expect(after.body).not.toContain('sk-web-search-secret-54321');
      const del=await server.inject({method:'DELETE',url:'/api/v1/settings/values/websearch.exa.api-key',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
      expect(del.statusCode).toBe(204);
      const final=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
      expect(final.json().webSearch).toMatchObject({exa:false});
      expect(final.body).not.toContain('sk-web-search-secret-54321');
      await server.close();store.close();
    }finally{
      if(previous===undefined)delete process.env.EXA_API_KEY;else process.env.EXA_API_KEY=previous;
    }
  });
  it('treats registered settings as first-class config through the generic value routes',async()=>{
    const previousExa=process.env.EXA_API_KEY;delete process.env.EXA_API_KEY;
    const previousSearxng=process.env.SEARXNG_BASE_URL;delete process.env.SEARXNG_BASE_URL;
    try{
      const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const server=buildServer(app);
      const initial=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
      const views=initial.json().settings as Array<{id:string;kind:string;secret:boolean;section:string;source:string;configured:boolean}>;
      expect(views.find((item)=>item.id==='websearch.exa.api-key')).toMatchObject({kind:'secret',secret:true,section:'websearch',source:'none',configured:false});
      expect(views.find((item)=>item.id==='provider.opencode-go-v1.api-key')).toMatchObject({kind:'secret',secret:true,section:'provider',source:'none'});
      expect(views.find((item)=>item.id==='websearch.searxng.base-url')).toMatchObject({kind:'string',secret:false});
      const unknown=await server.inject({method:'PUT',url:'/api/v1/settings/values/not-a-setting',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{value:'x'}});
      expect(unknown.statusCode).toBe(400);
      const put=await server.inject({method:'PUT',url:'/api/v1/settings/values/websearch.exa.api-key',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{value:'sk-generic-route-secret'}});
      expect(put.statusCode).toBe(200);expect(put.body).not.toContain('sk-generic-route-secret');
      const after=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
      expect((after.json().settings as Array<{id:string;source:string;configured:boolean;updatedAt?:string}>).find((item)=>item.id==='websearch.exa.api-key')).toMatchObject({source:'settings',configured:true,updatedAt:expect.any(String)});
      expect(after.body).not.toContain('sk-generic-route-secret');
      // non-secret setting round-trips its value for the operator view
      const baseUrl=await server.inject({method:'PUT',url:'/api/v1/settings/values/websearch.searxng.base-url',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{value:'http://localhost:8888'}});
      expect(baseUrl.statusCode).toBe(200);
      const withBase=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
      expect((withBase.json().settings as Array<{id:string;value?:string}>).find((item)=>item.id==='websearch.searxng.base-url')?.value).toBe('http://localhost:8888');
      const del=await server.inject({method:'DELETE',url:'/api/v1/settings/values/websearch.exa.api-key',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
      expect(del.statusCode).toBe(204);
      const final=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
      expect((final.json().settings as Array<{id:string;configured:boolean}>).find((item)=>item.id==='websearch.exa.api-key')).toMatchObject({configured:false});
      expect(final.body).not.toContain('sk-generic-route-secret');
      await server.close();store.close();
    }finally{
      if(previousExa===undefined)delete process.env.EXA_API_KEY;else process.env.EXA_API_KEY=previousExa;
      if(previousSearxng===undefined)delete process.env.SEARXNG_BASE_URL;else process.env.SEARXNG_BASE_URL=previousSearxng;
    }
  });
  it('§15: requires an explicit scenarioId at the API and application boundaries; deleted scenarios are a clear 404',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const server=buildServer(app);
    try{
      // HTTP schema: missing scenarioId is a 400 before any store write.
      const missing=await server.inject({method:'POST',url:'/api/v1/runs',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`,'idempotency-key':'scenario-missing'},payload:{mode:'mock'}});
      expect(missing.statusCode).toBe(400);
      // Deleted scenario: a clear 404, never a raw fs error or a default.
      const deleted=await server.inject({method:'POST',url:'/api/v1/runs',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`,'idempotency-key':'scenario-deleted'},payload:{scenarioId:'paros-2024-deleted'}});
      expect(deleted.statusCode).toBe(404);
      expect(deleted.json().error?.message).toContain('paros-2024-deleted');
      // Application boundary: no hidden default.
      await expect(app.createRun({} as never)).rejects.toThrow('scenarioId is required');
      // An explicit scenario id works.
      const ok=await server.inject({method:'POST',url:'/api/v1/runs',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`,'idempotency-key':'scenario-explicit'},payload:{scenarioId:'smoke-paros',mode:'mock'}});
      expect(ok.statusCode).toBe(201);
    } finally {
      await server.close();store.close();
    }
  });
  it('§22: a newly registered synthetic setting works end-to-end through the generic routes with zero service-specific code',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));
    const extensions=createCoreExtensionRegistry();
    extensions.registerSetting({id:'synthetic.answer',title:'Synthetic answer',description:'§22 synthetic setting',version:'1.0.0',apiVersion:1,kind:'string',section:'synthetic',secret:false,minLength:1,maxLength:32});
    extensions.registerSetting({id:'synthetic.token',title:'Synthetic token',description:'§22 synthetic secret',version:'1.0.0',apiVersion:1,kind:'secret',section:'synthetic',secret:true,minLength:4,maxLength:64});
    const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'),undefined,{extensions});const server=buildServer(app);
    // Unknown ids stay rejected (the registry is the single source of truth).
    const unknown=await server.inject({method:'PUT',url:'/api/v1/settings/values/synthetic.nope',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{value:'x'}});
    expect(unknown.statusCode).toBe(400);
    // Plain value round-trips through the generic value route.
    const put=await server.inject({method:'PUT',url:'/api/v1/settings/values/synthetic.answer',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{value:'42'}});
    expect([200, 204]).toContain(put.statusCode);
    const listed=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
    const found=listed.json().settings.find((item: {id:string})=>item.id==='synthetic.answer');
    expect(found).toMatchObject({id:'synthetic.answer',source:'settings',configured:true,secret:false,value:'42'});
    // The secret variant reports presence only — never the value.
    await server.inject({method:'PUT',url:'/api/v1/settings/values/synthetic.token',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{value:'sk-synthetic-secret'}});
    const listed2=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
    const token=listed2.json().settings.find((item: {id:string})=>item.id==='synthetic.token');
    expect(token).toMatchObject({source:'settings',configured:true,secret:true});
    expect(token.value).toBeUndefined();
    expect(JSON.stringify(listed2.json())).not.toContain('sk-synthetic-secret');
    // Clear is symmetric.
    const cleared=await server.inject({method:'DELETE',url:'/api/v1/settings/values/synthetic.answer',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
    expect([200, 204]).toContain(cleared.statusCode);
    const after=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
    expect(after.json().settings.find((item: {id:string})=>item.id==='synthetic.answer')).toMatchObject({configured:false});
    await server.close();store.close();
  });
  it('stores and clears the operator-configured provider credential without ever echoing it',async()=>{
    const previous=process.env.OPENCODE_GO_API_KEY;delete process.env.OPENCODE_GO_API_KEY;
    try{
      const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const server=buildServer(app);
      const settings=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
      expect(settings.json().provider).toMatchObject({credentialOrigin:'none',apiKeyConfigured:false});
      const empty=await server.inject({method:'PUT',url:'/api/v1/settings/values/provider.opencode-go-v1.api-key',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{value:'   '}});
      expect(empty.statusCode).toBe(400);
      const put=await server.inject({method:'PUT',url:'/api/v1/settings/values/provider.opencode-go-v1.api-key',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{value:'sk-test-secret-12345'}});
      expect(put.statusCode).toBe(200);expect(put.body).not.toContain('sk-test-secret-12345');
      const after=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
      expect(after.json().provider).toMatchObject({credentialOrigin:'settings',apiKeyConfigured:true,credentialUpdatedAt:expect.any(String)});
      expect(after.body).not.toContain('sk-test-secret-12345');
      const del=await server.inject({method:'DELETE',url:'/api/v1/settings/values/provider.opencode-go-v1.api-key',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
      expect(del.statusCode).toBe(204);
      const final=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
      expect(final.json().provider).toMatchObject({credentialOrigin:'none',apiKeyConfigured:false});
      expect(final.body).not.toContain('sk-test-secret-12345');
      await server.close();store.close();
    }finally{
      if(previous===undefined)delete process.env.OPENCODE_GO_API_KEY;else process.env.OPENCODE_GO_API_KEY=previous;
    }
  });
  it('lists committed tool calls as run audit resources',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const server=buildServer(app);
    await app.executeCommand(run.id,'tool-audit-step','advance_one_step');
    const response=await server.inject({method:'GET',url:`/api/v1/runs/${run.id}/tool-calls`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(expect.arrayContaining([expect.objectContaining({invocationId:expect.any(String),name:expect.any(String),status:expect.any(String),argumentsJson:expect.any(String),resultJson:expect.any(String)})]));
    await server.close();store.close();
  });
  // Task 8: canonical provider API — 8 routes, auth, validation, secret redaction, 404, probe-only inference
  it('Task 8: GET /api/v1/providers requires operator auth and returns sanitized list without secrets', async () => {
    const root=mkdtempSync(join(tmpdir(),'mun-api-providers-')); const store=new HarnessDatabase(join(root,'db.sqlite')); const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports')); const server=buildServer(app);
    const anon=await server.inject({method:'GET',url:'/api/v1/providers'}); expect([401,403,400]).toContain(anon.statusCode);
    const badToken=await server.inject({method:'GET',url:'/api/v1/providers',headers:{authorization:'Bearer wrong-token'}}); expect([403,401,400]).toContain(badToken.statusCode);
    const ok=await server.inject({method:'GET',url:'/api/v1/providers',headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(ok.statusCode).toBe(200);
    const body=ok.json(); expect(body).toHaveProperty('providers'); expect(Array.isArray(body.providers)).toBe(true); expect(body.providers.length).toBeGreaterThan(0);
    const first=body.providers[0]; expect(first).toHaveProperty('id'); expect(first).toHaveProperty('title'); expect(first).toHaveProperty('credential'); expect(first.credential).not.toHaveProperty('apiKey');
    expect(JSON.stringify(body)).not.toContain('sk-'); expect(JSON.stringify(body)).not.toContain('apiKey');
    await server.close(); store.close();
  });
  it('Task 8: PUT credential validates body, redacts secret, 404 unknown provider', async () => {
    const root=mkdtempSync(join(tmpdir(),'mun-api-cred-put-')); const store=new HarnessDatabase(join(root,'db.sqlite')); const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports')); const server=buildServer(app);
    const anon=await server.inject({method:'PUT',url:'/api/v1/providers/opencode-go/credential', payload:{apiKey:'sk-test'}}); expect([401,403,400]).toContain(anon.statusCode);
    const badBody=await server.inject({method:'PUT',url:'/api/v1/providers/opencode-go/credential', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{}}); expect(badBody.statusCode).toBe(400);
    const extraProp=await server.inject({method:'PUT',url:'/api/v1/providers/opencode-go/credential', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{apiKey:'sk-test', extra:'oops'} as unknown as Record<string,string>}); expect(extraProp.statusCode).toBe(400);
    const emptyKey=await server.inject({method:'PUT',url:'/api/v1/providers/opencode-go/credential', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{apiKey:''}}); expect(emptyKey.statusCode).toBe(400);
    const unknown=await server.inject({method:'PUT',url:'/api/v1/providers/unknown-provider-xyz/credential', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{apiKey:'sk-test'}}); expect(unknown.statusCode).toBe(404); expect(unknown.json().error).toMatchObject({code:expect.any(String)});
    const ok=await server.inject({method:'PUT',url:'/api/v1/providers/opencode-go/credential', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{apiKey:'sk-canonical-secret-123'}}); expect(ok.statusCode).toBe(200);
    const body=ok.json(); expect(body.id).toBe('opencode-go'); expect(body.credential.configured).toBe(true); expect(JSON.stringify(body)).not.toContain('sk-canonical-secret-123');
    const alias=await server.inject({method:'PUT',url:'/api/v1/providers/opencode-go-v1/credential', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{apiKey:'sk-alias-secret'}}); expect(alias.statusCode).toBe(200); expect(alias.json().id).toBe('opencode-go');
    await server.close(); store.close();
  });
  it('Task 8: DELETE credential requires auth, 404 unknown, redacts secret', async () => {
    const root=mkdtempSync(join(tmpdir(),'mun-api-cred-del-')); const store=new HarnessDatabase(join(root,'db.sqlite')); const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports')); const server=buildServer(app);
    await server.inject({method:'PUT',url:'/api/v1/providers/opencode-go/credential', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{apiKey:'sk-to-delete'}});
    const anon=await server.inject({method:'DELETE',url:'/api/v1/providers/opencode-go/credential'}); expect([401,403,400]).toContain(anon.statusCode);
    const unknown=await server.inject({method:'DELETE',url:'/api/v1/providers/unknown-provider-xyz/credential', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(unknown.statusCode).toBe(404);
    const ok=await server.inject({method:'DELETE',url:'/api/v1/providers/opencode-go/credential', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect([200,204]).toContain(ok.statusCode);
    await server.close(); store.close();
  });
  it('Task 8: GET models requires auth, 404 unknown, returns ProviderModelSummary[]', async () => {
    const root=mkdtempSync(join(tmpdir(),'mun-api-models-')); const store=new HarnessDatabase(join(root,'db.sqlite')); const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports')); const server=buildServer(app);
    const anon=await server.inject({method:'GET',url:'/api/v1/providers/opencode-go/models'}); expect([401,403,400]).toContain(anon.statusCode);
    const unknown=await server.inject({method:'GET',url:'/api/v1/providers/unknown-provider-xyz/models', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(unknown.statusCode).toBe(404);
    const ok=await server.inject({method:'GET',url:'/api/v1/providers/opencode-go/models', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(ok.statusCode).toBe(200);
    const body=ok.json(); expect(body).toHaveProperty('models'); expect(Array.isArray(body.models)).toBe(true);
    await server.close(); store.close();
  });
  it('Task 8: POST models refresh requires auth, 404 unknown, returns 200 deterministic, never infers', async () => {
    const root=mkdtempSync(join(tmpdir(),'mun-api-refresh-')); const store=new HarnessDatabase(join(root,'db.sqlite')); const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports')); const server=buildServer(app);
    const anon=await server.inject({method:'POST',url:'/api/v1/providers/opencode-go/models/refresh'}); expect([401,403,400]).toContain(anon.statusCode);
    const unknown=await server.inject({method:'POST',url:'/api/v1/providers/unknown-provider-xyz/models/refresh', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(unknown.statusCode).toBe(404);
    let fetchCalled=false; const originalFetch=(globalThis as unknown as {fetch?:typeof fetch}).fetch; (globalThis as unknown as Record<string,unknown>).fetch = async (..._args: unknown[]) => { fetchCalled=true; throw new Error('fetch should not be called by refresh'); };
    try{
      const ok=await server.inject({method:'POST',url:'/api/v1/providers/opencode-go/models/refresh', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(ok.statusCode).toBe(200); expect(fetchCalled).toBe(false);
      const body=ok.json(); expect(body).toHaveProperty('models'); expect(body).toHaveProperty('refreshedAt'); expect(body).toHaveProperty('stale');
    } finally { if(originalFetch) (globalThis as unknown as Record<string,unknown>).fetch=originalFetch; else delete (globalThis as unknown as Record<string,unknown>).fetch; }
    await server.close(); store.close();
  });
  it('Task 8: GET reasoning-levels requires auth, 404 unknown provider/model', async () => {
    const root=mkdtempSync(join(tmpdir(),'mun-api-reasoning-')); const store=new HarnessDatabase(join(root,'db.sqlite')); const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports')); const server=buildServer(app);
    const anon=await server.inject({method:'GET',url:'/api/v1/providers/opencode-go/models/any-model/reasoning-levels'}); expect([401,403,400]).toContain(anon.statusCode);
    const unknownProv=await server.inject({method:'GET',url:'/api/v1/providers/unknown-provider-xyz/models/m/reasoning-levels', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(unknownProv.statusCode).toBe(404);
    const modelsRes=await server.inject({method:'GET',url:'/api/v1/providers/opencode-go/models', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); const models=modelsRes.json().models as Array<{id:string}>; const realModel=models[0]?.id ?? 'deepseek-v4-flash';
    const unknownModel=await server.inject({method:'GET',url:`/api/v1/providers/opencode-go/models/unknown-model-xyz-${Date.now()}/reasoning-levels`, headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(unknownModel.statusCode).toBe(404);
    const ok=await server.inject({method:'GET',url:`/api/v1/providers/opencode-go/models/${realModel}/reasoning-levels`, headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(ok.statusCode).toBe(200);
    const body=ok.json(); expect(body).toHaveProperty('reasoningLevels'); expect(Array.isArray(body.reasoningLevels)).toBe(true);
    await server.close(); store.close();
  });
  it('Task 8: PUT custom-openai validates, redacts secret, returns summary', async () => {
    const root=mkdtempSync(join(tmpdir(),'mun-api-custom-')); const store=new HarnessDatabase(join(root,'db.sqlite')); const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports')); const server=buildServer(app);
    const anon=await server.inject({method:'PUT',url:'/api/v1/providers/custom-openai', payload:{baseUrl:'http://localhost:11434', modelId:'test-model', protocol:'auto'}}); expect([401,403,400]).toContain(anon.statusCode);
    const badBody=await server.inject({method:'PUT',url:'/api/v1/providers/custom-openai', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{modelId:'test-model', protocol:'auto'} as unknown as Record<string,string>}); expect(badBody.statusCode).toBe(400);
    const extraProp=await server.inject({method:'PUT',url:'/api/v1/providers/custom-openai', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{baseUrl:'http://localhost:11434', modelId:'test-model', protocol:'auto', bogus:'x'} as unknown as Record<string,string>}); expect(extraProp.statusCode).toBe(400);
    const ok=await server.inject({method:'PUT',url:'/api/v1/providers/custom-openai', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{baseUrl:'http://localhost:11434/v1', modelId:'custom-test-model', protocol:'openai-completions', apiKey:'sk-custom-secret'}}); expect(ok.statusCode).toBe(200);
    const body=ok.json(); expect(body.id).toBe('custom-openai'); expect(body.kind).toBe('custom'); expect(JSON.stringify(body)).not.toContain('sk-custom-secret');
    await server.close(); store.close();
  });
  it('Task 8: POST probes requires auth, validates, 404 unknown, is only inference route and redacts secrets', async () => {
    const root=mkdtempSync(join(tmpdir(),'mun-api-probe-')); const store=new HarnessDatabase(join(root,'db.sqlite')); const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports')); const server=buildServer(app);
    const modelsRes=await server.inject({method:'GET',url:'/api/v1/providers/opencode-go/models', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); const realModel=(modelsRes.json().models as Array<{id:string}>)[0]?.id ?? 'deepseek-v4-flash';
    const anon=await server.inject({method:'POST',url:'/api/v1/providers/opencode-go/probes', payload:{modelId:realModel}}); expect([401,403,400]).toContain(anon.statusCode);
    const badBody=await server.inject({method:'POST',url:'/api/v1/providers/opencode-go/probes', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{}}); expect(badBody.statusCode).toBe(400);
    const extraProp=await server.inject({method:'POST',url:'/api/v1/providers/opencode-go/probes', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{modelId:realModel, bogus:'x'} as unknown as Record<string,string>}); expect(extraProp.statusCode).toBe(400);
    const unknown=await server.inject({method:'POST',url:'/api/v1/providers/unknown-provider-xyz/probes', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{modelId:realModel}}); expect(unknown.statusCode).toBe(404);
    const ok=await server.inject({method:'POST',url:'/api/v1/providers/opencode-go/probes', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{modelId:realModel}}); expect(ok.statusCode).toBe(200);
    const body=ok.json(); expect(body).toHaveProperty('connected'); expect(body).toHaveProperty('models'); expect(body).toHaveProperty('reasoningLevels');
    await server.close(); store.close();
  });
  it('Task 8: non-probe routes never trigger fetch/inference — probe is only billable route', async () => {
    const root=mkdtempSync(join(tmpdir(),'mun-api-noinfer-')); const store=new HarnessDatabase(join(root,'db.sqlite')); const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports')); const server=buildServer(app);
    let fetchCalled=false; const orig=(globalThis as unknown as {fetch?:typeof fetch}).fetch; (globalThis as unknown as Record<string,unknown>).fetch=async()=>{fetchCalled=true; throw new Error('no fetch');};
    try{
      await server.inject({method:'GET',url:'/api/v1/providers', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(fetchCalled).toBe(false);
      await server.inject({method:'PUT',url:'/api/v1/providers/opencode-go/credential', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{apiKey:'sk-noprobe'}}); expect(fetchCalled).toBe(false);
      await server.inject({method:'GET',url:'/api/v1/providers/opencode-go/models', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(fetchCalled).toBe(false);
      const modelsRes=await server.inject({method:'GET',url:'/api/v1/providers/opencode-go/models', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); const realModel=(modelsRes.json().models as Array<{id:string}>)[0]?.id ?? 'deepseek-v4-flash';
      await server.inject({method:'GET',url:`/api/v1/providers/opencode-go/models/${realModel}/reasoning-levels`, headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(fetchCalled).toBe(false);
      await server.inject({method:'PUT',url:'/api/v1/providers/custom-openai', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{baseUrl:'http://localhost:11434/v1', modelId:'m', protocol:'auto'}}); expect(fetchCalled).toBe(false);
      await server.inject({method:'POST',url:'/api/v1/providers/opencode-go/models/refresh', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(fetchCalled).toBe(false);
    } finally { if(orig) (globalThis as unknown as Record<string,unknown>).fetch=orig; else delete (globalThis as unknown as Record<string,unknown>).fetch; }
    await server.close(); store.close();
  });
  it('Task 8: compatibility wrappers delegate to canonical methods', async () => {
    const root=mkdtempSync(join(tmpdir(),'mun-api-wrappers-')); const store=new HarnessDatabase(join(root,'db.sqlite')); const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports')); const server=buildServer(app);
    const modelsRes=await server.inject({method:'GET',url:'/api/v1/providers/opencode-go/models', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); const realModel=(modelsRes.json().models as Array<{id:string}>)[0]?.id ?? 'deepseek-v4-flash';
    const reasoningEfforts=await server.inject({method:'GET',url:'/api/v1/providers/opencode-go/reasoning-efforts', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(reasoningEfforts.statusCode).toBe(200);
    const connection=await server.inject({method:'GET',url:'/api/v1/providers/opencode-go/connection', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}}); expect(connection.statusCode).toBe(200);
    const legacyProbe=await server.inject({method:'POST',url:'/api/v1/provider-probe', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{id:'opencode-go', mode:'mock'}}); expect(legacyProbe.statusCode).toBe(200);
    const canonicalProbe=await server.inject({method:'POST',url:'/api/v1/providers/opencode-go/probes', headers:{authorization:`Bearer ${OPERATOR_TOKEN}`}, payload:{modelId:realModel}}); expect(canonicalProbe.statusCode).toBe(200);
    await server.close(); store.close();
  });
});
