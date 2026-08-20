import { Type, type Static } from '@sinclair/typebox';
import { envIsSet, DEFAULT_MAX_RESULTS } from './shared.js';
import { braveAdapter, exaAdapter, firecrawlAdapter, searxngAdapter, serperAdapter, tavilyAdapter } from './adapters.js';
import { WEB_SEARCH_PROVIDER_IDS, WebSearchConfigurationError, type WebSearchAdapter, type WebSearchProviderId, type WebSearchQuery, type WebSearchResponse } from './types.js';

/** The web_search tool contract. Lives here (not in contracts/tools.ts)
 * because the tool is a bundled extension — availability is per-scenario
 * via tool_policy.enabled_tool_ids, not part of the core tool set. */
export const webSearchToolSchema = Type.Object(
  {
    query: Type.String({ minLength: 1, maxLength: 300 }),
    max_results: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 10 }), Type.String({ pattern: "^[0-9]+$" })])),
    include_content: Type.Optional(Type.Union([Type.Boolean(), Type.String({ pattern: "^(true|false|True|False|TRUE|FALSE)$" })])),
    recency: Type.Optional(
      Type.Union([
        Type.Literal('day'),
        Type.Literal('week'),
        Type.Literal('month'),
        Type.Literal('year'),
        Type.String({ pattern: "^([Dd][Aa][Yy]|[Ww][Ee][Ee][Kk]|[Mm][Oo][Nn][Tt][Hh]|[Yy][Ee][Aa][Rr])$" }),
      ]),
    ),
  },
  { additionalProperties: false },
);
export type WebSearchToolArguments = Static<typeof webSearchToolSchema>;

export const DEFAULT_WEB_SEARCH_ADAPTERS: WebSearchAdapter[] = [exaAdapter, tavilyAdapter, braveAdapter, serperAdapter, firecrawlAdapter, searxngAdapter];

/** Operator configuration for the web search tool provider, supplied via
 * scenario tool_policy.configurations['web.search-provider']. */
export interface WebSearchClientConfiguration {
  /** Explicit provider id; when omitted the first configured provider in
   * priority order (exa → tavily → brave → serper → firecrawl → searxng)
   * is auto-selected. */
  provider?: WebSearchProviderId;
  /** Default result cap for calls that omit max_results. */
  maxResults?: number;
  /** Default inline-content request. */
  includeContent?: boolean;
  /** Hard per-call timeout in seconds (1–120, default 30). */
  timeoutSeconds?: number;
}

export function isConfigured(adapter: WebSearchAdapter): boolean {
  if (adapter.envKey && envIsSet(adapter.envKey)) return true;
  if (adapter.baseUrlEnvKey && envIsSet(adapter.baseUrlEnvKey)) return true;
  return false;
}

export function configuredProviderId(): WebSearchProviderId | undefined {
  return DEFAULT_WEB_SEARCH_ADAPTERS.find((adapter) => isConfigured(adapter))?.id;
}

function normalizeConfiguration(configuration: Record<string, unknown>): WebSearchClientConfiguration {
  const provider = String(configuration.provider ?? '');
  const maxResults = Number(configuration.max_results ?? configuration.maxResults ?? DEFAULT_MAX_RESULTS);
  const includeContent = configuration.include_content === true || configuration.includeContent === true;
  const timeoutSeconds = Number(configuration.timeout_seconds ?? configuration.timeoutSeconds ?? 30);
  return {
    ...(provider && WEB_SEARCH_PROVIDER_IDS.includes(provider as WebSearchProviderId) ? { provider: provider as WebSearchProviderId } : {}),
    maxResults,
    includeContent,
    ...(Number.isFinite(timeoutSeconds) ? { timeoutSeconds: Math.min(Math.max(timeoutSeconds, 1), 120) } : {}),
  };
}

/** Server-side web search client. One instance per scenario configuration;
 * stateless apart from the resolved provider, so it is safe to share across
 * delegates and attempts. */
/** Server-side web search client. One instance per scenario configuration;
 * stateless apart from the resolved provider, so it is safe to share across
 * delegates and attempts. The optional resolveSetting callback supplies
 * operator-configured server-held settings (Settings page, migration 053);
 * environment variables always win over it. */
export class WebSearchClient {
  constructor(
    private readonly configuration: WebSearchClientConfiguration,
    private readonly adapters: WebSearchAdapter[] = DEFAULT_WEB_SEARCH_ADAPTERS,
    private readonly resolveSetting: ((settingId: string) => string | undefined) | undefined = undefined,
  ) {}

  /** Environment wins (same rule as the model-provider credential); the
   * operator-configured setting is the restart-safe fallback. Keyless
   * providers (SearXNG) resolve to undefined here. */
  private credentialFor(adapter: WebSearchAdapter): string | undefined {
    if (adapter.envKey) {
      const environmentValue = process.env[adapter.envKey]?.trim();
      if (environmentValue) return environmentValue;
    }
    return this.resolveSetting?.(`websearch.${adapter.id}.api-key`);
  }

  /** SearXNG base URL: environment first, then the operator setting. */
  private baseUrlFor(adapter: WebSearchAdapter): string | undefined {
    if (adapter.id !== 'searxng') return undefined;
    const environmentValue = process.env.SEARXNG_BASE_URL?.trim();
    if (environmentValue) return environmentValue;
    return this.resolveSetting?.('websearch.searxng.base-url');
  }

  resolveAdapter(): WebSearchAdapter {
    if (this.configuration.provider !== undefined) {
      const explicit = this.adapters.find((adapter) => adapter.id === this.configuration.provider);
      if (!explicit) throw new WebSearchConfigurationError(`Unknown web search provider: ${this.configuration.provider}.`);
      return explicit;
    }
    const auto = this.adapters.find((adapter) => isConfigured(adapter) || this.credentialFor(adapter) !== undefined || this.baseUrlFor(adapter) !== undefined);
    if (!auto) throw new WebSearchConfigurationError(`No web search provider is configured. Set one of: ${this.adapters.map((adapter) => adapter.envKey ?? adapter.baseUrlEnvKey).join(', ')}.`);
    return auto;
  }

  get providerId(): WebSearchProviderId {
    return this.resolveAdapter().id;
  }

  async search(input: WebSearchQuery & { signal?: AbortSignal }): Promise<WebSearchResponse> {
    const adapter = this.resolveAdapter();
    const apiKey = this.credentialFor(adapter);
    const baseUrl = this.baseUrlFor(adapter);
    return adapter.search({
      query: input.query,
      maxResults: input.maxResults ?? this.configuration.maxResults ?? DEFAULT_MAX_RESULTS,
      includeContent: input.includeContent ?? this.configuration.includeContent ?? false,
      timeoutMs: (this.configuration.timeoutSeconds ?? 30) * 1000,
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(input.recency === undefined ? {} : { recency: input.recency }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  }
}

export function createWebSearchClient(
  configuration: Record<string, unknown>,
  options: { resolveSetting?: (settingId: string) => string | undefined } = {},
): WebSearchClient {
  return new WebSearchClient(normalizeConfiguration(configuration), DEFAULT_WEB_SEARCH_ADAPTERS, options.resolveSetting);
}
