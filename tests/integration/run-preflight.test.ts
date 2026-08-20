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
    await expect(app.createRun({ scenarioId: 'smoke-paros', mode: 'provider', model: 'deepseek-v4-flash', reasoningEffort: 'high' }))
      .rejects.toMatchObject({ code: 'provider_profile_invalid' });

    // Nothing durably bootstrapped.
    const rows = store.db.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number };
    expect(rows.n).toBe(0);
    store.close();
  });
});
describe('task 7: run preflight through pi', () => {
  it('fails preflight for unknown provider id deterministically', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join, resolve } = await import('node:path');
    const { HarnessDatabase } = await import('../../packages/persistence/src/index.js');
    const { HarnessApplication } = await import('../../packages/application/src/index.js');
    const root = mkdtempSync(join(tmpdir(), 'mun-preflight-unknown-provider-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    const bad = { id: 'not-a-provider', model: 'any-model', reasoningEffort: 'high' } as unknown as { id: string; model: string; reasoningEffort: string };
    await expect(app.createRun({ scenarioId: 'smoke-paros', mode: 'provider', provider: bad })).rejects.toMatchObject({ code: expect.stringMatching(/provider_capability|configuration|extension_missing/) });
    store.close();
  });
  it('snapshots do not leak credentials and custom config is immutable', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join, resolve } = await import('node:path');
    const { HarnessDatabase } = await import('../../packages/persistence/src/index.js');
    const { HarnessApplication } = await import('../../packages/application/src/index.js');
    const root = mkdtempSync(join(tmpdir(), 'mun-preflight-snapshot-secrets-'));
    const store = new HarnessDatabase(join(root, 'db.sqlite'));
    const app = new HarnessApplication(store, resolve(process.cwd(), 'tests/fixtures/scenarios'), join(root, 'exports'));
    await app.providerConfig.configureCustomProvider({ baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'llama3.1:8b', protocol: 'openai-completions' });
    await app.providerConfig.putProviderCredential('custom-openai', 'custom-secret-never-leak');
    const providerInput = { id: 'custom-openai', model: 'llama3.1:8b', reasoningEffort: 'off' } as unknown as { id: string; model: string; reasoningEffort: string };
    const run = await app.createRun({ scenarioId: 'smoke-paros', mode: 'provider', provider: providerInput });
    const json = JSON.stringify(run);
    expect(json).not.toContain('custom-secret-never-leak');
    const row = store.db.prepare('SELECT config_json FROM runs WHERE id=?').get(run.id) as { config_json: string };
    expect(row.config_json).not.toContain('custom-secret-never-leak');
    // mutate custom config after run, original snapshot unchanged
    await app.providerConfig.configureCustomProvider({ baseUrl: 'http://127.0.0.1:9999/v1', modelId: 'other-model', protocol: 'openai-responses' });
    const fetched = app.getRun(run.id);
    expect(fetched.config.provider.customProvider?.baseUrl).toBe('http://127.0.0.1:11434/v1');
    store.close();
  });
});

