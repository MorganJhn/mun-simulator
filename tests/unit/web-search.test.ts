/**
 * §web-search: provider adapters normalize to one shape, credentials never
 * leave the environment, output is bounded, and the client auto-detects or
 * resolves an explicit provider. Also covers the catalog registration and
 * the scenario-level gating (tool_policy.enabled_tool_ids) that makes the
 * tool opt-in per scenario.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCoreExtensionRegistry } from '../../packages/extensions/src/index.js';
import { toolCatalogView } from '../../packages/application/src/execution/tool-catalog-view.js';
import { toolsAllowedForDelegation } from '../../packages/domain/src/scenario-policy.js';
import type { DelegateView, ToolName } from '../../packages/contracts/src/index.js';
import type { Scenario } from '../../packages/scenario/src/index.js';
import { WebSearchClient, WebSearchConfigurationError, createWebSearchClient, configuredProviderId, webSearchToolSchema } from '../../packages/web-search/src/index.js';
import { Value } from '@sinclair/typebox/value';

const ORIGINAL_ENV: Record<string, string | undefined> = {};

function captureEnv(...keys: string[]): void {
  for (const key of keys) ORIGINAL_ENV[key] = process.env[key];
}
function restoreEnv(...keys: string[]): void {
  for (const key of keys) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL_ENV[key];
  }
}

const SEARCH_ENV_KEYS = ['EXA_API_KEY', 'TAVILY_API_KEY', 'BRAVE_API_KEY', 'SERPER_API_KEY', 'FIRECRAWL_API_KEY', 'SEARXNG_BASE_URL', 'SEARXNG_API_KEY'];

function stubFetch(response: { status?: number; body?: unknown; text?: string }): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async () => new Response(JSON.stringify(response.body ?? {}), { status: response.status ?? 200, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', mock);
  return mock;
}

afterEach(() => {
  restoreEnv(...SEARCH_ENV_KEYS);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('web search adapters', () => {
  it('Exa: posts with x-api-key, requests content on demand, normalizes results', async () => {
    captureEnv('EXA_API_KEY');
    process.env.EXA_API_KEY = 'sk-exa';
    const fetchMock = stubFetch({
      body: { results: [{ title: 'Basel Convention', url: 'https://basel.int/', publishedDate: '2024-06-01T00:00:00Z', highlights: ['A long highlight'.repeat(50)], text: 'Page body text' }] },
    });
    const response = await new WebSearchClient({ provider: 'exa', maxResults: 6 }).search({ query: 'waste trade', includeContent: true, recency: 'month' });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('https://api.exa.ai/search');
    expect((init as RequestInit).headers).toMatchObject({ 'x-api-key': 'sk-exa' });
    const body = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
    expect(body.numResults).toBe(6);
    expect(body.contents).toEqual({ text: { maxCharacters: 2000, includeHtml: false } });
    expect(String(body.startPublishedDate)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(response.ok).toBe(true);
    expect(response.provider).toBe('exa');
    expect(response.results[0]).toMatchObject({ title: 'Basel Convention', url: 'https://basel.int/', publishedDate: '2024-06-01' });
    expect(response.results[0]!.snippet.length).toBeLessThanOrEqual(401);
    expect(response.results[0]!.content).toBe('Page body text');
  });

  it('Tavily: the key travels in the request body; content maps to snippet', async () => {
    captureEnv('TAVILY_API_KEY');
    process.env.TAVILY_API_KEY = 'tvly-x';
    const fetchMock = stubFetch({ body: { results: [{ title: 'T', url: 'https://t.example', content: 'Tavily snippet', published_date: '2025-03-15' }] } });
    const response = await new WebSearchClient({ provider: 'tavily' }).search({ query: 'plastic waste' });
    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
    expect(body.api_key).toBe('tvly-x');
    expect(body.search_depth).toBe('basic');
    expect(response.results[0]).toMatchObject({ title: 'T', url: 'https://t.example', snippet: 'Tavily snippet', publishedDate: '2025-03-15' });
  });

  it('Brave: key header, freshness mapping, independent-index results', async () => {
    captureEnv('BRAVE_API_KEY');
    process.env.BRAVE_API_KEY = 'bsa-key';
    const fetchMock = stubFetch({ body: { web: { results: [{ title: 'B', url: 'https://b.example', description: 'Brave snippet', age: '1 year old' }] } } });
    const response = await new WebSearchClient({ provider: 'brave' }).search({ query: 'e-waste', recency: 'day' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain('freshness=pd');
    expect((init as RequestInit).headers).toMatchObject({ 'x-subscription-token': 'bsa-key' });
    expect(response.results[0]).toMatchObject({ title: 'B', snippet: 'Brave snippet' });
  });

  it('Serper: Google organic results map link/snippet', async () => {
    captureEnv('SERPER_API_KEY');
    process.env.SERPER_API_KEY = 'sp-key';
    const fetchMock = stubFetch({ body: { organic: [{ title: 'S', link: 'https://s.example', snippet: 'Serper snippet' }] } });
    const response = await new WebSearchClient({ provider: 'serper' }).search({ query: 'waste trade' });
    const [, init] = fetchMock.mock.calls[0]!;
    expect((init as RequestInit).headers).toMatchObject({ 'x-api-key': 'sp-key' });
    expect(response.results[0]).toMatchObject({ title: 'S', url: 'https://s.example', snippet: 'Serper snippet' });
  });

  it('Firecrawl: bearer auth, data[].description maps to snippet', async () => {
    captureEnv('FIRECRAWL_API_KEY');
    process.env.FIRECRAWL_API_KEY = 'fc-key';
    const fetchMock = stubFetch({ body: { data: [{ title: 'F', url: 'https://f.example', description: 'Firecrawl snippet' }] } });
    const response = await new WebSearchClient({ provider: 'firecrawl' }).search({ query: 'waste' });
    const [, init] = fetchMock.mock.calls[0]!;
    expect((init as RequestInit).headers).toMatchObject({ authorization: 'Bearer fc-key' });
    expect(response.results[0]).toMatchObject({ title: 'F', snippet: 'Firecrawl snippet' });
  });

  it('SearXNG: self-hosted base URL from env, format=json, no key needed', async () => {
    captureEnv('SEARXNG_BASE_URL');
    process.env.SEARXNG_BASE_URL = 'http://127.0.0.1:8080';
    const fetchMock = stubFetch({ body: { results: [{ title: 'X', url: 'https://x.example', content: 'SearXNG snippet' }] } });
    const response = await new WebSearchClient({ provider: 'searxng' }).search({ query: 'waste' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain('http://127.0.0.1:8080/search');
    expect(String(url)).toContain('format=json');
    expect((init as RequestInit).headers).not.toHaveProperty('authorization');
    expect(response.provider).toBe('searxng');
    expect(response.results[0]).toMatchObject({ title: 'X', snippet: 'SearXNG snippet' });
  });

  it('bounds result count and inline content budget', async () => {
    captureEnv('EXA_API_KEY');
    process.env.EXA_API_KEY = 'sk-exa';
    const longText = 'x'.repeat(8_000);
    stubFetch({ body: { results: Array.from({ length: 12 }, (_, index) => ({ title: `R${index}`, url: `https://r${index}.example`, text: longText })) } });
    const response = await new WebSearchClient({ provider: 'exa', maxResults: 4 }).search({ query: 'q', includeContent: true });
    expect(response.results).toHaveLength(4);
    const total = response.results.reduce((sum, item) => sum + (item.content ?? '').length, 0);
    expect(total).toBeLessThanOrEqual(16_000 + 4 * 4_000);
    expect(response.results.every((item) => (item.content ?? '').length <= 4_001)).toBe(true);
  });

  it('surfaces non-2xx responses as errors without leaking credentials', async () => {
    captureEnv('EXA_API_KEY');
    process.env.EXA_API_KEY = 'sk-exa';
    stubFetch({ status: 401, body: { error: 'invalid key' } });
    await expect(new WebSearchClient({ provider: 'exa' }).search({ query: 'q' })).rejects.toThrow('Exa search failed: HTTP 401');
  });
});

describe('web search client selection', () => {
  it('auto-selects the first configured provider in priority order', () => {
    captureEnv(...SEARCH_ENV_KEYS);
    delete process.env.EXA_API_KEY;
    process.env.SERPER_API_KEY = 'sp';
    expect(configuredProviderId()).toBe('serper');
    delete process.env.SERPER_API_KEY;
    process.env.SEARXNG_BASE_URL = 'http://localhost:8080';
    expect(configuredProviderId()).toBe('searxng');
  });

  it('throws a non-retryable configuration error when nothing is configured', () => {
    captureEnv(...SEARCH_ENV_KEYS);
    for (const key of SEARCH_ENV_KEYS) delete process.env[key];
    const client = createWebSearchClient({});
    expect(() => client.resolveAdapter()).toThrow(WebSearchConfigurationError);
    expect(() => client.resolveAdapter()).toThrow(/EXA_API_KEY/);
  });

  it('rejects an unknown explicit provider', () => {
    const client = createWebSearchClient({ provider: 'askjeeves' });
    expect(() => client.resolveAdapter()).toThrow(WebSearchConfigurationError);
  });

  it('normalizes operator configuration from scenario tool_policy keys', async () => {
    captureEnv('TAVILY_API_KEY');
    process.env.TAVILY_API_KEY = 'tvly-x';
    const fetchMock = stubFetch({ body: { results: [] } });
    const client = createWebSearchClient({ provider: 'tavily', max_results: 3, include_content: true, timeout_seconds: 5 });
    await client.search({ query: 'q' });
    const [, init] = fetchMock.mock.calls[0]!;
    const body = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
    expect(body.max_results).toBe(3);
    expect(body.search_depth).toBe('advanced');
  });

  it('uses the operator-configured settings credential when the environment key is absent', async () => {
    captureEnv(...SEARCH_ENV_KEYS);
    for (const key of SEARCH_ENV_KEYS) delete process.env[key];
    const fetchMock = stubFetch({ body: { results: [] } });
    const client = createWebSearchClient({ provider: 'exa' }, { resolveSetting: (settingId) => (settingId === 'websearch.exa.api-key' ? 'sk-settings-exa' : undefined) });
    await client.search({ query: 'q' });
    const [, init] = fetchMock.mock.calls[0]!;
    expect((init as RequestInit).headers).toMatchObject({ 'x-api-key': 'sk-settings-exa' });
  });

  it('prefers the environment key over the settings credential', async () => {
    captureEnv('EXA_API_KEY');
    process.env.EXA_API_KEY = 'sk-env-exa';
    const fetchMock = stubFetch({ body: { results: [] } });
    const client = createWebSearchClient({ provider: 'exa' }, { resolveSetting: () => 'sk-settings-exa' });
    await client.search({ query: 'q' });
    const [, init] = fetchMock.mock.calls[0]!;
    expect((init as RequestInit).headers).toMatchObject({ 'x-api-key': 'sk-env-exa' });
  });

  it('auto-selects a provider whose settings credential exists even without environment keys', () => {
    captureEnv(...SEARCH_ENV_KEYS);
    for (const key of SEARCH_ENV_KEYS) delete process.env[key];
    const client = createWebSearchClient({}, { resolveSetting: (settingId) => (settingId === 'websearch.tavily.api-key' ? 'tvly-settings' : undefined) });
    expect(client.providerId).toBe('tavily');
  });

  it('resolves the SearXNG base URL from the settings store when the environment is absent', async () => {
    captureEnv(...SEARCH_ENV_KEYS);
    for (const key of SEARCH_ENV_KEYS) delete process.env[key];
    const fetchMock = stubFetch({ body: { results: [] } });
    const client = createWebSearchClient({ provider: 'searxng' }, { resolveSetting: (settingId) => (settingId === 'websearch.searxng.base-url' ? 'http://searx.local:8888' : undefined) });
    await client.search({ query: 'q' });
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/^http:\/\/searx\.local:8888\/search/);
  });

  it('still fails with a configuration error when neither environment nor settings provide a key', async () => {
    captureEnv(...SEARCH_ENV_KEYS);
    for (const key of SEARCH_ENV_KEYS) delete process.env[key];
    const client = createWebSearchClient({ provider: 'exa' }, { resolveSetting: () => undefined });
    await expect(client.search({ query: 'q' })).rejects.toThrow(WebSearchConfigurationError);
    await expect(client.search({ query: 'q' })).rejects.toThrow(/EXA_API_KEY/);
  });

  it('validates tool arguments against the bundled schema', () => {
    expect(Value.Check(webSearchToolSchema, { query: 'waste trade', max_results: 5, include_content: true, recency: 'week' })).toBe(true);
    expect(Value.Check(webSearchToolSchema, { query: '' })).toBe(false);
    expect(Value.Check(webSearchToolSchema, { query: 'q', max_results: 11 })).toBe(false);
    expect(Value.Check(webSearchToolSchema, { query: 'q', recency: 'decade' })).toBe(false);
  });
});

describe('catalog registration and scenario gating', () => {
  const scenario = (enabledToolIds: string[]): Scenario => ({
    id: 'fixture',
    name: 'Fixture',
    committee: 'Fixture Committee',
    agenda: 'Fixture agenda',
    knowledgeDate: '2025-01-01',
    defaultSeed: 'fixture',
    delegations: ['China', 'Germany', 'Nigeria'],
    delegateProfiles: [
      { id: 'china', country: 'China', displayName: 'China', fictional: false, delegationTypeId: 'member-state', stance: '', behaviorProfile: '', publicMetadata: {} },
      { id: 'germany', country: 'Germany', displayName: 'Germany', fictional: false, delegationTypeId: 'member-state', stance: '', behaviorProfile: '', publicMetadata: {} },
      { id: 'nigeria', country: 'Nigeria', displayName: 'Nigeria', fictional: false, delegationTypeId: 'member-state', stance: '', behaviorProfile: '', publicMetadata: {} },
    ],
    delegationTypes: [{ id: 'member-state', name: 'Member state', description: '', rights: { speak: true, propose_motion: true, raise_point: true, join_informal_session: true, author_document: true, sponsor_document: true, sign_document: true, present_document: true, procedural_vote: true, substantive_vote: true, abstain: true, veto: false, chair: false, rapporteur_record: false }, toolPolicy: { grantedToolIds: [], deniedToolIds: [], budgets: {} } }],
    procedureComponents: [],
    toolPolicy: { enabledToolIds, budgets: {}, configurations: {} },
    requiredExtensions: [],
    prompts: { protocol: '', assignment: '', preparation: '', conference: '' },
    allowedTools: ['search_sources'],
    procedure: {
      allowedMotionTypes: ['moderated_caucus'],
      allowPointsOfInformation: false,
      fallbackCaucus: { topic: 'T', totalDurationSeconds: 300, speakerTimeSeconds: 60 },
      precedence: [],
      configuration: { moderatedCaucus: { minTotalSeconds: 60, maxTotalSeconds: 1200, minSpeakerSeconds: 15, maxSpeakerSeconds: 180, minimumCompleteSlots: 1 }, unmoderatedCaucus: { minTotalSeconds: 60, maxTotalSeconds: 1500 }, consultationOfWhole: { minTotalSeconds: 60, maxTotalSeconds: 1800, minTurnSeconds: 15, maxTurnSeconds: 180 } },
      completion: { maxSessions: 2 },
      cotwEmptyFloor: 'allow_one_retry',
      presentation: { presentationSeconds: 180, questionSeconds: 30, maxQuestions: 3, answerMode: 'lead_sponsor' },
    },
    runDefaults: {
      documentTemplateIds: { position_paper: 't', working_paper: 't', draft_resolution: 't' },
      messaging: { enabled: true, mode: 'round_robin', intervalTurns: 6 },
      diplomacy: { enabled: true, intervalTurns: 8, delegatesPerRound: 3 },
      limits: { preparationContinuations: 16, preparationGeneratedTokens: 48000, sourceReads: 12, bankCodePoints: 16000, notebookCodePoints: 8000, conferenceContinuations: 8, speechRate: 130 },
      providerResilience: { maxAttempts: 3, streamingIdleTimeoutSeconds: 60 },
    },
    conferenceSchedule: { sessions: [] },
    draftResolutionPolicy: { maxActiveDraftResolutions: 2, minSponsors: 1, minSignatories: { mode: 'percentage', percentage: 20 }, requiredPreambulatoryClauses: 1, requiredOperativeClauses: 1 },
    backgroundGuide: 'bg',
    rulesExcerpt: 'rules',
    sources: [],
    hash: 'fixture',
  });

  const delegate: DelegateView = { id: 'del_1', country: 'China', rosterPosition: 1, speakingCount: 0 };

  it('registers web_search as a bundled extension tool with a provider dependency', () => {
    const registry = createCoreExtensionRegistry();
    const tool = registry.tool('web.search');
    expect(tool).toBeDefined();
    expect(tool!.manifest).toMatchObject({ name: 'web_search', sideEffect: 'read', defaultEnabled: false, providerDependencyId: 'web.search-provider', category: 'research' });
    expect(tool!.handler).toBeTypeOf('function');
    expect(registry.toolProvider('web.search-provider')).toBeDefined();
    expect(registry.toolProvider('web.search-provider')!.factory({ provider: 'exa' })).toBeInstanceOf(WebSearchClient);
    expect(tool!.manifest.inputSchema).toBeDefined();
  });

  it('is gated by scenario tool_policy.enabled_tool_ids (opt-in per scenario)', () => {
    const catalog = toolCatalogView(createCoreExtensionRegistry());
    const before = toolsAllowedForDelegation(scenario(['core.tool.search-sources']), delegate, ['search_sources', 'web_search' as ToolName], catalog);
    expect(before).toEqual(['search_sources']);
    const after = toolsAllowedForDelegation(scenario(['core.tool.search-sources', 'web.search']), delegate, ['search_sources', 'web_search' as ToolName], catalog);
    expect(after).toEqual(['search_sources', 'web_search']);
  });

  it('is available to research and diplomacy opportunities in the default catalog', () => {
    const registry = createCoreExtensionRegistry();
    const manifest = registry.tool('web.search')!.manifest;
    expect(manifest.invocationReasons).toEqual(expect.arrayContaining(['preparation_research', 'backroom_diplomacy', 'crisis_response']));
    expect(manifest.invocationReasons).not.toContain('procedural_vote');
  });
});
