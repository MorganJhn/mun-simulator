import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';

describe('§21: run dependency preflight', () => {
  it('rejects an unconfigured delegation-type provider profile BEFORE the run commits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-preflight-'));
    // A scenario whose delegation type requires a provider profile that is not configured.
    const scenarioRoot = join(root, 'scenarios');
    cpSync(resolve(process.cwd(), 'tests/fixtures/scenarios/smoke-paros'), join(scenarioRoot, 'smoke-paros'), { recursive: true });
    const yamlPath = join(scenarioRoot, 'smoke-paros', 'scenario.yaml');
    writeFileSync(yamlPath, `${readFileSync(yamlPath, 'utf8')}\ndelegation_types:\n  - id: member-state\n    provider_profile_id: missing-profile\n`, 'utf8');

    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, scenarioRoot, join(root, 'exports'));
    // Cache a capability probe so preflight gets past ensureProviderProbe
    // (no network) and reaches the profile resolution step.
    const configHash = createHash('sha256').update(JSON.stringify({ providerId: 'opencode-go-v1', mode: 'provider', mockProfile: 'happy_path', endpoint: 'https://opencode.ai/zen/go/v1', model: 'test-model', reasoningEffort: 'high', credentialSource: 'opencode_go', credentialProfileId: null, timeoutSeconds: 120 })).digest('hex');
    store.db.prepare('INSERT INTO provider_capability_probes(id,provider_id,model,config_hash,endpoint_origin,capability_json,raw_json,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run('probe_preflight', 'opencode-go-v1', 'test-model', configHash, 'https://opencode.ai', JSON.stringify({ reasoningEfforts: { high: true } }), '{}', new Date().toISOString());

    await expect(app.createRun({ scenarioId: 'smoke-paros', mode: 'provider', model: 'test-model', reasoningEffort: 'high' }))
      .rejects.toMatchObject({ code: 'provider_profile_invalid' });

    // Nothing durably bootstrapped.
    const rows = store.db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number };
    expect(rows.n).toBe(0);
    store.close();
  });

  it('probes the effective routed provider profile BEFORE the run commits (§audit 39)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mun-preflight-'));
    const scenarioRoot = join(root, 'scenarios');
    cpSync(resolve(process.cwd(), 'tests/fixtures/scenarios/smoke-paros'), join(scenarioRoot, 'smoke-paros'), { recursive: true });
    const yamlPath = join(scenarioRoot, 'smoke-paros', 'scenario.yaml');
    writeFileSync(yamlPath, `${readFileSync(yamlPath, 'utf8')}\ndelegation_types:\n  - id: member-state\n    provider_profile_id: routed-profile\n`, 'utf8');
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, scenarioRoot, join(root, 'exports'));
    const hashFor = (model: string, reasoningEffort: string) => createHash('sha256').update(JSON.stringify({ providerId: 'opencode-go-v1', mode: 'provider', mockProfile: 'happy_path', endpoint: 'https://opencode.ai/zen/go/v1', model, reasoningEffort, credentialSource: 'opencode_go', credentialProfileId: null, timeoutSeconds: 120 })).digest('hex');
    const saveProbe = (id: string, model: string, reasoningEffort: string, supported: boolean) => store.db.prepare('INSERT INTO provider_capability_probes(id,provider_id,model,config_hash,endpoint_origin,capability_json,raw_json,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, 'opencode-go-v1', model, hashFor(model, reasoningEffort), 'https://opencode.ai', JSON.stringify({ reasoningEfforts: { [reasoningEffort]: supported } }), '{}', new Date().toISOString());
    saveProbe('probe_base', 'test-model', 'high', true);
    saveProbe('probe_routed', 'routed-model', 'low', false);
    const previous = process.env.MUN_MODEL_PROVIDER_PROFILE_ROUTED_PROFILE;
    process.env.MUN_MODEL_PROVIDER_PROFILE_ROUTED_PROFILE = JSON.stringify({ model: 'routed-model', reasoningEffort: 'low' });
    try {
      await expect(app.createRun({ scenarioId: 'smoke-paros', mode: 'provider', model: 'test-model', reasoningEffort: 'high' }))
        .rejects.toMatchObject({ code: 'provider_capability_error' });
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM runs').get()).toMatchObject({ n: 0 });
    } finally {
      if (previous === undefined) delete process.env.MUN_MODEL_PROVIDER_PROFILE_ROUTED_PROFILE;
      else process.env.MUN_MODEL_PROVIDER_PROFILE_ROUTED_PROFILE = previous;
      store.close();
    }
  });
});
