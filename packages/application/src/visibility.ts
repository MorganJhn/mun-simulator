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

/** §12.3: resolve the request view; anything that is not explicit omniscient is public. */
export function resolveView(header: unknown): MUNView {
  return header === 'omniscient' ? 'omniscient' : 'public';
}

/** Public mode may read only these moment/event visibilities (§12.2). */
export const PUBLIC_VISIBILITIES = ['public', 'system'] as const;
