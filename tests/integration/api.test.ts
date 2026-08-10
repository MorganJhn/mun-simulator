import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';

const OPERATOR_TOKEN = 'api-test-operator-token';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

describe('HTTP API',()=>{
  it('creates and advances a run through the shared command layer',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const server=buildServer(app);
    const created=await server.inject({method:'POST',url:'/api/v1/runs',headers:{'idempotency-key':'api-create','authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{scenarioId:'smoke-paros',mode:'mock'}});expect(created.statusCode).toBe(201);const run=created.json();const listed=await server.inject({method:'GET',url:'/api/v1/runs',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect(listed.statusCode).toBe(200);expect(listed.json()).toEqual([expect.objectContaining({id:run.id,config:expect.objectContaining({scenarioId:'smoke-paros'})})]);const fetched=await server.inject({method:'GET',url:`/api/v1/runs/${run.id}`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect(fetched.statusCode).toBe(200);
    const command=await server.inject({method:'POST',url:`/api/v1/runs/${run.id}/commands`,headers:{'idempotency-key':'api-step','authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{commandId:'api-step',type:'advance_one_step'}});expect(command.statusCode).toBe(200);const context=await server.inject({method:'GET',url:`/api/v1/runs/${run.id}/context`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect(context.json()).toHaveLength(1);const repeated=await server.inject({method:'POST',url:`/api/v1/runs/${run.id}/commands`,headers:{'idempotency-key':'api-step','authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{commandId:'api-step',type:'advance_one_step'}});expect(repeated.body).toBe(command.body);await server.close();store.close();
  },20_000);
  it('runs and lists provider capability probes through the required routes',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const server=buildServer(app);
    const probe=await server.inject({method:'POST',url:'/api/v1/providers/deterministic-mock-v1/probes',headers:{'idempotency-key':'probe-key','authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{mode:'mock'}});expect(probe.statusCode).toBe(200);expect(probe.json()).toMatchObject({basicResponse:true,toolCall:true});const listed=await server.inject({method:'GET',url:'/api/v1/providers/probes',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect(listed.statusCode).toBe(200);expect(listed.json()).toHaveLength(1);await server.close();store.close();
  });
  it('requires an idempotency key for a mutable command',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const server=buildServer(app);
    const response=await server.inject({method:'POST',url:`/api/v1/runs/${run.id}/commands`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{commandId:'without-header',type:'advance_one_step'}});expect(response.statusCode).toBe(400);expect(response.json()).toMatchObject({error:{code:'idempotency_required'}});await server.close();store.close();
  });
  it('returns the created run for a repeated create-request key',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const server=buildServer(app);const request={method:'POST' as const,url:'/api/v1/runs',headers:{'idempotency-key':'same-create','authorization':`Bearer ${OPERATOR_TOKEN}`},payload:{scenarioId:'smoke-paros',mode:'mock'}};
    const first=await server.inject(request);const second=await server.inject(request);expect(second.json()).toMatchObject({id:(first.json()).id});expect(store.listRuns()).toHaveLength(1);await server.close();store.close();
  });
  it('validates historical-state query parameters and returns structured errors',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const server=buildServer(app);
    const response=await server.inject({method:'GET',url:`/api/v1/runs/${run.id}/state?stepSeq=0`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect(response.statusCode).toBe(400);expect(response.json()).toMatchObject({error:{code:'invalid_request',request_id:expect.any(String)}});await server.close();store.close();
  });
  it('lists validated installed scenario summaries',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const server=buildServer(app);
    const response=await server.inject({method:'GET',url:'/api/v1/scenarios',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});expect(response.statusCode).toBe(200);expect(response.json()).toEqual(expect.arrayContaining([expect.objectContaining({id:'paros-2024',delegates:5}),expect.objectContaining({id:'smoke-paros',delegates:3})]));await server.close();store.close();
  });
  it('returns safe runtime settings without exposing the provider credential',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const server=buildServer(app);
    const response=await server.inject({method:'GET',url:'/api/v1/settings',headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({provider:{id:'opencode-go-v1',endpoint:'https://opencode.ai/zen/go/v1',apiKeyConfigured:expect.any(Boolean),model:'deepseek-v4-flash',reasoningEffort:'high'},runtime:{host:'127.0.0.1',port:4310}});
    expect(response.body).not.toContain('OPENCODE_GO_API_KEY');
    await server.close();store.close();
  });
  it('lists committed tool calls as run audit resources',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-api-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros'});const server=buildServer(app);
    await app.executeCommand(run.id,'tool-audit-step','advance_one_step');
    const response=await server.inject({method:'GET',url:`/api/v1/runs/${run.id}/tool-calls`,headers:{'authorization':`Bearer ${OPERATOR_TOKEN}`}});
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(expect.arrayContaining([expect.objectContaining({invocationId:expect.any(String),name:expect.any(String),status:expect.any(String),argumentsJson:expect.any(String),resultJson:expect.any(String)})]));
    await server.close();store.close();
  });
});
