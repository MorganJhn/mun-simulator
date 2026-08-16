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

import {
  WebError,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResult,
  type WebSearchSource,
} from '@deepseek-ai/dsh-web';
import type { ExaError, ExaResult, ExaSearchResponse } from './types.js';

/** Stable id this provider registers under. */
export const EXA_PROVIDER_ID = 'exa';

/** Default Exa search endpoint; `/search` is the operation. */
export const EXA_DEFAULT_BASE_URL = 'https://api.exa.ai';

/** Current canonical search types (the guide's Search Type Reference). */
export const EXA_SEARCH_TYPES = ['auto', 'fast', 'instant', 'deep-lite', 'deep', 'deep-reasoning'] as const;
export type ExaSearchType = (typeof EXA_SEARCH_TYPES)[number];

/** Legacy type values the canonical guide still accepts but no longer recommends. */
export const EXA_LEGACY_SEARCH_TYPES = ['keyword', 'neural'] as const;
export type ExaLegacySearchType = (typeof EXA_LEGACY_SEARCH_TYPES)[number];

/** Canonical category filters. Note: `company`/`people` disable date filters and `excludeDomains`. */
export const EXA_CATEGORIES = ['company', 'people', 'publication', 'news', 'personal site', 'financial report'] as const;
export type ExaCategory = (typeof EXA_CATEGORIES)[number];

/** Default `contents.livecrawlTimeout` in milliseconds (canonical default `10000`). */
export const EXA_DEFAULT_LIVECRAWL_TIMEOUT_MS = 10000;

/** Attribution header sent on every request. Bump with the package version. */
const USER_AGENT = 'deepseek-harness/0.2.0';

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
  recordRequest?: (request: { endpoint: string; body: Record<string, unknown> }) => void;
}

/**
 * Map one Exa result to a normalized source, or `undefined` when it carries no
 * portable snippet (an entry with no highlight is dropped — the seam has no
 * other field to derive a snippet from, and inventing one would lie).
 *
 * @param result - one entry of Exa's `results[]`.
 * @returns the normalized source, or `undefined` when the entry has no non-blank highlight.
 */
export function mapExaResult(result: ExaResult): WebSearchSource | undefined {
  const snippet = result.highlights?.find((highlight) => highlight.trim().length > 0);
  if (snippet === undefined) return undefined;
  return {
    url: result.url,
    ...(result.title != null && result.title.length > 0 ? { title: result.title } : {}),
    snippet,
    ...(result.publishedDate != null && result.publishedDate.length > 0 ? { publishedAt: result.publishedDate } : {}),
  };
}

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
export function mapExaResponse(response: ExaSearchResponse): WebSearchResult {
  const content = synthesizeContent(response.output?.content);
  return {
    ...(content !== undefined ? { content } : {}),
    sources: (response.results ?? []).map(mapExaResult).filter((source): source is WebSearchSource => source !== undefined),
    truncated: false,
  };
}

/** Serialize synthesized `output.content` into the seam's `content` string, when present. */
function synthesizeContent(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.length > 0 ? raw : undefined;
  if (raw === undefined || raw === null) return undefined;
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return undefined;
  }
}

/** The Exa-backed search provider; HTTP redirects fail as `WEB_PROVIDER_ERROR`. */
export class ExaSearchProvider implements WebSearchProvider {
  private readonly resolveOptions: () => ExaSearchProviderOptions;

  readonly id = EXA_PROVIDER_ID;

  /**
   * @param resolveOptions - the options for the NEXT operation, snapshotted
   *   once at each operation's entry so one search never mixes two settings
   *   sections. A thunk rather than a value because the plugin's settings
   *   section can change between searches, and re-registering the provider to
   *   carry a new endpoint would make the seam's selection observable to the
   *   user as a flicker.
   */
  constructor(resolveOptions: () => ExaSearchProviderOptions) {
    this.resolveOptions = resolveOptions;
  }

