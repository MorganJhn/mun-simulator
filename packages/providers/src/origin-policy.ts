/**
 * Provider credential/origin policy (audit SEC-01).
 *
 * Invariants enforced here:
 * 1. The server-held OPENCODE_GO_API_KEY may only be sent to origins the
 *    server explicitly approves (MUN_PROVIDER_ALLOWED_ORIGINS; default: the
 *    origin of the built-in OpenCode Go endpoint).
 * 2. A caller-supplied arbitrary endpoint never inherits the server-held
 *    credential. Callers must declare `credentialSource`:
 *      - 'opencode_go'  — server-held key, approved origins only;
 *      - 'none'         — anonymous request, no Authorization header;
 *      - 'explicit_dev' — caller-supplied apiKey, loopback/dev origins only,
 *                         never persisted by the application layer.
 * 3. Redirects never forward privileged credentials (the adapter rejects all
 *    redirects with `redirect: 'manual'` — see `originLockedFetch` in `pi/custom-provider.ts`).
 * 4. The final endpoint used for a credentialed request satisfies the
 *    allowlist at request-construction time.
 */
export type ProviderCredentialSource = 'opencode_go' | 'none' | 'explicit_dev';

export const PROVIDER_CREDENTIAL_SOURCES: readonly ProviderCredentialSource[] = ['opencode_go', 'none', 'explicit_dev'] as const;

/** The built-in OpenCode Go endpoint. */
export const DEFAULT_PROVIDER_ENDPOINT = 'https://opencode.ai/zen/go/v1';

export interface ResolvedProviderProfile {
  /** Normalized endpoint (no trailing slash). */
  endpoint: string;
  /** Effective credential; undefined means no Authorization header. */
  apiKey: string | undefined;
  credentialSource: ProviderCredentialSource;
}

export interface ProviderBaseUrlPolicy {
  /** Explicit operator opt-in for non-loopback HTTP providers. */
  allowInsecureHttp?: boolean;
}

const isLoopbackHostname = (hostname: string): boolean =>
  hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';

/** Generic provider URL check: HTTPS anywhere; HTTP only on loopback unless explicitly opted in. */
export function assertProviderBaseUrlAllowed(endpoint: string, policy: ProviderBaseUrlPolicy = {}): string {
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Provider endpoint must use HTTP or HTTPS.');
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('Provider endpoint must not contain embedded credentials.');
  }
  if (url.protocol === 'http:' && !isLoopbackHostname(url.hostname) && policy.allowInsecureHttp !== true) {
    throw new Error('Provider endpoint must use HTTPS, or HTTP on loopback unless insecure HTTP is explicitly allowed.');
  }
  return url.toString().replace(/\/+$/, '');
}

/** Backward-compatible origin normalizer for credential allowlists. */
export function normalizeProviderOrigin(endpoint: string): string {
  return new URL(assertProviderBaseUrlAllowed(endpoint)).origin;
}

/** Origins allowed to receive the server-held credential. */
export function approvedCredentialOrigins(): string[] {
  const configured = process.env.MUN_PROVIDER_ALLOWED_ORIGINS;
  if (configured === undefined || configured.trim() === '') {
    return [new URL(DEFAULT_PROVIDER_ENDPOINT).origin];
  }
  return configured
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      try {
        return normalizeProviderOrigin(entry);
      } catch {
        throw new Error(`MUN_PROVIDER_ALLOWED_ORIGINS contains an invalid origin: ${entry}`);
      }
    });
}

export function isApprovedCredentialOrigin(endpoint: string): boolean {
  let origin: string;
  try {
    origin = normalizeProviderOrigin(endpoint);
  } catch {
    return false;
  }
  return approvedCredentialOrigins().includes(origin);
}

/** Origins that may receive explicitly supplied credentials (explicit_dev). */
export function devCredentialOrigins(): string[] {
  const configured = process.env.MUN_PROVIDER_DEV_ORIGINS;
  if (configured === undefined || configured.trim() === '') return [];
  return configured
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      try {
        return normalizeProviderOrigin(entry);
      } catch {
        throw new Error(`MUN_PROVIDER_DEV_ORIGINS contains an invalid origin: ${entry}`);
      }
    });
}

