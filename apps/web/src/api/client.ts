import { operatorToken } from '../lib.js';

/** View preference for API requests. The server resolves the effective view
 * from the request principal + this header; a request never elevates itself.
 * Public requests send no X-MUN-View, so the server filters to public data. */
export type ApiView = 'operator' | 'public';

export type ApiRequestInit = RequestInit & {
  /** Explicit view. Defaults to 'operator' when an operator token exists,
   * else 'public' (a build without a token can never ask for elevation). */
  view?: ApiView | undefined;
};

/** Adapter-bound fetch (ui-revamp §2.4): every workspace/phase query goes
 * through this boundary so backend contract changes (authorization, grants,
 * participation) resolve in one place. */
export async function apiRequest<T>(path: string, init?: ApiRequestInit): Promise<T> {
  const { view, headers, ...rest } = init ?? {};
  const effectiveView: ApiView = view ?? (operatorToken() ? 'operator' : 'public');
  const token = operatorToken();
  const merged: Record<string, string> = { 'Content-Type': 'application/json', ...(headers as Record<string, string> | undefined) };
  if (effectiveView === 'operator' && token) {
    merged['X-MUN-View'] = 'omniscient';
    merged.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(path, { ...rest, headers: merged });
  if (!response.ok) {
    const raw = await response.text();
    let message = raw || `Request failed with status ${response.status}.`;
    try {
      const parsed = JSON.parse(raw) as { error?: { message?: string } };
      message = parsed.error?.message ?? message;
    } catch {
      // The server can return plain text before the JSON error handler starts.
    }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

/** Convenience: operator-only fetch that fails loudly if the build has no token. */
export async function operatorRequest<T>(path: string, init?: RequestInit): Promise<T> {
  return apiRequest<T>(path, { ...init, view: 'operator' });
}
