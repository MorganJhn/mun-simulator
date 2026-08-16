/**
 * `@deepseek-ai/dsh-web-search-exa`: registers an Exa-backed `WebSearchProvider`
 * with `ctx.web`. A function/namespace plugin (NOT a default-export service):
 * a search provider does not own the `ctx.web` key — it registers INTO the
 * seam's provider registry, exactly as `@deepseek-ai/dsh-web-search-deepseek`
 * does. The key is owned by `@deepseek-ai/dsh-web`.
 *
 * The config surface mirrors the canonical Exa Search API Reference:
 * `type` (current values, plus legacy `keyword`/`neural`), `numResults`,
 * `contents.maxAgeHours`, `includeDomains`/`excludeDomains`, `category`,
 * `startPublishedDate`/`endPublishedDate`, `moderation`, `userLocation`,
 * `systemPrompt` + `outputSchema` for synthesized output, and
 * `livecrawlTimeout`. Zero-config defaults come from the credentials service
 * or the launching environment (`$EXA_API_KEY`, `$EXA_BASE_URL`).
 * @module @deepseek-ai/dsh-web-search-exa
 */
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { type ExaCategory, type ExaLegacySearchType, type ExaSearchType } from './provider.js';
export { EXA_CATEGORIES, EXA_DEFAULT_BASE_URL, EXA_DEFAULT_LIVECRAWL_TIMEOUT_MS, EXA_LEGACY_SEARCH_TYPES, EXA_PROVIDER_ID, EXA_SEARCH_TYPES, ExaSearchProvider, } from './provider.js';
export type { ExaCategory, ExaLegacySearchType, ExaSearchProviderOptions, ExaSearchType } from './provider.js';
/** Cordis plugin name used by loader diagnostics. */
export declare const name = "web-search-exa";
/** The web seam this provider registers into. */
export declare const inject: string[];
/** Settings namespace carrying this provider's endpoint, mode, filters, and key reference. */
export declare const WEB_SEARCH_EXA_SETTINGS_NAMESPACE: import("@deepseek-ai/dsh-settings").SettingsNamespace;
/** Plugin config (all optional — `apply` fills env-var and constant defaults). */
export interface Config {
    /** Literal Exa API key; prefer {@link apiKeyEnv} so no secret enters configuration files. */
    apiKey?: string;
    /** Credential reference resolved for each search; defaults to `EXA_API_KEY`. */
    apiKeyEnv?: string;
    /** Endpoint base; `/search` is appended. Defaults to the public API, then `$EXA_BASE_URL`. */
    baseURL?: string;
    /** Retrieval mode sent as Exa's `type`. Defaults to `auto`; legacy `keyword`/`neural` accepted. */
    searchType?: ExaSearchType | ExaLegacySearchType;
    /** Default result count when a request carries no `maxResults` (1-100). */
    numResults?: number;
    /** Max allowed age of cached content in hours; `0` = always livecrawl, `-1` = never. */
    maxAgeHours?: number;
    /** Timeout for livecrawling in milliseconds. Defaults to 10000. */
    livecrawlTimeout?: number;
    /** Only return results from these domains. */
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
    moderation?: boolean;
    /** Two-letter ISO country code (e.g. `"US"`). */
    userLocation?: string;
    /** Instructions guiding synthesized output (used with `outputSchema`). */
    systemPrompt?: string;
    /** JSON schema (any object) controlling the shape of `output.content`. */
    outputSchema?: unknown;
}
export declare const Config: z<Config>;
/** Register the Exa search provider with `ctx.web`. */
export declare function apply(ctx: Context, config: Config): void;
