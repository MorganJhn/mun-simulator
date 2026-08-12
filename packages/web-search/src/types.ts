/**
 * §web-search: provider-neutral web search for delegate research.
 *
 * The harness bundles a single `web_search` tool whose backend is a
 * swappable provider. Every adapter normalizes to the same result shape;
 * credentials resolve environment-first (EXA_API_KEY and friends) and fall
 * back to the operator-configured settings credential (migration 052) at
 * call time. They are never logged, never echoed to the browser, and never
 * exported — §audit SEC-01. Operators may pick a provider per scenario via
 * tool_policy.configurations, or let the client auto-select the first
 * configured provider.
 */

export const WEB_SEARCH_PROVIDER_IDS = ['exa', 'tavily', 'brave', 'serper', 'firecrawl', 'searxng'] as const;
export type WebSearchProviderId = (typeof WEB_SEARCH_PROVIDER_IDS)[number];

export interface WebSearchQuery {
  query: string;
  /** Result count cap; adapters clamp to 1..10. */
  maxResults?: number;
  /** Request inline page content where the provider supports it. */
  includeContent?: boolean;
  /** Recency filter: day | week | month | year. Providers without a
   * native mapping ignore it. */
  recency?: 'day' | 'week' | 'month' | 'year';
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  /** Provider-reported publish/age date, when available. */
  publishedDate?: string;
  /** Bounded page content when includeContent was honored. */
  content?: string;
}

export interface WebSearchResponse {
  provider: WebSearchProviderId;
  /** True when the query reached the provider. */
  ok: boolean;
  results: WebSearchResultItem[];
  /** Provider-supplied diagnostics (never credentials). */
  providerNote?: string;
}

/** Raised for operator-side configuration problems (unknown provider or no
 * provider configured). These are NOT retryable — no amount of re-calling
 * will fix them. */
export class WebSearchConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebSearchConfigurationError';
  }
}

export interface WebSearchAdapter {
  readonly id: WebSearchProviderId;
  readonly title: string;
  /** API-key env var; undefined for keyless providers. */
  readonly envKey?: string;
  /** Base-url env var for self-hosted providers (SearXNG). */
  readonly baseUrlEnvKey?: string;
  /** apiKey carries the resolved credential (environment wins, settings
   * credential is the fallback); when absent the adapter falls back to its
   * own environment variable. baseUrl carries the SearXNG instance URL the
   * same way. */
  search(input: WebSearchQuery & { signal?: AbortSignal; timeoutMs?: number; apiKey?: string; baseUrl?: string }): Promise<WebSearchResponse>;
}
