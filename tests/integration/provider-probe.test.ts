import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { OpenCodeGoAdapter } from '../../packages/providers/src/index.js';

describe('capability probe',()=>{
  it('persists a credential-free mock capability record',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-probe-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const result=await app.probeProvider();expect(result).toMatchObject({basicResponse:true,toolCall:true});expect(store.db.prepare('SELECT COUNT(*) AS n FROM provider_capability_probes').get()).toMatchObject({n:1});store.close();
  });
  it('stores the resolved provider endpoint in each run configuration',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-probe-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const previous=process.env.MUN_PROVIDER_ENDPOINT;process.env.MUN_PROVIDER_ENDPOINT='http://127.0.0.1:9876';try{await expect(app.createRun({scenarioId:'smoke-paros'})).resolves.toMatchObject({config:{provider:{endpoint:'http://127.0.0.1:9876'}}});}finally{if(previous===undefined)delete process.env.MUN_PROVIDER_ENDPOINT;else process.env.MUN_PROVIDER_ENDPOINT=previous;store.close();}
  });
  it('persists validated provider and limit overrides in the resolved run configuration',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-probe-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const run=await app.createRun({scenarioId:'smoke-paros',provider:{endpoint:'http://127.0.0.1:9876',model:'local-model',reasoningEffort:'low',timeoutSeconds:30,opportunityTimeoutSeconds:90,concurrency:2},limits:{preparationContinuations:4,sourceReads:3,bankCodePoints:9000,notebookCodePoints:4000,conferenceContinuations:4,speechRate:100}});
    expect(run.config).toMatchObject({provider:{endpoint:'http://127.0.0.1:9876',model:'local-model',reasoningEffort:'low',timeoutSeconds:30,opportunityTimeoutSeconds:90,concurrency:2},limits:{preparationContinuations:4,sourceReads:3,bankCodePoints:9000,notebookCodePoints:4000,conferenceContinuations:4,speechRate:100}});store.close();
  });
  it('runs every provider probe check against a compatible local server',async()=>{
    const server=createServer((request,response)=>{void(async()=>{
      const chunks:Buffer[]=[];for await(const chunk of request)chunks.push(Buffer.from(chunk));
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8')) as {messages?:unknown[];tools?:Array<{function:{name:string}}> ;stream?:boolean};
      response.setHeader('content-type',body.stream?'text/event-stream':'application/json');response.setHeader('x-request-id','fake-request');
      if(!body.messages?.length){response.statusCode=400;response.end(JSON.stringify({error:{message:'messages required'}}));return;}
      if(body.stream){response.end('data: [DONE]\n\n');return;}
      const calls=(body.tools??[]).map((tool,index)=>({id:`call-${index}`,type:'function',function:{name:tool.function.name,arguments:JSON.stringify({value:`value-${index}`})}}));
      response.end(JSON.stringify({choices:[{message:{content:'ok',tool_calls:calls},finish_reason:calls.length?'tool_calls':'stop'}],usage:{prompt_tokens:3,completion_tokens:2,prompt_tokens_details:{cached_tokens:1}}}));
    })();
    });
    await new Promise<void>((done)=>server.listen(0,'127.0.0.1',done));const address=server.address();if(!address||typeof address==='string')throw new Error('The fake server did not listen.');
    try{const result=await new OpenCodeGoAdapter('test-key',`http://127.0.0.1:${address.port}`,'test-model').probe();expect(result).toMatchObject({basicResponse:true,toolCall:true,sequentialTools:true,multipleReadOnlyTools:true,strictSchema:true,reasoningEfforts:{high:true},providerRequestIds:true,invalidRequest:{rejected:true,status:400},streaming:{supported:true}});}finally{await new Promise<void>((done,fail)=>server.close((error)=>error?fail(error):done()));}
  });
  it('rejects a cached provider probe that does not support the requested reasoning effort',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-probe-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const configHash=createHash('sha256').update(JSON.stringify({providerId:'opencode-go-v1',mode:'provider',mockProfile:'happy_path',endpoint:'https://opencode.ai/zen/go/v1',model:'test-model',reasoningEffort:'high',credentialSource:'opencode_go',timeoutSeconds:120})).digest('hex');
    store.db.prepare('INSERT INTO provider_capability_probes(id,provider_id,model,config_hash,endpoint_origin,capability_json,raw_json,created_at) VALUES(?,?,?,?,?,?,?,?)').run('probe_unsupported','opencode-go-v1','test-model',configHash,'https://opencode.ai',JSON.stringify({reasoningEfforts:{high:false}}),'{}',new Date().toISOString());
    await expect(app.createRun({scenarioId:'smoke-paros',mode:'provider',model:'test-model',reasoningEffort:'high'})).rejects.toMatchObject({code:'provider_capability_error'});store.close();
  });
});
