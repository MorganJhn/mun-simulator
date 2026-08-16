import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebError } from '@deepseek-ai/dsh-web';
import { EXA_CATEGORIES, EXA_DEFAULT_BASE_URL, EXA_SEARCH_TYPES, ExaSearchProvider, mapExaResult, mapExaResponse } from '../src/provider.js';
import type { ExaSearchResponse } from '../src/types.js';

/** A canned Exa response with two highlight-carrying results and one snippet-less result. */
const cannedResponse: ExaSearchResponse = {
  requestId: 'mock-1',
  searchType: 'auto',
  results: [
    {
      url: 'https://exa.example/one',
      title: 'One',
      highlights: ['snippet one'],
      publishedDate: '2024-01-15T00:00:00.000Z',
    },
    {
      url: 'https://exa.example/two',
      title: 'Two',
      highlights: ['snippet two', 'second snippet'],
    },
    { url: 'https://exa.example/no-snippet', title: 'No Snippet' },
  ],
  output: {
    content: {
      summary: 'synthesized summary',
      models: [{ name: 'model-a' }],
    },
    grounding: [
      { field: 'summary', citations: [{ url: 'https://exa.example/one' }], confidence: 'high' },
    ],
  },
  costDollars: { total: 0.007 },
};

describe('mapExaResult', () => {
  it('maps highlight, title, and publishedDate into a source', () => {
    const source = mapExaResult(cannedResponse.results![0]!);
    expect(source).toEqual({
      url: 'https://exa.example/one',
      title: 'One',
      snippet: 'snippet one',
      publishedAt: '2024-01-15T00:00:00.000Z',
    });
  });

  it('returns undefined for a snippet-less result (seam must not invent snippets)', () => {
    expect(mapExaResult(cannedResponse.results![2]!)).toBeUndefined();
  });

  it('picks the first non-blank highlight', () => {
    const source = mapExaResult({ url: 'https://exa.example/x', highlights: ['', '   ', 'real highlight'] });
    expect(source?.snippet).toBe('real highlight');
  });
});

describe('mapExaResponse', () => {
  it('drops snippet-less entries and serializes object output.content as pretty JSON', () => {
    const result = mapExaResponse(cannedResponse);
    expect(result.sources.map((s) => s.url)).toEqual([
      'https://exa.example/one',
      'https://exa.example/two',
    ]);
    expect(result.truncated).toBe(false);
    expect(result.content).toContain('"summary": "synthesized summary"');
    // Grounding data is not re-inlined into content; sources carry the citations.
    expect(result.content).not.toContain('grounding');
  });

  it('passes string output.content through unchanged', () => {
    const result = mapExaResponse({ output: { content: 'plain synthesized answer' }, results: [] });
    expect(result.content).toBe('plain synthesized answer');
  });

  it('omits content when output is absent', () => {
    const result = mapExaResponse({ results: [] });
    expect('content' in result).toBe(false);
  });
});

describe('ExaSearchProvider.available()', () => {
  const base = (): Parameters<typeof ExaSearchProvider.prototype.available> extends never ? unknown : ExaSearchProvider => {
    return new ExaSearchProvider(() => ({
      apiKey: 'key',
      baseURL: EXA_DEFAULT_BASE_URL,
      searchType: 'auto',
      livecrawlTimeout: 10000,
      moderation: false,
    }));
  };
  it('true with literal key and canonical defaults', () => {
    expect(base().available()).toBe(true);
  });
  it('false without any key source', () => {
    const provider = new ExaSearchProvider(() => ({
      baseURL: EXA_DEFAULT_BASE_URL,
      searchType: 'auto',
      livecrawlTimeout: 10000,
      moderation: false,
    }));
    expect(provider.available()).toBe(false);
  });
  it('true when a resolver is present even without a literal key', () => {
    const provider = new ExaSearchProvider(() => ({
      resolveApiKey: async () => 'key-from-resolver',
      baseURL: EXA_DEFAULT_BASE_URL,
      searchType: 'auto',
      livecrawlTimeout: 10000,
      moderation: false,
    }));
    expect(provider.available()).toBe(true);
  });
  it('false for an unparseable base URL, a legacy-invalid type, a non-integer numResults, or a bad maxAgeHours', () => {
    const malformed = new ExaSearchProvider(() => ({
      apiKey: 'key',
      baseURL: 'not a url',
      searchType: 'auto',
      livecrawlTimeout: 10000,
      moderation: false,
    }));
    expect(malformed.available()).toBe(false);

    const badType = new ExaSearchProvider(() => ({
      apiKey: 'key',
      baseURL: EXA_DEFAULT_BASE_URL,
      searchType: 'bogus' as never,
      livecrawlTimeout: 10000,
      moderation: false,
    }));
    expect(badType.available()).toBe(false);

    const badCount = new ExaSearchProvider(() => ({
      apiKey: 'key',
      baseURL: EXA_DEFAULT_BASE_URL,
      searchType: 'auto',
      numResults: 1.5,
      livecrawlTimeout: 10000,
      moderation: false,
    }));
    expect(badCount.available()).toBe(false);

    const badAge = new ExaSearchProvider(() => ({
      apiKey: 'key',
      baseURL: EXA_DEFAULT_BASE_URL,
      searchType: 'auto',
      maxAgeHours: 1.5,
      livecrawlTimeout: 10000,
      moderation: false,
    }));
    expect(badAge.available()).toBe(false);

    const badCategory = new ExaSearchProvider(() => ({
      apiKey: 'key',
      baseURL: EXA_DEFAULT_BASE_URL,
      searchType: 'auto',
      category: 'bogus' as never,
      livecrawlTimeout: 10000,
      moderation: false,
    }));
    expect(badCategory.available()).toBe(false);
  });
});

