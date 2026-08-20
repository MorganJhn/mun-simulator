import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import type { Api, ProviderResponse } from '@earendil-works/pi-ai';

const RESPONSE_HEADERS = new Set(['content-type', 'request-id', 'retry-after', 'x-request-id']);

interface GoogleResponseScope {
  api: Api;
  origin: string | undefined;
  start(): void;
  record(response: ProviderResponse): void;
}

interface UndiciRequest {
  origin?: unknown;
}

interface UndiciResponse {
  statusCode?: unknown;
  headers?: unknown;
}

interface UndiciResponseMessage {
  request?: UndiciRequest;
  response?: UndiciResponse;
}

const responseScopes = new AsyncLocalStorage<GoogleResponseScope>();
const requestChannel = channel('undici:request:create');
const responseChannel = channel('undici:request:headers');
let subscribed = false;

function targetOrigin(baseUrl: string): string | undefined {
  if (baseUrl.includes('{')) return undefined;
  try {
    return new URL(baseUrl).origin;
  } catch {
    return undefined;
  }
}

function requestOrigin(request: UndiciRequest | undefined): string | undefined {
  const value = request?.origin;
  if (value instanceof URL) return value.origin;
  if (typeof value !== 'string') return undefined;
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function isDefaultGoogleOrigin(api: Api, origin: string): boolean {
  try {
    const hostname = new URL(origin).hostname;
    if (api === 'google-generative-ai') return hostname === 'generativelanguage.googleapis.com';
    return api === 'google-vertex'
      && (hostname === 'aiplatform.googleapis.com'
        || hostname.endsWith('-aiplatform.googleapis.com')
        || /^aiplatform\.[^.]+\.rep\.googleapis\.com$/u.test(hostname));
  } catch {
    return false;
  }
}

function headerString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('latin1');
  return undefined;
}

function responseHeaders(value: unknown): Record<string, string> {
  if (!Array.isArray(value)) return {};
  const headers: Record<string, string> = {};
  for (let index = 0; index + 1 < value.length; index += 2) {
    const name = headerString(value[index])?.toLowerCase();
    const headerValue = headerString(value[index + 1]);
    if (name === undefined || headerValue === undefined || !RESPONSE_HEADERS.has(name)) continue;
    headers[name] = headers[name] === undefined ? headerValue : `${headers[name]}, ${headerValue}`;
  }
  return headers;
}

function matchingScope(message: unknown): GoogleResponseScope | undefined {
  const scope = responseScopes.getStore();
  if (scope === undefined || typeof message !== 'object' || message === null) return undefined;
  const { request } = message as UndiciResponseMessage;
  const origin = requestOrigin(request);
  if (origin === undefined) return undefined;
  if (scope.origin !== undefined) return origin === scope.origin ? scope : undefined;
  return isDefaultGoogleOrigin(scope.api, origin) ? scope : undefined;
}

function subscribe(): void {
  if (subscribed) return;
  subscribed = true;
  requestChannel.subscribe((message: unknown) => {
    const scope = matchingScope(message);
    if (scope === undefined) return;
    try {
      scope.start();
    } catch {
      // Diagnostic subscribers must not affect the provider request.
    }
  });
  responseChannel.subscribe((message: unknown) => {
    const scope = matchingScope(message);
    if (scope === undefined) return;
    const { response } = message as UndiciResponseMessage;
    if (typeof response?.statusCode !== 'number') return;
    try {
      scope.record({
        status: response.statusCode,
        headers: responseHeaders(response.headers),
      });
    } catch {
      // Diagnostic subscribers must not affect the provider request.
    }
  });
}

export function withGoogleResponseDiagnostics<T>(
  input: { api: Api; baseUrl: string; start(): void; record(response: ProviderResponse): void },
  operation: () => T,
): T {
  subscribe();
  return responseScopes.run({
    api: input.api,
    origin: targetOrigin(input.baseUrl),
    start: input.start,
    record: input.record,
  }, operation);
}