  available(): boolean {
    const options = this.resolveOptions();
    return (
      ((options.apiKey?.length ?? 0) > 0 || options.resolveApiKey !== undefined) &&
      URL.canParse(options.baseURL) &&
      isSearchType(options.searchType) &&
      isPositiveInteger(options.livecrawlTimeout) &&
      (options.numResults === undefined || isPositiveInteger(options.numResults)) &&
      (options.maxAgeHours === undefined || Number.isInteger(options.maxAgeHours)) &&
      (options.category === undefined || (EXA_CATEGORIES as readonly string[]).includes(options.category)) &&
      (options.includeDomains ?? []).every((domain) => domain.length > 0) &&
      (options.excludeDomains ?? []).every((domain) => domain.length > 0)
    );
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const options = this.resolveOptions();
    const apiKey = await this.resolveApiKey(options, signal);
    throwIfSearchAborted(signal);
    const numResults = request.maxResults ?? options.numResults;
    const body: Record<string, unknown> = {
      query: request.query,
      type: options.searchType,
      contents: {
        highlights: true,
        ...(options.maxAgeHours !== undefined ? { maxAgeHours: options.maxAgeHours } : {}),
      },
      ...(numResults !== undefined ? { numResults } : {}),
      ...(options.includeDomains !== undefined && options.includeDomains.length > 0 ? { includeDomains: options.includeDomains } : {}),
      ...(options.excludeDomains !== undefined && options.excludeDomains.length > 0 ? { excludeDomains: options.excludeDomains } : {}),
      ...(options.category !== undefined ? { category: options.category } : {}),
      ...(options.startPublishedDate !== undefined ? { startPublishedDate: options.startPublishedDate } : {}),
      ...(options.endPublishedDate !== undefined ? { endPublishedDate: options.endPublishedDate } : {}),
      ...(options.moderation === true ? { moderation: true } : {}),
      ...(options.userLocation !== undefined && options.userLocation.length > 0 ? { userLocation: options.userLocation } : {}),
      ...(options.systemPrompt !== undefined && options.systemPrompt.length > 0 ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.outputSchema !== undefined ? { outputSchema: options.outputSchema } : {}),
      livecrawlTimeout: options.livecrawlTimeout,
    };
    const endpoint = `${options.baseURL}/search`;
    options.recordRequest?.({ endpoint, body });
    throwIfSearchAborted(signal);
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify(body),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
      throw new WebError(`Exa search request failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error });
    }
    if (!response.ok) {
      let message = `Exa API error (HTTP ${response.status})`;
      try {
        const parsed = (await response.json()) as ExaError;
        const detail =
          typeof parsed.error === 'string' && parsed.error.length > 0
            ? parsed.error
            : typeof parsed.message === 'string' && parsed.message.length > 0
              ? parsed.message
              : undefined;
        if (detail !== undefined) message = detail;
      } catch (error) {
        if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
      }
      throw new WebError(message, 'WEB_PROVIDER_ERROR');
    }
    try {
      return mapExaResponse((await response.json()) as ExaSearchResponse);
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
      if (error instanceof WebError) throw error;
      throw new WebError(`Exa returned an unprocessable response body: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error });
    }
  }

  /**
   * Resolve one operation's credential without retaining it on the provider.
   * @param options - the caller's snapshot, so the key and the endpoint it is
   *   sent to come from one section.
   * @param signal - abort signal for the surrounding search.
   * @returns the resolved key.
   */
  private async resolveApiKey(options: ExaSearchProviderOptions, signal?: AbortSignal): Promise<string> {
    throwIfSearchAborted(signal);
    if (options.apiKey !== undefined && options.apiKey.length > 0) return options.apiKey;
    let resolved: string | undefined;
    try {
      resolved = await abortable(options.resolveApiKey?.() ?? Promise.resolve(undefined), signal);
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) throw searchAborted(signal, error);
      throw new WebError(`Exa search credential resolution failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error });
    }
    if (resolved !== undefined && resolved.length > 0) return resolved;
    throw new WebError(
      `Exa search has no API key for "${options.apiKeyEnv ?? 'EXA_API_KEY'}"; store it through the credentials service (the web Models page writes it), export it in the launching environment, or set a literal "apiKey" in the web-search-exa config`,
      'WEB_PROVIDER_CREDENTIAL_MISSING',
    );
  }
}

/** Race a same-process asynchronous preflight against caller cancellation. */
function abortable(operation: Promise<string | undefined>, signal?: AbortSignal): Promise<string | undefined> {
  if (signal === undefined) return operation;
  if (signal.aborted) return Promise.reject(searchAborted(signal));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(searchAborted(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(new Error(String(error).replace(/^Error: /u, ''), { cause: error }));
      },
    );
  });
}

/** Throw the provider's stable cancellation error when the caller already aborted. */
function throwIfSearchAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw searchAborted(signal);
}

/** Build the provider's stable cancellation error while retaining the caller's reason. */
function searchAborted(signal?: AbortSignal, fallback?: unknown): WebError {
  return new WebError('Exa search aborted', 'WEB_ABORTED', { cause: signal?.aborted === true ? signal.reason : fallback });
}

/** True for a fetch/`AbortSignal` abort, surfaced as `WEB_ABORTED`. */
function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/** True for a search type value the provider may send to Exa. */
function isSearchType(value: string): boolean {
  return (EXA_SEARCH_TYPES as readonly string[]).includes(value) || (EXA_LEGACY_SEARCH_TYPES as readonly string[]).includes(value);
}

/** True for a request limit that can be sent to Exa (a positive whole number). */
function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value > 0;
}