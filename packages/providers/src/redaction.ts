/** §11.5: explicit normalized secret-key set — exact-match after
 * lowercasing and `-`→`_` normalization, so benign telemetry keys that
 * merely contain "token" (inputTokens, outputTokens, cachedTokens,
 * tokenizer_*) are never redacted. */
const SECRET_KEYS = new Set([
  'authorization',
  'api_key',
  'apikey',
  'token',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'id_token',
  'idtoken',
  'proxy_authorization',
  'proxyauthorization',
  'set_cookie',
  'cookie',
  'cookies',
]);
const normalizeKey = (key: string): string => key.toLowerCase().replace(/-/g, '_');
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      output[key] = SECRET_KEYS.has(normalizeKey(key)) ? '[REDACTED]' : redactSecrets(entry);
    }
    return output;
  }
  return value;
}
