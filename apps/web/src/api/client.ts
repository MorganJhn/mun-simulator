import { request } from '../lib.js';

/** Adapter-bound fetch (ui-revamp §2.4): every workspace/phase query goes
 * through this boundary so backend contract changes (authorization, grants,
 * participation) resolve in one place. Authentication headers come from the
 * shared operator-aware request transport; the workspace is always
 * omniscient (C14 — there is no switchable view mode). */
export async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  return request<T>(path, init);
}