describe('ExaSearchProvider.search()', () => {
  const fetchMock = vi.fn();
  const originalFetch = globalThis.fetch;

  const makeProvider = (
    overrides: Partial<{
      apiKey: string;
      resolveApiKey: () => Promise<string | undefined>;
      baseURL: string;
      searchType: string;
      numResults?: number;
      maxAgeHours?: number;
      includeDomains?: string[];
      excludeDomains?: string[];
      category?: string;
      startPublishedDate?: string;
      endPublishedDate?: string;
      moderation?: boolean;
      userLocation?: string;
      systemPrompt?: string;
      outputSchema?: unknown;
      recordRequest?: (request: { endpoint: string; body: Record<string, unknown> }) => void;
    }> = {},
  ): ExaSearchProvider => {
    return new ExaSearchProvider(() => ({
      apiKey: overrides.apiKey ?? 'test-key',
      baseURL: overrides.baseURL ?? EXA_DEFAULT_BASE_URL,
      searchType: (overrides.searchType ?? 'auto') as never,
      ...(overrides.numResults !== undefined ? { numResults: overrides.numResults } : {}),
      ...(overrides.maxAgeHours !== undefined ? { maxAgeHours: overrides.maxAgeHours } : {}),
      ...(overrides.includeDomains !== undefined ? { includeDomains: overrides.includeDomains } : {}),
      ...(overrides.excludeDomains !== undefined ? { excludeDomains: overrides.excludeDomains } : {}),
      ...(overrides.category !== undefined ? { category: overrides.category as never } : {}),
      ...(overrides.startPublishedDate !== undefined ? { startPublishedDate: overrides.startPublishedDate } : {}),
      ...(overrides.endPublishedDate !== undefined ? { endPublishedDate: overrides.endPublishedDate } : {}),
      moderation: overrides.moderation ?? false,
      ...(overrides.userLocation !== undefined ? { userLocation: overrides.userLocation } : {}),
      ...(overrides.systemPrompt !== undefined ? { systemPrompt: overrides.systemPrompt } : {}),
      ...(overrides.outputSchema !== undefined ? { outputSchema: overrides.outputSchema } : {}),
      livecrawlTimeout: 10000,
      ...(overrides.resolveApiKey !== undefined ? { resolveApiKey: overrides.resolveApiKey } : {}),
      ...(overrides.recordRequest !== undefined ? { recordRequest: overrides.recordRequest } : {}),
    }));
  };

  const okResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(okResponse(cannedResponse));
    globalThis.fetch = fetchMock;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('sends the canonical request: Bearer auth, highlights:true, type:auto, numResults from maxResults', async () => {
    const provider = makeProvider();
    await provider.search({ query: 'latest developments in LLMs', maxResults: 5 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${EXA_DEFAULT_BASE_URL}/search`);
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer test-key');
    const body = JSON.parse(init.body as string);
    expect(body.query).toBe('latest developments in LLMs');
    expect(body.type).toBe('auto');
    expect(body.contents).toEqual({ highlights: true });
    expect(body.numResults).toBe(5);
    expect(body.livecrawlTimeout).toBe(10000);
    // No legacy/deprecated knobs are sent.
    expect(body.contents.highlights).not.toHaveProperty('highlightsPerUrl');
    expect(body).not.toHaveProperty('useAutoprompt');
    expect(body).not.toHaveProperty('tokensNum');
  });

  it('omits numResults when neither request.maxResults nor config provides one', async () => {
    const provider = makeProvider();
    await provider.search({ query: 'q' });
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body).not.toHaveProperty('numResults');
  });

  it('falls back to configured numResults when the request has no maxResults', async () => {
    const provider = makeProvider({ numResults: 3 });
    await provider.search({ query: 'q' });
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.numResults).toBe(3);
  });

  it.each([0, -1, 24])('sends maxAgeHours=%i inside contents when configured', async (maxAgeHours) => {
    const provider = makeProvider({ maxAgeHours });
    await provider.search({ query: 'q' });
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.contents.maxAgeHours).toBe(maxAgeHours);
  });

  it('omits maxAgeHours when not configured (canonical default behavior)', async () => {
    const provider = makeProvider();
    await provider.search({ query: 'q' });
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.contents).toEqual({ highlights: true });
  });

  it('passes domain filters, category, date filters, moderation, userLocation, systemPrompt, and outputSchema through', async () => {
    const provider = makeProvider({
      searchType: 'deep',
      includeDomains: ['reuters.com', 'nytimes.com'],
      excludeDomains: ['pinterest.com'],
      category: 'news',
      startPublishedDate: '2025-01-01',
      endPublishedDate: '2026-01-01',
      moderation: true,
      userLocation: 'US',
      systemPrompt: 'Prefer official sources and avoid duplicate results',
      outputSchema: {
        type: 'object',
        required: ['models'],
        properties: { models: { type: 'array', items: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } } },
      },
    });
    await provider.search({ query: 'compare frontier models' });
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.type).toBe('deep');
    expect(body.includeDomains).toEqual(['reuters.com', 'nytimes.com']);
    expect(body.excludeDomains).toEqual(['pinterest.com']);
    expect(body.category).toBe('news');
    expect(body.startPublishedDate).toBe('2025-01-01');
    expect(body.endPublishedDate).toBe('2026-01-01');
    expect(body.moderation).toBe(true);
    expect(body.userLocation).toBe('US');
    expect(body.systemPrompt).toBe('Prefer official sources and avoid duplicate results');
    expect(body.outputSchema.type).toBe('object');
  });

  it('omits moderation when false (canonical default)', async () => {
    const provider = makeProvider();
    await provider.search({ query: 'q' });
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body).not.toHaveProperty('moderation');
  });

  it('surfaces synthesized output.content on the result, and lets the seam truncate', async () => {
    const provider = makeProvider();
    const result = await provider.search({ query: 'q', maxResults: 1 });
    expect(result.content).toContain('"summary"');
    // The provider reports truncated:false; the seam owns truncation.
    expect(result.truncated).toBe(false);
    expect(result.sources).toHaveLength(2);
  });

  it('resolves the key through the resolver when no literal is set', async () => {
    const provider = makeProvider({ apiKey: '', resolveApiKey: async () => 'resolved-key' });
    await provider.search({ query: 'q' });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer resolved-key');
  });

  it('throws WEB_PROVIDER_CREDENTIAL_MISSING when no key source yields a value', async () => {
    const provider = makeProvider({ apiKey: '', resolveApiKey: async () => undefined });
    await expect(provider.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_CREDENTIAL_MISSING' });
  });

  it.each([400, 401, 422, 429, 500])('maps HTTP %i to WEB_PROVIDER_ERROR with the canonical error detail', async (status) => {
    fetchMock.mockResolvedValue(okResponse({ error: `exa says ${status}` }, status));
    const provider = makeProvider();
    await expect(provider.search({ query: 'q' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: `exa says ${status}`,
    });
  });

  it('falls back to a generic message when the error body is not JSON', async () => {
    fetchMock.mockResolvedValue(new Response('rate limited', { status: 429 }));
    const provider = makeProvider();
    await expect(provider.search({ query: 'q' })).rejects.toMatchObject({
      code: 'WEB_PROVIDER_ERROR',
      message: 'Exa API error (HTTP 429)',
    });
  });

  it('maps caller cancellation to WEB_ABORTED', async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = makeProvider();
    await expect(provider.search({ query: 'q' }, controller.signal)).rejects.toMatchObject({ code: 'WEB_ABORTED' });
  });

  it('maps network failures to WEB_PROVIDER_ERROR', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const provider = makeProvider();
    await expect(provider.search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' });
  });

  it('rejects HTTP redirects (redirect:error) so the key is never forwarded elsewhere', async () => {
    const provider = makeProvider({ baseURL: 'https://open-redirect.example' });
    fetchMock.mockRejectedValue(new TypeError('redirect'));
    await expect(provider.search({ query: 'q' })).rejects.toBeInstanceOf(WebError);
  });

  it('records the endpoint and secret-free request body via recordRequest', async () => {
    const recorded: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
    const provider = makeProvider({ outputSchema: { type: 'object' }, recordRequest: (r) => recorded.push(r) });
    await provider.search({ query: 'q', maxResults: 2 });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.endpoint).toBe(`${EXA_DEFAULT_BASE_URL}/search`);
    expect(recorded[0]!.body.query).toBe('q');
    expect(JSON.stringify(recorded[0]!.body)).not.toContain('test-key');
  });
});

describe('canonical vocabulary constants', () => {
  it('exposes the six current search types in guide order', () => {
    expect(EXA_SEARCH_TYPES).toEqual(['auto', 'fast', 'instant', 'deep-lite', 'deep', 'deep-reasoning']);
  });

  it('exposes the six canonical categories', () => {
    expect(EXA_CATEGORIES).toEqual(['company', 'people', 'publication', 'news', 'personal site', 'financial report']);
  });
});