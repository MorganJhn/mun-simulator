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
 *    redirects with `redirect: 'error'` — see OpenCodeGoAdapter).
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

/** Protocol check: HTTPS anywhere; HTTP only on loopback. */
export function normalizeProviderOrigin(endpoint: string): string {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost'))) {
    throw new Error('Provider endpoint must use HTTPS, or HTTP on localhost.');
  }
  return url.origin;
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
 */
export function resolveProviderProfile(input: {
  endpoint?: string | undefined;
  credentialSource?: ProviderCredentialSource | undefined;
  apiKey?: string | undefined;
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
  switch (credentialSource) {
    case 'opencode_go': {
      if (!isApprovedCredentialOrigin(endpoint)) {
        throw Object.assign(
          new Error(`The server-held provider credential may only be sent to approved origins: ${approvedCredentialOrigins().join(', ')}.`),
          { code: 'provider_credential_origin_forbidden' },
        );
      }
      return { endpoint, apiKey: process.env.OPENCODE_GO_API_KEY?.trim() || undefined, credentialSource };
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
      if (input.apiKey === undefined || input.apiKey === '') {
        throw Object.assign(new Error('credentialSource "explicit_dev" requires an explicit apiKey in the request.'), { code: 'invalid_request' });
      }
      return { endpoint, apiKey: input.apiKey, credentialSource };
    }
  }
}
