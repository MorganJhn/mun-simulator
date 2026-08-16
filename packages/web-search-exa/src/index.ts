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
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { installSettingsSection, settingsNamespace } from '@deepseek-ai/dsh-settings';
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment';
import {
  EXA_CATEGORIES,
  EXA_DEFAULT_BASE_URL,
  EXA_DEFAULT_LIVECRAWL_TIMEOUT_MS,
  EXA_LEGACY_SEARCH_TYPES,
  EXA_SEARCH_TYPES,
  ExaSearchProvider,
  type ExaCategory,
  type ExaLegacySearchType,
  type ExaSearchProviderOptions,
  type ExaSearchType,
} from './provider.js';

export {
  EXA_CATEGORIES,
  EXA_DEFAULT_BASE_URL,
  EXA_DEFAULT_LIVECRAWL_TIMEOUT_MS,
  EXA_LEGACY_SEARCH_TYPES,
  EXA_PROVIDER_ID,
  EXA_SEARCH_TYPES,
  ExaSearchProvider,
} from './provider.js';
export type { ExaCategory, ExaLegacySearchType, ExaSearchProviderOptions, ExaSearchType } from './provider.js';

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-exa';

/** The web seam this provider registers into. */
export const inject = ['web'];

/** Environment variable naming the credential, also the settings-section default reference. */
const DEFAULT_API_KEY_ENV = 'EXA_API_KEY';

/** Environment variable naming this provider's endpoint base (rare; defaults otherwise). */
const SEARCH_BASE_URL_ENV = 'EXA_BASE_URL';

/** Settings namespace carrying this provider's endpoint, mode, filters, and key reference. */
export const WEB_SEARCH_EXA_SETTINGS_NAMESPACE = settingsNamespace('web-search-exa');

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

export const Config: z<Config> = z.object({
  // Declared here rather than only at the use site: a configuration surface
  // renders the resolved section, so a default the schema does not carry reads
  // there as no value at all.
  apiKey: z.string().role('secret'),
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV),
  baseURL: z.string(),
  searchType: z.union([...EXA_SEARCH_TYPES, ...EXA_LEGACY_SEARCH_TYPES]).default('auto'),
  numResults: z.number().step(1).min(1),
  maxAgeHours: z.number().step(1),
  livecrawlTimeout: z.number().step(1).min(1).default(EXA_DEFAULT_LIVECRAWL_TIMEOUT_MS),
  includeDomains: z.array(z.string()),
  excludeDomains: z.array(z.string()),
  category: z.union([...EXA_CATEGORIES]),
  startPublishedDate: z.string(),
  endPublishedDate: z.string(),
  moderation: z.boolean().default(false),
  userLocation: z.string(),
  systemPrompt: z.string(),
  outputSchema: z.any(),
});

/**
 * Project one resolved section into the options the provider serves its next
 * search with. Environment fallbacks stay here rather than in the provider:
 * every value it reads is already fully defaulted.
 * @param ctx - plugin context supplying the credential and environment planes.
 * @param config - the currently authoritative section.
 * @returns options for one search.
 */
function resolveOptions(ctx: Context, config: Config): ExaSearchProviderOptions {
  const apiKeyEnv = credentialRef(config.apiKeyEnv ?? DEFAULT_API_KEY_ENV);
  const literalApiKey = config.apiKey !== undefined && config.apiKey.length > 0 ? config.apiKey : undefined;
  return {
    ...(literalApiKey === undefined ? {} : { apiKey: literalApiKey }),
    resolveApiKey: async () => {
      const credentials = ctx.get('credentials');
      if (credentials !== undefined) return (await credentials.resolve(apiKeyEnv))?.value;
      // Without the seam the environment is the whole credential plane.
      const ambient = launchEnvironmentOf(ctx).get(apiKeyEnv);
      return ambient !== undefined && ambient.value.length > 0 ? ambient.value : undefined;
    },
    apiKeyEnv,
    baseURL: config.baseURL ?? launchEnvironmentOf(ctx).get(SEARCH_BASE_URL_ENV)?.value ?? EXA_DEFAULT_BASE_URL,
    searchType: config.searchType ?? 'auto',
    ...(config.numResults !== undefined ? { numResults: config.numResults } : {}),
    ...(config.maxAgeHours !== undefined ? { maxAgeHours: config.maxAgeHours } : {}),
    livecrawlTimeout: config.livecrawlTimeout ?? EXA_DEFAULT_LIVECRAWL_TIMEOUT_MS,
    ...(config.includeDomains !== undefined ? { includeDomains: config.includeDomains } : {}),
    ...(config.excludeDomains !== undefined ? { excludeDomains: config.excludeDomains } : {}),
    ...(config.category !== undefined ? { category: config.category } : {}),
    ...(config.startPublishedDate !== undefined ? { startPublishedDate: config.startPublishedDate } : {}),
    ...(config.endPublishedDate !== undefined ? { endPublishedDate: config.endPublishedDate } : {}),
    moderation: config.moderation ?? false,
    ...(config.userLocation !== undefined ? { userLocation: config.userLocation } : {}),
    ...(config.systemPrompt !== undefined ? { systemPrompt: config.systemPrompt } : {}),
    ...(config.outputSchema !== undefined ? { outputSchema: config.outputSchema } : {}),
    recordRequest: (request) => {
      ctx.get('agents')?.currentInitiator()?.session.append('web/exa-search-request', request);
    },
  };
}

/** Register the Exa search provider with `ctx.web`. */
export function apply(ctx: Context, config: Config): void {
  let current: () => Config = () => config;
  installSettingsSection(ctx, WEB_SEARCH_EXA_SETTINGS_NAMESPACE, Config, config, {
    setSource: (source) => {
      current = source;
    },
    onChange: () => {},
  });
  ctx.web.registerSearchProvider(new ExaSearchProvider(() => resolveOptions(ctx, current())));
}