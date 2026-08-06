/**
 * Operator-view request mode (remediation addendum §12).
 *
 * Until full user authentication exists, an explicit operator view is
 * requested via the `X-MUN-View` header on local deployments:
 *
 *   - `public`: the transcript view — no delegate-private events, no
 *     omniscient trace events, no provider calls, no private context, no
 *     research/notebook memory, no private source accesses (§12.2).
 *   - `omniscient`: the full operator view with private diagnostics.
 *
 * Any deployment that is not local defaults to `public` (§12.3): the header
 * is honored only when it explicitly says `omniscient`.
 */
export type MUNView = 'public' | 'omniscient';
export type RequestPrincipal =
  | { kind: 'operator'; principalId: string; runScopes: '*' | string[] }
  | { kind: 'delegate'; principalId: string; delegateIds: string[]; runScopes: string[] }
  | { kind: 'spectator'; principalId: string | null };
export function resolvePrincipal(headers: Record<string, unknown>): RequestPrincipal {
  const token = headers.authorization;
  const expected = process.env.MUN_OPERATOR_TOKEN;
  if (expected && typeof token === 'string' && token === `Bearer ${expected}`) return { kind: 'operator', principalId: 'operator', runScopes: '*' };
  return { kind: 'spectator', principalId: null };
}
export function resolveView(principal: RequestPrincipal, requested: MUNView): MUNView {
  if (requested === 'omniscient' && principal.kind !== 'operator') throw Object.assign(new Error('Operator access is required.'), { code: 'visibility_forbidden' });
  return requested;
}

/** Public mode may read only these moment/event visibilities (§12.2). */
export const PUBLIC_VISIBILITIES = ['public', 'system'] as const;
