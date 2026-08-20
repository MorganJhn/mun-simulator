import {
  createProvider,
  type Model,
  type Provider,
  type ProviderAuth,
  type ProviderStreams,
  type StreamOptions,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { assertProviderBaseUrlAllowed } from '../origin-policy.js';
import { providerFailureCodeForStatus } from '../http-error.js';

export type DetectedCustomProtocol = 'openai-responses' | 'openai-completions';
export const CANONICAL_REASONING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type CanonicalReasoningLevel = (typeof CANONICAL_REASONING_LEVELS)[number];

export const PI_PROVIDER_VERSION = '0.84.2';

export interface CustomProviderConfig {
  baseUrl: string;
  modelId: string;
  modelName?: string;
  protocol: DetectedCustomProtocol;
  allowInsecureHttp?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  reasoningLevels?: readonly CanonicalReasoningLevel[];
}

export interface CustomProtocolDetectionInput {
  baseUrl: string;
  credentialRevision: string;
  modelId: string;
  apiKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  piVersion?: string;
  allowInsecureHttp?: boolean;
}

export interface CustomProbeError {
  code: string;
  message: string;
  status: number | null;
}

export interface CustomProtocolProbeAttempt {
  protocol: DetectedCustomProtocol;
  status: number | null;
  ok: boolean;
  error: CustomProbeError | null;
}

export interface CustomProtocolDetectionResult {
  protocol: DetectedCustomProtocol | null;
  cached: boolean;
  attempts: CustomProtocolProbeAttempt[];
  error: CustomProbeError | null;
}

export interface CustomReasoningProbeInput extends CustomProtocolDetectionInput {
  protocol: DetectedCustomProtocol;
}

export interface CustomReasoningProbeOutcome {
  supported: boolean | null;
  status: number | null;
  error: CustomProbeError | null;
}

export interface CustomReasoningProbeResult {
  reasoningLevels: CanonicalReasoningLevel[];
  outcomes: Record<CanonicalReasoningLevel, CustomReasoningProbeOutcome>;
  cached: boolean;
}

const protocolCache = new Map<string, CustomProtocolDetectionResult>();
const reasoningCache = new Map<string, CustomReasoningProbeResult>();
const KEYLESS_RUNTIME_API_KEY = 'custom-openai-keyless-runtime';

export function clearCustomProviderProbeCache(): void {
  protocolCache.clear();
  reasoningCache.clear();
}

function keyOrKeylessAuth(): ProviderAuth {
  return {
    apiKey: {
      name: 'Custom OpenAI-compatible API key',
      resolve: async ({ ctx, credential, signal }) => {
        signal.throwIfAborted();
        const environmentKey = await ctx.env('MUN_CUSTOM_OPENAI_API_KEY');
        signal.throwIfAborted();
        if (environmentKey) return { auth: { apiKey: environmentKey }, source: 'MUN_CUSTOM_OPENAI_API_KEY' };
        if (credential?.key) return { auth: { apiKey: credential.key }, source: 'stored credential' };
        return { auth: {}, source: 'keyless' };
      },
    },
  };
}

function originLockedFetch(baseUrl: string, injectedKeylessApiKey: boolean, delegate: typeof fetch): typeof fetch {
  const allowedOrigin = new URL(baseUrl).origin;
  return async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : input.toString());
    if (target.origin !== allowedOrigin) {
      // Return synthetic 403 so Pi surfaces provider_origin_forbidden via HTTP error path
      // (throwing is wrapped as "Connection error." by the OpenAI SDK and loses the code)
      return new Response(JSON.stringify({ error: { code: 'provider_origin_forbidden', message: 'Custom provider inference cannot leave its configured origin.' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    }
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, name) => headers.set(name, value));
    }
    if (injectedKeylessApiKey && headers.get('authorization') === `Bearer ${KEYLESS_RUNTIME_API_KEY}`) {
      headers.delete('authorization');
    }
    const response = await delegate(input, { ...init, headers, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel();
      return new Response(JSON.stringify({ error: { code: 'provider_origin_forbidden', message: `Custom provider inference redirects are not allowed (status ${response.status}).` } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    }
    return response;
  };
}
function normalizeCallerAuthHeaders(headers: StreamOptions['headers']): {
  headers: StreamOptions['headers'];
  callerAuthorized: boolean;
} {
  if (!headers) return { headers, callerAuthorized: false };
  const normalizedHeaders: NonNullable<StreamOptions['headers']> = {};
  const authorizationValues = new Map<string, string>();
  for (const [headerName, value] of Object.entries(headers)) {
    const normalizedName = headerName.toLowerCase();
    if (normalizedName === 'authorization' || normalizedName === 'cf-aig-authorization') {
      if (value !== null && value.trim().length > 0) authorizationValues.set(normalizedName, value);
    } else {
      normalizedHeaders[headerName] = value;
    }
  }
  for (const [headerName, value] of authorizationValues) normalizedHeaders[headerName] = value;
  return { headers: normalizedHeaders, callerAuthorized: authorizationValues.size > 0 };
}

function runtimeOptions(baseUrl: string, options: StreamOptions | undefined): StreamOptions {
  const apiKey = options?.apiKey;
  const normalized = apiKey
    ? { headers: options?.headers, callerAuthorized: false }
    : normalizeCallerAuthHeaders(options?.headers);
  const injectedKeylessApiKey = !apiKey && !normalized.callerAuthorized;
  return {
    ...options,
    ...(!apiKey && normalized.headers ? { headers: normalized.headers } : {}),
    ...(injectedKeylessApiKey ? { apiKey: KEYLESS_RUNTIME_API_KEY } : {}),
    fetch: originLockedFetch(baseUrl, injectedKeylessApiKey, options?.fetch ?? globalThis.fetch),
  };
}

function originLockedApi(api: ProviderStreams, baseUrl: string): ProviderStreams {
  return {
    stream: (model, context, options) => api.stream(model, context, runtimeOptions(baseUrl, options)),
    streamSimple: (model, context, options) => api.streamSimple(model, context, runtimeOptions(baseUrl, options)),
  };
}

function customModel(config: CustomProviderConfig): Model<DetectedCustomProtocol> {
  const supportedReasoning = new Set(config.reasoningLevels ?? []);
  return {
    id: config.modelId,
    name: config.modelName ?? config.modelId,
    api: config.protocol,
    provider: 'custom-openai',
    baseUrl: normalizeCustomProviderBaseUrl(config.baseUrl, config.allowInsecureHttp),
    reasoning: supportedReasoning.size > 0,
    ...(config.reasoningLevels ? { thinkingLevelMap: {
      off: null,
      ...Object.fromEntries(CANONICAL_REASONING_LEVELS.map((level) => [
        level,
        supportedReasoning.has(level) ? level : null,
      ])),
    } } : {}),
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: config.contextWindow ?? 32_768,
    maxTokens: config.maxTokens ?? 4_096,
    ...(config.protocol === 'openai-completions' ? { compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      maxTokensField: 'max_tokens' as const,
    } } : {}),
  };
}

const positiveInteger = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;

async function fetchCustomModels(
  config: CustomProviderConfig,
  apiKey: string | undefined,
  signal: AbortSignal,
): Promise<readonly Model<DetectedCustomProtocol>[]> {
  const response = await fetch(`${normalizeCustomProviderBaseUrl(config.baseUrl, config.allowInsecureHttp)}/models`, {
    ...(apiKey ? { headers: { authorization: `Bearer ${apiKey}` } } : {}),
    redirect: 'manual',
    signal,
  });
  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel();
    throw Object.assign(new Error('Custom provider model refresh redirects are not allowed.'), {
      code: 'provider_redirect',
      status: response.status,
    });
  }
  if (!response.ok) {
    void response.body?.cancel();
    throw Object.assign(new Error(`Custom provider model refresh failed with HTTP ${response.status}.`), {
      code: providerFailureCodeForStatus(response.status),
      status: response.status,
    });
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    signal.throwIfAborted();
    throw Object.assign(new Error('Custom provider /models response was not valid JSON.'), {
      code: 'provider_invalid_response',
    });
  }
  if (typeof payload !== 'object' || payload === null || !Array.isArray((payload as { data?: unknown }).data)) {
    throw Object.assign(new Error('Custom provider /models response must contain a data array.'), {
      code: 'provider_invalid_response',
    });
  }
  return (payload as { data: unknown[] }).data.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id.trim() === '') return [];
    const modelConfig: CustomProviderConfig = {
      ...config,
      modelId: record.id,
      modelName: typeof record.name === 'string' && record.name.trim() !== '' ? record.name : record.id,
      contextWindow: positiveInteger(record.context_window ?? record.context_length, config.contextWindow ?? 32_768),
      maxTokens: positiveInteger(record.max_output_tokens ?? record.max_tokens, config.maxTokens ?? 4_096),
    };
    if (record.id !== config.modelId) delete modelConfig.reasoningLevels;
    return [customModel(modelConfig)];
  });
}

