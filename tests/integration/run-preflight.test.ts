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
});
