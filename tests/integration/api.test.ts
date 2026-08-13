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
    const command=await server.inject({method:'POST',url:`/api/v1/runs/${run.id}/commands`,headers:{'idempotency-key':'api-step','authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{commandId:'api-step',type:'advance_one_step'}});expect(command.statusCode).toBe(200);const context=await server.inject({method:'GET',url:`/api/v1/runs/${run.id}/context`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect(context.json()).toHaveLength(1);const repeated=await server.inject({method:'POST',url:`/api/v1/runs/${run.id}/commands`,headers:{'idempotency-key':'api-step','authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{commandId:'api-step',type:'advance_one_step'}});expect(repeated.body).toBe(command.body);await server.close();store.close();
  },20_000);
  it('runs and lists provider capability probes through the required routes',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const server=buildServer(app);
    const probe=await server.inject({method:'POST',url:'/api/v1/providers/deterministic-mock-v1/probes',headers:{'idempotency-key':'probe-key','authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{mode:'mock'}});expect(probe.statusCode).toBe(200);expect(probe.json()).toMatchObject({basicResponse:true,toolCall:true});const listed=await server.inject({method:'GET',url:'/api/v1/providers/probes',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect(listed.statusCode).toBe(200);expect(listed.json()).toHaveLength(1);await server.close();store.close();
  });
  it('requires an idempotency key for a mutable command',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const server=buildServer(app);
    const response=await server.inject({method:'POST',url:`/api/v1/runs/${run.id}/commands`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{commandId:'without-header',type:'advance_one_step'}});expect(response.statusCode).toBe(400);expect(response.json()).toMatchObject({error:{code:'idempotency_required'}});await server.close();store.close();
  });
  it('exposes durable conference delegate pause and continue controls (§audit 24)',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const delegate=store.delegates(run.id)[0]!;const server=buildServer(app);
    const pause=await server.inject({method:'POST',url:`/api/v2/runs/${run.id}/delegates/${delegate.id}/execution-control`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{desiredState:'paused'}});
    expect(pause.statusCode).toBe(200);expect(pause.json()).toMatchObject({desiredState:'paused',controlRevision:1});
    const resumed=await server.inject({method:'POST',url:`/api/v2/runs/${run.id}/delegates/${delegate.id}/execution-control`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{desiredState:'running'}});
    expect(resumed.statusCode).toBe(200);expect(resumed.json()).toMatchObject({desiredState:'running',controlRevision:2});
    await server.close();store.close();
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
    expect(response.json()).toMatchObject({provider:{id:'opencode-go-v1',endpoint:'https://opencode.ai/zen/go/v1',apiKeyConfigured:expect.any(Boolean),model:'deepseek-v4-flash',reasoningEffort:'high'},webSearch:{exa:expect.any(Boolean),tavily:expect.any(Boolean),brave:expect.any(Boolean),serper:expect.any(Boolean),firecrawl:expect.any(Boolean),searxng:expect.any(Boolean)},runtime:{host:'127.0.0.1',port:4310}});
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
});
