import { boundResults, clampMaxResults, httpJson, isoDateOf, requireEnv, recencyStartDate, snippetOf } from './shared.js';
import { WebSearchConfigurationError, type WebSearchAdapter } from './types.js';

/** Exa — neural/semantic web search with inline content extraction
 * (POST /search). Key: EXA_API_KEY. */
export const exaAdapter: WebSearchAdapter = {
  id: 'exa',
  title: 'Exa',
  envKey: 'EXA_API_KEY',
  async search(input) {
    const apiKey = input.apiKey ?? requireEnv('EXA_API_KEY');
    const maxResults = clampMaxResults(input.maxResults);
    const body: Record<string, unknown> = {
      query: input.query,
      numResults: maxResults,
      type: 'auto',
      ...(input.includeContent === true ? { contents: { text: { maxCharacters: 2_000, includeHtml: false } } } : {}),
      ...(input.recency === undefined ? {} : { startPublishedDate: recencyStartDate(input.recency) }),
    };
    const { status, body: raw } = await httpJson('https://api.exa.ai/search', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': apiKey }, body, timeoutMs: input.timeoutMs ?? 30_000, ...(input.signal === undefined ? {} : { signal: input.signal }) });
    if (status < 200 || status >= 300) throw new Error(`Exa search failed: HTTP ${status}`);
    const results = (raw as { results?: Array<Record<string, unknown>> } | undefined)?.results ?? [];
    return boundResults('exa', results.map((item) => {
      const highlights = (item.highlights as Array<unknown> | undefined) ?? [];
      return {
        title: String(item.title ?? 'Untitled'),
        url: String(item.url ?? ''),
        snippet: snippetOf(String(highlights[0] ?? item.text ?? '')),
        ...(isoDateOf(String(item.publishedDate ?? '')) === undefined ? {} : { publishedDate: isoDateOf(String(item.publishedDate ?? ''))! }),
        ...(input.includeContent === true && typeof item.text === 'string' ? { content: item.text } : {}),
      };
    }), maxResults);
  },
};

/** Tavily — agent-shaped search with page content (POST /search; the key
 * travels in the request body). Key: TAVILY_API_KEY. */
export const tavilyAdapter: WebSearchAdapter = {
  id: 'tavily',
  title: 'Tavily',
  envKey: 'TAVILY_API_KEY',
  async search(input) {
    const apiKey = input.apiKey ?? requireEnv('TAVILY_API_KEY');
    const maxResults = clampMaxResults(input.maxResults);
    const days = input.recency === undefined ? undefined : input.recency === 'day' ? 1 : input.recency === 'week' ? 7 : input.recency === 'month' ? 30 : 365;
    const body: Record<string, unknown> = {
      api_key: apiKey,
      query: input.query,
      max_results: maxResults,
      search_depth: input.includeContent === true ? 'advanced' : 'basic',
      include_answer: false,
      include_raw_content: false,
      ...(days === undefined ? {} : { days }),
    };
    const { status, body: raw } = await httpJson('https://api.tavily.com/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body, timeoutMs: input.timeoutMs ?? 30_000, ...(input.signal === undefined ? {} : { signal: input.signal }) });
    if (status < 200 || status >= 300) throw new Error(`Tavily search failed: HTTP ${status}`);
    const results = (raw as { results?: Array<Record<string, unknown>> } | undefined)?.results ?? [];
    return boundResults('tavily', results.map((item) => ({
      title: String(item.title ?? 'Untitled'),
      url: String(item.url ?? ''),
      snippet: snippetOf(String(item.content ?? '')),
      ...(isoDateOf(String(item.published_date ?? '')) === undefined ? {} : { publishedDate: isoDateOf(String(item.published_date ?? ''))! }),
      ...(input.includeContent === true && typeof item.content === 'string' ? { content: item.content } : {}),
    })), maxResults);
  },
};

/** Brave Search — independent index, keyed by header. Key: BRAVE_API_KEY. */
export const braveAdapter: WebSearchAdapter = {
  id: 'brave',
  title: 'Brave Search',
  envKey: 'BRAVE_API_KEY',
  async search(input) {
    const apiKey = input.apiKey ?? requireEnv('BRAVE_API_KEY');
    const maxResults = clampMaxResults(input.maxResults);
    const params = new URLSearchParams({ q: input.query, count: String(maxResults), search_lang: 'en', country: 'all' });
    if (input.recency !== undefined) {
      params.set('freshness', input.recency === 'day' ? 'pd' : input.recency === 'week' ? 'pw' : input.recency === 'month' ? 'pm' : 'py');
    }
    const { status, body: raw } = await httpJson(`https://api.search.brave.com/res/v1/web/search?${params.toString()}`, { headers: { accept: 'application/json', 'x-subscription-token': apiKey }, timeoutMs: input.timeoutMs ?? 30_000, ...(input.signal === undefined ? {} : { signal: input.signal }) });
    if (status < 200 || status >= 300) throw new Error(`Brave search failed: HTTP ${status}`);
    const results = ((raw as { web?: { results?: Array<Record<string, unknown>> } } | undefined)?.web?.results) ?? [];
    return boundResults('brave', results.map((item) => ({
      title: String(item.title ?? 'Untitled'),
      url: String(item.url ?? ''),
      snippet: snippetOf(String(item.description ?? '')),
      ...(isoDateOf(String(item.age ?? item.page_age ?? '')) === undefined ? {} : { publishedDate: isoDateOf(String(item.age ?? item.page_age ?? ''))! }),
    })), maxResults);
  },
};

/** Serper — Google SERP JSON, cheapest managed option. Key: SERPER_API_KEY. */
export const serperAdapter: WebSearchAdapter = {
  id: 'serper',
  title: 'Serper',
  envKey: 'SERPER_API_KEY',
  async search(input) {
    const apiKey = input.apiKey ?? requireEnv('SERPER_API_KEY');
    const maxResults = clampMaxResults(input.maxResults);
    const { status, body: raw } = await httpJson('https://google.serper.dev/search', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': apiKey }, body: { q: input.query, num: maxResults, gl: 'us', hl: 'en' }, timeoutMs: input.timeoutMs ?? 30_000, ...(input.signal === undefined ? {} : { signal: input.signal }) });
    if (status < 200 || status >= 300) throw new Error(`Serper search failed: HTTP ${status}`);
    const results = (raw as { organic?: Array<Record<string, unknown>> } | undefined)?.organic ?? [];
    return boundResults('serper', results.map((item) => ({
      title: String(item.title ?? 'Untitled'),
      url: String(item.link ?? ''),
      snippet: snippetOf(String(item.snippet ?? '')),
      ...(isoDateOf(String(item.date ?? '')) === undefined ? {} : { publishedDate: isoDateOf(String(item.date ?? ''))! }),
    })), maxResults);
  },
};

/** Firecrawl — search + crawl-to-markdown. Key: FIRECRAWL_API_KEY. */
export const firecrawlAdapter: WebSearchAdapter = {
  id: 'firecrawl',
  title: 'Firecrawl',
  envKey: 'FIRECRAWL_API_KEY',
  async search(input) {
    const apiKey = input.apiKey ?? requireEnv('FIRECRAWL_API_KEY');
    const maxResults = clampMaxResults(input.maxResults);
    const { status, body: raw } = await httpJson('https://api.firecrawl.dev/v1/search', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }, body: { query: input.query, limit: maxResults, lang: 'en' }, timeoutMs: input.timeoutMs ?? 30_000, ...(input.signal === undefined ? {} : { signal: input.signal }) });
    if (status < 200 || status >= 300) throw new Error(`Firecrawl search failed: HTTP ${status}`);
    const results = (raw as { data?: Array<Record<string, unknown>> } | undefined)?.data ?? [];
    return boundResults('firecrawl', results.map((item) => ({
      title: String(item.title ?? 'Untitled'),
      url: String(item.url ?? ''),
      snippet: snippetOf(String(item.description ?? ((item.metadata as Record<string, unknown> | undefined)?.title) ?? '')),
    })), maxResults);
  },
};

/** SearXNG — self-hosted metasearch, keyless. Base URL: SEARXNG_BASE_URL;
 * optional token: SEARXNG_API_KEY. */
export const searxngAdapter: WebSearchAdapter = {
  id: 'searxng',
  title: 'SearXNG (self-hosted)',
  baseUrlEnvKey: 'SEARXNG_BASE_URL',
  async search(input) {
    const baseUrl = (input.baseUrl ?? process.env.SEARXNG_BASE_URL?.trim() ?? '').replace(/\/+$/, '');
    if (!baseUrl) throw new WebSearchConfigurationError('The SEARXNG_BASE_URL environment variable is not set.');
    const maxResults = clampMaxResults(input.maxResults);
    const params = new URLSearchParams({ q: input.query, format: 'json' });
    const { status, body: raw } = await httpJson(`${baseUrl}/search?${params.toString()}`, {
      headers: process.env.SEARXNG_API_KEY?.trim() ? { authorization: `Bearer ${process.env.SEARXNG_API_KEY.trim()}` } : {},
      timeoutMs: input.timeoutMs ?? 30_000,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (status < 200 || status >= 300) throw new Error(`SearXNG search failed: HTTP ${status}`);
    const results = (raw as { results?: Array<Record<string, unknown>> } | undefined)?.results ?? [];
    return boundResults('searxng', results.map((item) => ({
      title: String(item.title ?? 'Untitled'),
      url: String(item.url ?? ''),
      snippet: snippetOf(String(item.content ?? '')),
      ...(isoDateOf(String(item.publishedDate ?? item.published_date ?? '')) === undefined ? {} : { publishedDate: isoDateOf(String(item.publishedDate ?? item.published_date ?? ''))! }),
    })), maxResults);
  },
};
