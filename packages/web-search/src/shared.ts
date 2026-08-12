/**
 * Shared plumbing for web-search adapters: HTTP helpers with hard timeouts,
 * recency→date mapping, and output bounding. Everything here is dependency
 * free (global fetch) and redaction-safe — only URLs, titles, snippets, and
 * bounded page content ever leave an adapter.
 */
import { WebSearchConfigurationError, type WebSearchProviderId, type WebSearchResponse, type WebSearchResultItem } from './types.js';

export const DEFAULT_MAX_RESULTS = 6;
export const MAX_RESULTS_HARD = 10;
export const SNIPPET_MAX = 400;
export const CONTENT_MAX = 4_000;
export const CONTENT_TOTAL_MAX = 16_000;

export function clampMaxResults(value: number | undefined, fallback = DEFAULT_MAX_RESULTS): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, MAX_RESULTS_HARD);
}

/** Bound a normalized result list: cap count, snippet length, and total
 * inline content so a single tool response stays LLM-friendly. */
export function boundResults(provider: WebSearchProviderId, results: WebSearchResultItem[], maxResults: number): WebSearchResponse {
  const capped = results.slice(0, Math.min(maxResults, MAX_RESULTS_HARD));
  let contentBudget = CONTENT_TOTAL_MAX;
  const bounded = capped.map((item) => {
    const snippet = item.snippet.length > SNIPPET_MAX ? `${item.snippet.slice(0, SNIPPET_MAX - 1)}\u2026` : item.snippet;
    if (item.content === undefined || item.content === '' || contentBudget <= 0) {
      return { title: item.title, url: item.url, snippet, ...(item.publishedDate === undefined ? {} : { publishedDate: item.publishedDate }) };
    }
    const allowed = Math.min(CONTENT_MAX, contentBudget);
    contentBudget -= allowed;
    const content = item.content.length > allowed ? `${item.content.slice(0, Math.max(0, allowed - 1))}\u2026` : item.content;
    return { title: item.title, url: item.url, snippet, content, ...(item.publishedDate === undefined ? {} : { publishedDate: item.publishedDate }) };
  });
  return { provider, ok: true, results: bounded };
}

export function snippetOf(text: string | undefined): string {
  return (text ?? '').trim().slice(0, SNIPPET_MAX);
}

/** One-shot HTTP JSON helper: composes the caller's abort signal with a
 * hard per-call timeout so a hung upstream can never wedge a delegate
 * opportunity past its deadline. */
export async function httpJson(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs: number; signal?: AbortSignal },
): Promise<{ status: number; body: unknown; text: string }> {
  const { timeoutMs, signal, ...rest } = init;
  const timeout = AbortSignal.timeout(timeoutMs);
  const composed = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  let response: Response;
  try {
    response = await fetch(url, {
      method: rest.method ?? 'GET',
      ...(rest.headers === undefined ? {} : { headers: rest.headers }),
      ...(rest.body === undefined ? {} : { body: JSON.stringify(rest.body) }),
      redirect: 'error',
      signal: composed,
    });
  } finally {
    timeout.onabort = null;
  }
  const text = await response.text();
  let body: unknown;
  try { body = text ? (JSON.parse(text) as unknown) : undefined; } catch { body = undefined; }
  return { status: response.status, body, text };
}

/** Recency filter → provider date/interval mapping. Returns undefined when
 * the provider has no native mapping. */
export function recencyStartDate(recency: 'day' | 'week' | 'month' | 'year' | undefined): string | undefined {
  if (recency === undefined) return undefined;
  const days = recency === 'day' ? 1 : recency === 'week' ? 7 : recency === 'month' ? 30 : 365;
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

export function recencyDays(recency: 'day' | 'week' | 'month' | 'year' | undefined): number | undefined {
  if (recency === undefined) return undefined;
  return recency === 'day' ? 1 : recency === 'week' ? 7 : recency === 'month' ? 30 : 365;
}

export function recencyFreshness(recency: 'day' | 'week' | 'month' | 'year' | undefined): string | undefined {
  if (recency === undefined) return undefined;
  return recency === 'day' ? 'pd' : recency === 'week' ? 'pw' : recency === 'month' ? 'pm' : 'py';
}

export function requireEnv(key: string): string {
  const value = process.env[key]?.trim();
  if (!value) throw new WebSearchConfigurationError(`The ${key} environment variable is not set.`);
  return value;
}

export function envIsSet(key: string): boolean {
  return Boolean(process.env[key]?.trim());
}

export function isoDateOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = /^\d{4}-\d{2}-\d{2}/.exec(value);
  return match ? match[0] : undefined;
}
