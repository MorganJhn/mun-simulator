import { describe, expect, it, beforeAll } from 'vitest';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { buildServer } from '../../apps/api/src/server.js';
import { BUNDLED_EMBEDDING_MODEL } from '../../packages/application/src/source-search/model.js';
import type { EmbeddingRuntime, IndexableSource, EmbeddedSource } from '../../packages/application/src/source-search/types.js';

const OPERATOR_TOKEN = 'source-index-api-operator';
process.env.MUN_OPERATOR_TOKEN = OPERATOR_TOKEN;

class FakeRuntime implements EmbeddingRuntime {
  readonly model = BUNDLED_EMBEDDING_MODEL;
  shouldFail = false;
  async embedQuery(text: string): Promise<Float32Array> {
    if (this.shouldFail) throw new Error('simulated query failure');
    const v = new Float32Array(384);
    v[0] = 1;
    return v;
  }
  async embedSource(source: IndexableSource): Promise<EmbeddedSource> {
    if (this.shouldFail) throw new Error('synthetic embedding failure');
    const v = new Float32Array(384);
    v[0] = 1;
    return {
      sourceHash: source.hash,
      segments: [
        {
          sourceChunkIndex: source.chunks[0]?.index ?? 0,
          segmentIndex: 0,
          startOffset: 0,
          endOffset: source.text.length,
          text: source.text,
          vector: v,
        },
      ],
    };
  }
  async close(): Promise<void> {}
}

function boot(fake?: FakeRuntime) {
  const root = mkdtempSync(join(tmpdir(), 'src-api-'));
  const scenarioRoot = join(root, 'scenarios');
  cpSync(resolve(process.cwd(), 'tests/fixtures/scenarios'), scenarioRoot, { recursive: true });
  const store = new HarnessDatabase(join(root, 'db.sqlite'));
  const app = new HarnessApplication(
    store,
    scenarioRoot,
    join(root, 'exports'),
    undefined,
    fake ? { embeddingRuntime: fake as unknown as EmbeddingRuntime } : {},
  );
  const server = buildServer(app);
  return { root, store, app: app as unknown as HarnessApplication & { sourceIndex: { waitForIdle: () => Promise<void> } }, server, fake };
}

describe('source index preflight API', () => {
  it('exposes config, missing->indexing->ready polling, 403 and 404', async () => {
    const fake = new FakeRuntime();
    const { root, store, app, server } = boot(fake);

    const config = await server.inject({
      method: 'GET',
      url: '/api/v1/source-search/config',
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    expect(config.statusCode).toBe(200);
    expect(config.json()).toMatchObject({
      selectedModelId: 'builtin-minilm-l6-v2',
      choices: [
        { id: 'builtin-minilm-l6-v2', availability: 'available', selected: true },
        { id: 'local-model', availability: 'coming_soon', selected: false },
        { id: 'inference-provider', availability: 'coming_soon', selected: false },
      ],
    });

    const before = await server.inject({
      method: 'GET',
      url: '/api/v1/scenarios/smoke-paros/source-index',
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({ state: 'missing', scenarioId: 'smoke-paros' });

    const scheduled = await server.inject({
      method: 'POST',
      url: '/api/v1/scenarios/smoke-paros/source-index',
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    expect(scheduled.statusCode).toBe(202);
    expect(scheduled.json()).toMatchObject({ state: 'indexing', scenarioId: 'smoke-paros' });

    await app.sourceIndex.waitForIdle();

    const ready = await server.inject({
      method: 'GET',
      url: '/api/v1/scenarios/smoke-paros/source-index',
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toMatchObject({ state: 'ready', indexedResources: expect.any(Number) });

    // 403 without token
    const noAuth = await server.inject({ method: 'GET', url: '/api/v1/source-search/config' });
    expect([403, 401, 400]).toContain(noAuth.statusCode);
    const noAuthIndex = await server.inject({ method: 'GET', url: '/api/v1/scenarios/smoke-paros/source-index' });
    expect([403, 401, 400]).toContain(noAuthIndex.statusCode);

    // 404 unknown scenario
    const unknown = await server.inject({
      method: 'GET',
      url: '/api/v1/scenarios/does-not-exist-xyz/source-index',
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    expect(unknown.statusCode).toBe(404);
    const unknownPost = await server.inject({
      method: 'POST',
      url: '/api/v1/scenarios/does-not-exist-xyz/source-index',
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    expect(unknownPost.statusCode).toBe(404);

    await server.close();
    await app.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }, 30_000);

  it('save does not fail when indexing fails (fail-open)', async () => {
    const fake = new FakeRuntime();
    fake.shouldFail = true;
    const { root, store, app, server } = boot(fake);

    // fetch existing draft via app to build a new scenario payload
    const base = app.getScenarioDraft('smoke-paros');
    const cloneId = `clone-fail-${Date.now()}`;
    // smoke-paros draft lacks background-guide/rules-excerpt when round-tripped via scenarioToEditorDraft; add them to satisfy validation
    const hasBg = base.resources.some((r) => r.id === 'background-guide');
    const hasRules = base.resources.some((r) => r.id === 'rules-excerpt');
    const extras: typeof base.resources = [];
    if (!hasBg) extras.push({ id: 'background-guide', title: 'Background guide', publisher: 'Scenario author', publishedDate: '2024-12-31', sourceUrl: 'local:harness/background-guide', origin: 'harness' as const, retrievedDate: '2024-12-31', knowledgeDate: '2024-12-31', documentType: 'guide', text: '# Background guide\n\nDefine issue.' });
    if (!hasRules) extras.push({ id: 'rules-excerpt', title: 'Rules', publisher: 'Scenario author', publishedDate: '2024-12-31', sourceUrl: 'local:harness/rules', origin: 'harness' as const, retrievedDate: '2024-12-31', knowledgeDate: '2024-12-31', documentType: 'rules', text: '# Rules\n\nDefine procedure.' });
    const clone = { ...base, id: cloneId, title: `Clone ${cloneId}`, resources: [...base.resources, ...extras] };
    // editor validation uses SLUG (hyphens only) for attendance types; normalize underscore ids from legacy fixtures
    const rc: any = (clone as any).procedure?.rollCall;
    if (rc?.attendanceTypes) {
      rc.attendanceTypes = rc.attendanceTypes.map((t: any) => ({ ...t, id: String(t.id).replaceAll('_', '-') }));
      if (rc.defaultsByDelegationType) {
        const fixed: Record<string,string> = {};
        for (const [k,v] of Object.entries(rc.defaultsByDelegationType as Record<string,string>)) fixed[k] = String(v).replaceAll('_','-');
        rc.defaultsByDelegationType = fixed;
      }
    }

    const saved = await server.inject({
      method: 'POST',
      url: '/api/v1/scenarios',
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
      payload: clone,
    });
    // scenario save itself must succeed despite embedding failure
    expect(saved.statusCode).toBe(201);
    expect(saved.json()).toMatchObject({ id: cloneId });

    // wait for background indexing attempt to settle
    await app.sourceIndex.waitForIdle();

    const status = await server.inject({
      method: 'GET',
      url: `/api/v1/scenarios/${cloneId}/source-index`,
      headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ state: 'failed' });
    expect((status.json() as { error?: string }).error).toBeTruthy();

    await server.close();
    await app.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }, 30_000);
});