export function createCustomOpenAIProvider(config: CustomProviderConfig): Provider<DetectedCustomProtocol> {
  const baseUrl = normalizeCustomProviderBaseUrl(config.baseUrl, config.allowInsecureHttp);
  const piApi = config.protocol === 'openai-responses'
    ? openAIResponsesApi()
    : openAICompletionsApi();
  return createProvider({
    id: 'custom-openai',
    name: 'Custom OpenAI-compatible',
    baseUrl,
    auth: keyOrKeylessAuth(),
    models: [customModel(config)],
    fetchModels: (context) => fetchCustomModels(
      config,
      context.credential?.type === 'api_key' ? context.credential.key : undefined,
      context.signal,
    ),
    api: originLockedApi(piApi, baseUrl),
  });
}

export function normalizeCustomProviderBaseUrl(baseUrl: string, allowInsecureHttp = false): string {
  return assertProviderBaseUrlAllowed(baseUrl, { allowInsecureHttp });
}

async function probeProtocol(
  input: CustomProtocolDetectionInput,
  protocol: DetectedCustomProtocol,
  reasoningLevel?: CanonicalReasoningLevel,
): Promise<CustomProtocolProbeAttempt> {
  const isResponses = protocol === 'openai-responses';
  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  else input.signal?.addEventListener('abort', abortFromCaller, { once: true });
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, input.timeoutMs ?? 10_000);
  let response: Response;
  try {
    const body: Record<string, unknown> = isResponses
      ? { model: input.modelId, input: 'Reply with one token.', max_output_tokens: 1 }
      : { model: input.modelId, messages: [{ role: 'user', content: 'Reply with one token.' }], max_tokens: 1 };
    if (reasoningLevel !== undefined) {
      if (isResponses) body.reasoning = { effort: reasoningLevel };
      else body.reasoning_effort = reasoningLevel;
    }
    response = await fetch(`${normalizeCustomProviderBaseUrl(input.baseUrl, input.allowInsecureHttp)}${isResponses ? '/responses' : '/chat/completions'}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
      },
      redirect: 'manual',
      signal: controller.signal,
      body: JSON.stringify(body),
    });
  } catch {
    const aborted = !timedOut && input.signal?.aborted === true;
    const error = {
      code: timedOut ? 'provider_timeout' : aborted ? 'provider_aborted' : 'provider_transport',
      message: timedOut
        ? 'Custom provider probe timed out.'
        : aborted ? 'Custom provider probe was aborted.' : 'Custom provider probe could not reach the endpoint.',
      status: null,
    };
    return { protocol, status: null, ok: false, error };
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener('abort', abortFromCaller);
  }
  void response.body?.cancel();
  const redirect = response.status >= 300 && response.status < 400;
  return {
    protocol,
    status: response.status,
    ok: response.ok,
    error: response.ok ? null : {
      code: redirect ? 'provider_redirect' : providerFailureCodeForStatus(response.status),
      message: redirect
        ? 'Custom provider probe redirects are not allowed.'
        : `${protocol === 'openai-responses' ? 'Responses' : 'Chat Completions'} probe failed with HTTP ${response.status}.`,
      status: response.status,
    },
  };
}

export async function detectCustomProtocol(input: CustomProtocolDetectionInput): Promise<CustomProtocolDetectionResult> {
  const cacheKey = JSON.stringify([
    normalizeCustomProviderBaseUrl(input.baseUrl, input.allowInsecureHttp),
    input.credentialRevision,
    input.modelId,
    input.piVersion ?? PI_PROVIDER_VERSION,
  ]);
  const cached = protocolCache.get(cacheKey);
  if (cached) return { ...cached, cached: true };

  const responseAttempt = await probeProtocol(input, 'openai-responses');
  if (responseAttempt.ok) {
    const result: CustomProtocolDetectionResult = { protocol: 'openai-responses', cached: false, attempts: [responseAttempt], error: null };
    protocolCache.set(cacheKey, result);
    return result;
  }
  if (responseAttempt.status === 404 || responseAttempt.status === 405 || responseAttempt.status === 501) {
    const chatAttempt = await probeProtocol(input, 'openai-completions');
    if (chatAttempt.ok) {
      const result: CustomProtocolDetectionResult = { protocol: 'openai-completions', cached: false, attempts: [responseAttempt, chatAttempt], error: null };
      protocolCache.set(cacheKey, result);
      return result;
    }
    return { protocol: null, cached: false, attempts: [responseAttempt, chatAttempt], error: chatAttempt.error };
  }
  return { protocol: null, cached: false, attempts: [responseAttempt], error: responseAttempt.error };
}

export async function probeCustomReasoningLevels(input: CustomReasoningProbeInput): Promise<CustomReasoningProbeResult> {
  const cacheKey = JSON.stringify([
    normalizeCustomProviderBaseUrl(input.baseUrl, input.allowInsecureHttp),
    input.credentialRevision,
    input.modelId,
    input.piVersion ?? PI_PROVIDER_VERSION,
    input.protocol,
  ]);
  const cached = reasoningCache.get(cacheKey);
  if (cached) return { ...cached, cached: true };

  const entries: Array<[CanonicalReasoningLevel, CustomReasoningProbeOutcome]> = [];
  for (const level of CANONICAL_REASONING_LEVELS) {
    const attempt = await probeProtocol(input, input.protocol, level);
    const unsupported = attempt.status === 400 || attempt.status === 422;
    entries.push([level, {
      supported: attempt.ok ? true : unsupported ? false : null,
      status: attempt.status,
      error: attempt.error,
    }]);
  }
  const outcomes = Object.fromEntries(entries) as Record<CanonicalReasoningLevel, CustomReasoningProbeOutcome>;
  const result: CustomReasoningProbeResult = {
    reasoningLevels: CANONICAL_REASONING_LEVELS.filter((level) => outcomes[level].supported === true),
    outcomes,
    cached: false,
  };
  if (CANONICAL_REASONING_LEVELS.every((level) => outcomes[level].supported !== null)) {
    reasoningCache.set(cacheKey, result);
  }
  return result;
}
