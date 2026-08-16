/**
 * `ExaSearchProvider`: a `WebSearchProvider` backed by the Exa search API
 * (`POST /search`), adapted to the canonical Exa "Search API Reference" for
 * coding agents. It maps the first non-blank highlight to `snippet`, maps
 * `publishedDate` to `publishedAt`, drops entries without a snippet, and
 * surfaces synthesized `output.content` (from `outputSchema`) as the seam's
 * `content`.
 *
 * Request construction follows the canonical parameter set: `type` (current
 * values `auto | fast | instant | deep-lite | deep | deep-reasoning`;
 * `keyword`/`neural` are accepted as legacy), `contents.highlights: true`.
 * plus the optional `maxAgeHours`, `numResults`, domain filters, `category`,
 * date filters, `moderation`, `userLocation`, `systemPrompt`, `outputSchema`,
 * and `livecrawlTimeout`. Auth uses the canonical `Authorization: Bearer`
 * header (the older `x-api-key` header is not sent).
 * @module @deepseek-ai/dsh-web-search-exa/provider
 */
import type { WebSearchProvider, WebSearchRequest, WebSearchResult, WebSearchSource } from '@deepseek-ai/dsh-web';
import type { ExaResult, ExaSearchResponse } from './types.js';
/** Stable id this provider registers under. */
export declare const EXA_PROVIDER_ID = "exa";
/** Default Exa search endpoint; `/search` is the operation. */
export declare const EXA_DEFAULT_BASE_URL = "https://api.exa.ai";
/** Current canonical search types (the guide's Search Type Reference). */
export declare const EXA_SEARCH_TYPES: readonly ["auto", "fast", "instant", "deep-lite", "deep", "deep-reasoning"];
export type ExaSearchType = (typeof EXA_SEARCH_TYPES)[number];
/** Legacy type values the canonical guide still accepts but no longer recommends. */
export declare const EXA_LEGACY_SEARCH_TYPES: readonly ["keyword", "neural"];
export type ExaLegacySearchType = (typeof EXA_LEGACY_SEARCH_TYPES)[number];
/** Canonical category filters. Note: `company`/`people` disable date filters and `excludeDomains`. */
export declare const EXA_CATEGORIES: readonly ["company", "people", "publication", "news", "personal site", "financial report"];
export type ExaCategory = (typeof EXA_CATEGORIES)[number];
/** Default `contents.livecrawlTimeout` in milliseconds (canonical default `10000`). */
export declare const EXA_DEFAULT_LIVECRAWL_TIMEOUT_MS = 10000;
/** Options the provider serves its next search with (snapshotted per call). */
export interface ExaSearchProviderOptions {
    /** Literal API key; wins over `resolveApiKey`. Empty/absent → provider unavailable unless a resolver exists. */
    apiKey?: string;
    /** Async credential resolver (credentials service or launch environment). */
    resolveApiKey?: () => Promise<string | undefined>;
    /** Credential reference name, used by error messages. */
    apiKeyEnv?: string;
    /** Endpoint base; `/search` is appended. */
    baseURL: string;
    /** Retrieval mode sent as Exa's `type`. */
    searchType: ExaSearchType | ExaLegacySearchType;
    /** Default result count when a request carries no `maxResults`. */
    numResults?: number;
    /** Max allowed age of cached content in hours; `0` = always livecrawl, `-1` = never. */
    maxAgeHours?: number;
    /** Livecrawl timeout in milliseconds (canonical `contents.livecrawlTimeout`). */
    livecrawlTimeout: number;
    /** Only return results from these domains (max 1200; supports path prefixes and `*.sub` wildcards). */
    includeDomains?: string[];
    /** Exclude results from these domains. */
    excludeDomains?: string[];
    /** Canonical category filter. */
    category?: ExaCategory;
    /** ISO-8601 date; only links published after this date. */
    startPublishedDate?: string;
    /** ISO-8601 date; only links published before this date. */
    endPublishedDate?: string;
    /** Filter unsafe content from results. */
    moderation: boolean;
    /** Two-letter ISO country code (e.g. `"US"`). */
    userLocation?: string;
    /** Instructions guiding synthesized output (used with `outputSchema`). */
    systemPrompt?: string;
    /** JSON schema controlling the shape of `output.content`. */
    outputSchema?: unknown;
    /** Log-only request recorder (endpoint + secret-free body). */
    recordRequest?: (request: {
        endpoint: string;
        body: Record<string, unknown>;
    }) => void;
}
/**
 * Map one Exa result to a normalized source, or `undefined` when it carries no
 * portable snippet (an entry with no highlight is dropped — the seam has no
 * other field to derive a snippet from, and inventing one would lie).
 *
 * @param result - one entry of Exa's `results[]`.
 * @returns the normalized source, or `undefined` when the entry has no non-blank highlight.
 */
export declare function mapExaResult(result: ExaResult): WebSearchSource | undefined;
/**
 * Map one Exa search response envelope to a normalized search result.
 *
 * `content` is set when `outputSchema` (or a `deep` variant) produced
 * synthesized `output.content`: strings pass through; objects/arrays are
 * serialized as pretty JSON so the seam's optional `content` field carries
 * the synthesized answer. `sources[]` comes from `results[]` (snippet-less
 * entries dropped via {@link mapExaResult}). The web service owns the final
 * `maxResults` truncation, so this provider reports `truncated: false`.
 *
 * @param response - the parsed `POST /search` response body.
 * @returns the normalized result.
 */
export declare function mapExaResponse(response: ExaSearchResponse): WebSearchResult;
/** The Exa-backed search provider; HTTP redirects fail as `WEB_PROVIDER_ERROR`. */
export declare class ExaSearchProvider implements WebSearchProvider {
    private readonly resolveOptions;
    readonly id = "exa";
    /**
     * @param resolveOptions - the options for the NEXT operation, snapshotted
     *   once at each operation's entry so one search never mixes two settings
     *   sections. A thunk rather than a value because the plugin's settings
     *   section can change between searches, and re-registering the provider to
     *   carry a new endpoint would make the seam's selection observable to the
     *   user as a flicker.
     */
    constructor(resolveOptions: () => ExaSearchProviderOptions);
    available(): boolean;
    search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>;
    /**
     * Resolve one operation's credential without retaining it on the provider.
     * @param options - the caller's snapshot, so the key and the endpoint it is
     *   sent to come from one section.
     * @param signal - abort signal for the surrounding search.
     * @returns the resolved key.
     */
    private resolveApiKey;
}