export function isDevCredentialOrigin(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  const loopback = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  return loopback || devCredentialOrigins().includes(url.origin);
}

/**
 * Resolve the effective provider profile for a configured endpoint.
 *
 * Throws with `code: 'invalid_request'` for unparseable endpoints and
 * `code: 'provider_credential_origin_forbidden'` when a credential would
 * leave an approved origin.
 *
 * §corrective S6: a run may bind a NAMED CREDENTIAL PROFILE
 * (`credentialProfileId`). Only the non-secret id is persisted in the run
 * config; the secret itself lives in the environment
 * (`MUN_CREDENTIAL_PROFILE_<ID>`) so a run survives an application restart
 * and re-resolves its credential from the profile instead of from the
 * create request.
 */
export function resolveProviderProfile(input: {
  endpoint?: string | undefined;
  credentialSource?: ProviderCredentialSource | undefined;
  apiKey?: string | undefined;
  credentialProfileId?: string | undefined;
  /** Server-held credential resolved by the application layer (the
   * settings-stored credential from migration 051). Falls back to the
   * OPENCODE_GO_API_KEY environment variable when omitted. */
  serverApiKey?: string | undefined;
}): ResolvedProviderProfile {
  const rawEndpoint = input.endpoint ?? process.env.MUN_PROVIDER_ENDPOINT ?? DEFAULT_PROVIDER_ENDPOINT;
  const endpoint = rawEndpoint.replace(/\/+$/, '');
  const credentialSource: ProviderCredentialSource = input.credentialSource ?? 'opencode_go';
  // Validate parseability + protocol up front (a 400-class error, not a raw TypeError).
  try {
    normalizeProviderOrigin(endpoint);
  } catch (error) {
    throw Object.assign(error instanceof Error ? error : new Error('Invalid provider endpoint.'), { code: 'invalid_request' });
  }
  if (input.credentialProfileId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(input.credentialProfileId)) {
    throw Object.assign(new Error('credentialProfileId must match [A-Za-z0-9_-]{1,64}.'), { code: 'invalid_request' });
  }
  switch (credentialSource) {
    case 'opencode_go': {
      if (!isApprovedCredentialOrigin(endpoint)) {
        throw Object.assign(
          new Error(`The server-held provider credential may only be sent to approved origins: ${approvedCredentialOrigins().join(', ')}.`),
          { code: 'provider_credential_origin_forbidden' },
        );
      }
      const apiKey = input.credentialProfileId !== undefined ? profileSecret(input.credentialProfileId) : input.serverApiKey ?? (process.env.OPENCODE_GO_API_KEY?.trim() || undefined);
      return { endpoint, apiKey, credentialSource };
    }
    case 'none':
      return { endpoint, apiKey: undefined, credentialSource };
    case 'explicit_dev': {
      if (!isDevCredentialOrigin(endpoint)) {
        throw Object.assign(
          new Error('Explicit provider credentials are only allowed for loopback origins or origins listed in MUN_PROVIDER_DEV_ORIGINS.'),
          { code: 'provider_credential_origin_forbidden' },
        );
      }
      const apiKey = input.credentialProfileId !== undefined ? profileSecret(input.credentialProfileId) : input.apiKey;
      if (apiKey === undefined || apiKey === '') {
        throw Object.assign(new Error('credentialSource "explicit_dev" requires an explicit apiKey in the request or a configured credentialProfileId.'), { code: 'invalid_request' });
      }
      return { endpoint, apiKey, credentialSource };
    }
  }
}

/** The server-side secret for a named credential profile. The secret is
 * configured out-of-band (environment); a run only ever persists the id. */
function profileSecret(credentialProfileId: string): string {
  const value = process.env[`MUN_CREDENTIAL_PROFILE_${credentialProfileId}`]?.trim();
  if (value === undefined || value === '') {
    throw Object.assign(
      new Error(`No server-side credential is configured for profile "${credentialProfileId}" (set MUN_CREDENTIAL_PROFILE_${credentialProfileId}).`),
      { code: 'provider_credential_profile_unconfigured' },
    );
  }
  return value;
}
