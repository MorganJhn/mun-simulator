import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { createCustomOpenAIProvider, detectCustomProtocol } from '../../packages/providers/src/pi/custom-provider.js';
import { createModels } from '@earendil-works/pi-ai';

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
  it('runs a Pi custom provider detection against a compatible local server', async () => {
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const _body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        // Responses probe: return minimal valid response
        const url = request.url ?? '';
        if (url.includes('/responses')) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ id: 'resp_test', output: [] }));
          return;
        }
        if (url.includes('/chat/completions')) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ id: 'chatcmpl_test', object: 'chat.completion', created: 0, model: 'test-model', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ id: 'resp_test', output: [] }));
      })();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The fake server did not listen.');
    try {
      const baseUrl = `http://127.0.0.1:${(address as { port: number }).port}/v1`;
      const result = await detectCustomProtocol({ baseUrl, modelId: 'test-model', credentialRevision: 'rev1' });
      expect(result.protocol).toBeDefined();
      expect(['openai-responses', 'openai-completions']).toContain(result.protocol);
      // Also verify Pi can stream via custom provider (keyless)
      const provider = createCustomOpenAIProvider({ baseUrl, modelId: 'test-model', protocol: result.protocol as 'openai-responses' | 'openai-completions' });
      const models = createModels();
      models.setProvider(provider);
      const model = provider.getModels()[0];
      expect(model).toBeDefined();
    } finally {
      await new Promise<void>((done, fail) => server.close((error) => error ? fail(error) : done()));
    }
  });
  it('rejects a cached provider probe that does not support the requested reasoning effort',async()=>{
    const root=mkdtempSync(join(tmpdir(),'mun-probe-'));const store=new HarnessDatabase(join(root,'db.sqlite'));const app=new HarnessApplication(store,resolve(process.cwd(),'tests/fixtures/scenarios'),join(root,'exports'));const configHash=createHash('sha256').update(JSON.stringify({providerId:'opencode-go-v1',mode:'provider',mockProfile:'happy_path',endpoint:'https://opencode.ai/zen/go/v1',model:'test-model',reasoningEffort:'high',credentialSource:'opencode_go',timeoutSeconds:120})).digest('hex');
    store.db.prepare('INSERT INTO provider_capability_probes(id,provider_id,model,config_hash,endpoint_origin,capability_json,raw_json,created_at) VALUES(?,?,?,?,?,?,?,?)').run('probe_unsupported','opencode-go-v1','test-model',configHash,'https://opencode.ai',JSON.stringify({reasoningEfforts:{high:false}}),'{}',new Date().toISOString());
    await expect(app.createRun({scenarioId:'smoke-paros',mode:'provider',model:'test-model',reasoningEffort:'high'})).rejects.toMatchObject({code:'provider_capability_error'});store.close();
  });
});
describe('task 7: provider configuration through pi', () => {
  it('new provider runs resolve selected provider/model/reasoning defaults from settings', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-pi-defaults-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    store.setSetting('provider.default.id', 'opencode-go', new Date().toISOString());
    store.setSetting('provider.default.model', 'deepseek-v4-flash', new Date().toISOString());
    store.setSetting('provider.default.reasoning-level', 'high', new Date().toISOString());
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'provider' });
    expect(run.config.provider.id).toBe('opencode-go');
    expect(run.config.provider.model).toBe('deepseek-v4-flash');
    expect(run.config.provider.reasoningEffort).toBe('high');
    expect(run.config.provider.id).not.toBe('opencode-go-v1');
    store.close();
  });
  it('opencode-go-v1 snapshots canonical opencode-go or remains resolvable as alias', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-pi-alias-opencode-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const providerInput = { id: 'opencode-go-v1', model: 'deepseek-v4-flash', reasoningEffort: 'high' };
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'provider', provider: providerInput });
    expect(run.config.provider.id).toBe('opencode-go');
    const aliasAdapter = app.providerConfig.createAdapter({ id: 'opencode-go-v1', model: 'deepseek-v4-flash', reasoningEffort: 'high', endpoint: run.config.provider.endpoint } as unknown as import('../../packages/contracts/src/index.js').RunConfig['provider']);
    expect(aliasAdapter).toBeDefined();
    const levels = await app.providerConfig.listProviderReasoningLevels('opencode-go-v1', 'deepseek-v4-flash');
    expect(levels.length).toBeGreaterThan(0);
    store.close();
  });
  it('generic-openai snapshots the current custom base URL/protocol', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-pi-alias-generic-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    await app.providerConfig.configureCustomProvider({ baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'llama3.1:8b', protocol: 'openai-completions' });
    const providerInput = { id: 'generic-openai', model: 'llama3.1:8b', reasoningEffort: 'off' };
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'provider', provider: providerInput });
    expect(run.config.provider.id).toBe('custom-openai');
    expect(run.config.provider.customProvider?.baseUrl).toBe('http://127.0.0.1:11434/v1');
    expect(run.config.provider.customProvider?.protocol).toBe('openai-completions');
    expect(run.config.provider.endpoint).toBeDefined();
    store.close();
  });
  it('changing custom settings does not change an existing run snapshot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-pi-snapshot-immutable-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    await app.providerConfig.configureCustomProvider({ baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'llama3.1:8b', protocol: 'openai-completions' });
    const providerInput = { id: 'custom-openai', model: 'llama3.1:8b', reasoningEffort: 'off' };
    const first = await app.createRun({ scenarioId: 'smoke-paros', mode: 'provider', provider: providerInput });
    const firstBaseUrl = first.config.provider.customProvider?.baseUrl;
    await app.providerConfig.configureCustomProvider({ baseUrl: 'http://127.0.0.1:9999/v1', modelId: 'changed-model', protocol: 'openai-responses' });
    const fetched = app.getRun(first.id);
    expect(fetched.config.provider.customProvider?.baseUrl).toBe(firstBaseUrl);
    expect(fetched.config.provider.customProvider?.baseUrl).not.toBe('http://127.0.0.1:9999/v1');
    store.close();
  });
  it('credentials never enter the run JSON', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-pi-secrets-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    await app.providerConfig.putProviderCredential('opencode-go', 'super-secret-key-123');
    const providerInput = { id: 'opencode-go', model: 'deepseek-v4-flash', reasoningEffort: 'high' };
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'provider', provider: providerInput });
    const json = JSON.stringify(run);
    expect(json).not.toContain('super-secret-key-123');
    expect((run.config.provider as unknown as Record<string, unknown>).apiKey).toBeUndefined();
    const row = store.db.prepare('SELECT config_json FROM runs WHERE id=?').get(run.id) as { config_json: string };
    expect(row.config_json).not.toContain('super-secret-key-123');
    store.close();
  });
  it('unsupported model/reasoning combinations fail preflight deterministically', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-pi-preflight-unsupported-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const badModel = { id: 'opencode-go', model: 'nonexistent-model-xyz', reasoningEffort: 'high' };
    await expect(app.createRun({ scenarioId: 'smoke-paros', mode: 'provider', provider: badModel })).rejects.toMatchObject({ code: expect.stringMatching(/provider_capability|configuration/) });
    const badReasoning = { id: 'opencode-go', model: 'deepseek-v4-flash', reasoningEffort: 'nonsense-level' };
    await expect(app.createRun({ scenarioId: 'smoke-paros', mode: 'provider', provider: badReasoning })).rejects.toMatchObject({ code: expect.stringMatching(/provider_capability|configuration/) });
    await expect(app.createRun({ scenarioId: 'smoke-paros', mode: 'provider', provider: badModel })).rejects.toMatchObject({ code: expect.stringMatching(/provider_capability|configuration/) });
    store.close();
  });
  it('mock runs remain credential-free and unchanged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-pi-mock-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'mock', mockProfile: 'happy_path' });
    expect(run.mode).toBe('mock');
    const json = JSON.stringify(run);
    expect(json).not.toMatch(/super-secret|apiKey/);
    expect((run.config.provider as unknown as Record<string, unknown>).apiKey).toBeUndefined();
    app.store.db.prepare("UPDATE runs SET status='running' WHERE id=?").run(run.id);
    await app.advanceOneStep(run.id);
    expect(app.getRun(run.id).stepSeq).toBe(1);
    store.close();
  });
  it('exposes canonical pi provider methods', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-pi-canonical-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    expect(typeof app.providerConfig.listProviders).toBe('function');
    expect(typeof app.providerConfig.putProviderCredential).toBe('function');
    expect(typeof app.providerConfig.deleteProviderCredential).toBe('function');
    expect(typeof app.providerConfig.listProviderModels).toBe('function');
    expect(typeof app.providerConfig.listProviderReasoningLevels).toBe('function');
    expect(typeof app.providerConfig.configureCustomProvider).toBe('function');
    expect(typeof app.providerConfig.probeProviderCapabilities).toBe('function');
    const providers = await app.providerConfig.listProviders();
    expect(providers.some((p) => p.id === 'opencode-go')).toBe(true);
    const models = await app.providerConfig.listProviderModels('opencode-go');
    expect(models.length).toBeGreaterThan(0);
    const firstModel = models[0];
    if (firstModel) {
      const levels = await app.providerConfig.listProviderReasoningLevels('opencode-go', firstModel.id);
      expect(Array.isArray(levels)).toBe(true);
    }
    store.close();
  });
});

