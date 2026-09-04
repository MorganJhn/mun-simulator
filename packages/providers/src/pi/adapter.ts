import {
  ModelsError,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Model,
  type Models,
  type ModelsErrorCode,
  type ModelsSimpleStreamOptions,
  type ProviderResponse,
  type ThinkingLevel,
} from '@earendil-works/pi-ai';
import {
  OpportunityDeadlineExceededError,
  remainingMs,
  requestSignal,
} from '../../../domain/src/cancellation.js';
import {
  PROVIDER_FAILURE_CODES,
  ProviderHttpError,
  providerFailureCodeForStatus,
  type ProviderFailureCode,
} from '../http-error.js';
import { redactSecrets } from '../redaction.js';
import type {
  ProviderAdapter,
  ProviderCallInput,
  ProviderCallResult,
  TokenCountMethod,
} from '../types.js';
import {
  PiAssistantMessageError,
  toPiContext,
  toProviderCallResult,
  toProviderStreamEvent,
} from './message-bridge.js';
import { withGoogleResponseDiagnostics } from './google-http-diagnostics.js';

const DEFAULT_STREAMING_IDLE_TIMEOUT_MS = 60_000;
const KEYLESS_RUNTIME_SENTINEL = 'custom-openai-keyless-runtime';
const AUDIT_RESPONSE_HEADERS = new Set(['content-type', 'request-id', 'retry-after', 'x-request-id']);
const FETCH_INCOMPATIBLE_APIS = new Set<Api>(['google-generative-ai', 'google-vertex']);
const STABLE_PROVIDER_CODES = new Set<string>(Object.values(PROVIDER_FAILURE_CODES));
const THINKING_LEVELS = new Set<ThinkingLevel>(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export interface PiProviderAdapterOptions {
  models: Pick<Models, 'getAuth' | 'getModel' | 'getProvider'>;
  providerId: string;
  modelId: string;
  resolveCredential?: (input: { providerId: string; signal: AbortSignal }) => string | undefined | Promise<string | undefined>;
  fetch?: typeof fetch;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function deadlineError(error = new OpportunityDeadlineExceededError()): OpportunityDeadlineExceededError & { code: ProviderFailureCode } {
  return Object.assign(error, { code: PROVIDER_FAILURE_CODES.timeout });
}

function scrubKeylessSentinel(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll(KEYLESS_RUNTIME_SENTINEL, '[REDACTED]');
  if (Array.isArray(value)) return value.map(scrubKeylessSentinel);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, scrubKeylessSentinel(entry)]));
  }
  return value;
}

export function redactProviderAudit(value: unknown): unknown {
  return scrubKeylessSentinel(redactSecrets(value));
}

export function normalizeThinkingLevel(value: string | undefined): ThinkingLevel | undefined {
  return value !== undefined && THINKING_LEVELS.has(value as ThinkingLevel) ? value as ThinkingLevel : undefined;
}

function safeBaseUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return '[INVALID URL]';
  }
}

function modelAudit(model: Model<Api>): Record<string, unknown> {
  return {
    id: model.id,
    api: model.api,
    baseUrl: safeBaseUrl(model.baseUrl),
  };
}

function supportsFetchInstrumentation(model: Model<Api>): boolean {
  return !FETCH_INCOMPATIBLE_APIS.has(model.api);
}

function responseAudit(response: ProviderResponse): { status: number; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    const normalized = name.toLowerCase();
    if (AUDIT_RESPONSE_HEADERS.has(normalized)) headers[normalized] = value;
  }
  return { status: response.status, headers };
}

function assistantAudit(message: AssistantMessage): Record<string, unknown> {
  const thinking = message.content.filter((b) => b.type === 'thinking').map((b) => (b as { thinking?: string }).thinking ?? '').join('');
  return {
    api: message.api,
    provider: message.provider,
    model: message.model,
    responseModel: message.responseModel ?? null,
    responseId: message.responseId ?? null,
    stopReason: message.stopReason,
    rawStopReason: message.rawStopReason ?? null,
    ...(thinking ? { reasoning_content: thinking } : {}),
    usage: message.usage,
  };
}

function requestId(response: { headers: Record<string, string> } | undefined): string | undefined {
  return response?.headers['x-request-id'] ?? response?.headers['request-id'];
}

function retryAfterSeconds(response: { headers: Record<string, string> } | undefined): number | undefined {
  const value = response?.headers['retry-after'];
  const parsed = Number(value);
  return value !== undefined && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function structuredStatus(error: unknown): number | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (isRecord(current) && !seen.has(current)) {
    seen.add(current);
    if (typeof current.status === 'number') return current.status;
    if (typeof current.statusCode === 'number') return current.statusCode;
    if (isRecord(current.http) && typeof current.http.status === 'number') return current.http.status;
    if (isRecord(current.$metadata) && typeof current.$metadata.httpStatusCode === 'number') return current.$metadata.httpStatusCode;
    if (isRecord(current.$response) && typeof current.$response.statusCode === 'number') return current.$response.statusCode;
    current = current.cause;
  }
  return undefined;
}

function providerError(
  code: ProviderFailureCode,
  response: { status: number; headers: Record<string, string> } | undefined,
  error: unknown,
): ProviderHttpError {
  const status = response?.status ?? structuredStatus(error);
  const providerRequestId = requestId(response);
  const retryAfter = retryAfterSeconds(response);
  return new ProviderHttpError(
    code,
    status === undefined ? 'Provider request failed.' : `Provider request failed with HTTP ${status}.`,
    {
      ...(status === undefined ? {} : { status }),
      ...(providerRequestId === undefined ? {} : { providerRequestId }),
      ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter }),
    },
  );
}

function sanitizeProviderHttpError(error: ProviderHttpError): ProviderHttpError {
  return new ProviderHttpError(
    error.code,
    error.status === undefined ? 'Provider request failed.' : `Provider request failed with HTTP ${error.status}.`,
    {
      ...(error.status === undefined ? {} : { status: error.status }),
      ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }),
      ...(error.providerRequestId === undefined ? {} : { providerRequestId: error.providerRequestId }),
    },
  );
}

function codeForModelsError(code: ModelsErrorCode): ProviderFailureCode {
  if (code === 'auth' || code === 'oauth' || code === 'provider') return PROVIDER_FAILURE_CODES.configuration;
  if (code === 'model_validation' || code === 'stream') return PROVIDER_FAILURE_CODES.rejected;
  return PROVIDER_FAILURE_CODES.transport;
}

function terminalModelsErrorCode(error: PiAssistantMessageError): ModelsErrorCode | undefined {
  const known = new Set<ModelsErrorCode>(['auth', 'oauth', 'provider', 'model_validation', 'stream', 'model_source']);
  for (const diagnostic of error.diagnostics) {
    if (typeof diagnostic.code === 'string' && known.has(diagnostic.code as ModelsErrorCode)) {
      return diagnostic.code as ModelsErrorCode;
    }
  }
  return undefined;
}

function mapProviderError(
  error: unknown,
  inputSignal: AbortSignal,
  deadlineSignal: AbortSignal,
  response: { status: number; headers: Record<string, string> } | undefined,
  requestPayloadObserved: boolean,
): unknown {
  if (inputSignal.aborted) return abortReason(inputSignal);
  if (deadlineSignal.aborted) {
    const reason = abortReason(deadlineSignal);
    return reason instanceof OpportunityDeadlineExceededError ? deadlineError(reason) : reason;
  }
  if (error instanceof OpportunityDeadlineExceededError) return deadlineError(error);
  if (error instanceof ProviderHttpError) return sanitizeProviderHttpError(error);

  if (isRecord(error) && typeof error.code === 'string' && STABLE_PROVIDER_CODES.has(error.code)) {
    return providerError(error.code as ProviderFailureCode, response, error);
  }
  if (error instanceof ModelsError) {
    return providerError(codeForModelsError(error.code), response, error);
  }

  const status = response?.status !== undefined && response.status >= 300
    ? response.status
    : structuredStatus(error);
  if (status !== undefined) return providerError(providerFailureCodeForStatus(status), response, error);

  if (error instanceof PiAssistantMessageError) {
    if (error.stopReason === 'aborted') return providerError(PROVIDER_FAILURE_CODES.timeout, response, error);
    const modelsCode = terminalModelsErrorCode(error);
    if (modelsCode !== undefined) return providerError(codeForModelsError(modelsCode), response, error);
    if (!requestPayloadObserved) return providerError(PROVIDER_FAILURE_CODES.rejected, response, error);
  }

  if (isRecord(error) && (error.code === 'provider_origin_forbidden' || error.code === 'provider_redirect')) {
    return providerError(PROVIDER_FAILURE_CODES.rejected, response, error);
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return providerError(PROVIDER_FAILURE_CODES.timeout, response, error);
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return providerError(PROVIDER_FAILURE_CODES.timeout, response, error);
  }
  return providerError(PROVIDER_FAILURE_CODES.transport, response, error);
}

function raceWithSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void operation.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
    if (signal.aborted) onAbort();
  });
}

async function nextStreamEvent(
  iterator: AsyncIterator<AssistantMessageEvent>,
  timeoutMs: number,
  signal: AbortSignal,
  idleController: AbortController,
): Promise<IteratorResult<AssistantMessageEvent>> {
  if (signal.aborted) throw abortReason(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new ProviderHttpError(PROVIDER_FAILURE_CODES.timeout, 'Provider stream became idle.');
      idleController.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await raceWithSignal(Promise.race([iterator.next(), timeout]), signal);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function consumeStream(
  stream: ReturnType<Pick<Models, 'streamSimple'>['streamSimple']>,
  input: ProviderCallInput,
  signal: AbortSignal,
  idleController: AbortController,
  consumerController: AbortController,
): Promise<AssistantMessage> {
  const iterator = stream[Symbol.asyncIterator]();
  const idleTimeoutMs = Math.max(1, input.streamingIdleTimeoutMs ?? DEFAULT_STREAMING_IDLE_TIMEOUT_MS);
  let terminal = false;
  try {
    while (true) {
      const next = await nextStreamEvent(iterator, idleTimeoutMs, signal, idleController);
      if (next.done) break;
      const converted = toProviderStreamEvent(next.value);
      if (converted !== undefined) input.onEvent?.(converted);
    }
    const result = await raceWithSignal(stream.result(), signal);
    terminal = true;
    return result;
  } catch (error) {
    if (!consumerController.signal.aborted) consumerController.abort(error);
    throw error;
  } finally {
    if (!terminal) {
      if (!consumerController.signal.aborted) {
        consumerController.abort(new DOMException('The stream consumer exited before the provider completed.', 'AbortError'));
      }
      try {
        stream.end();
      } catch {
        // The consumer failure remains authoritative over source cleanup.
      }
      try {
        await iterator.return?.();
      } catch {
        // The consumer failure remains authoritative over iterator cleanup.
      }
    }
  }
}

export class PiProviderAdapter implements ProviderAdapter {
  readonly id: string;

  constructor(private readonly options: PiProviderAdapterOptions) {
    this.id = options.providerId;
  }

  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    const effectiveModelId = input.model ?? this.options.modelId;
    const model = this.options.models.getModel(this.options.providerId, effectiveModelId);
    if (!model) {
      throw new ProviderHttpError(
        PROVIDER_FAILURE_CODES.configuration,
        `Provider model is not installed: ${this.options.providerId}/${effectiveModelId}.`,
      );
    }
    const provider = this.options.models.getProvider(this.options.providerId);
    if (!provider) {
      throw new ProviderHttpError(
        PROVIDER_FAILURE_CODES.configuration,
        `Provider is not installed: ${this.options.providerId}.`,
      );
    }
    const remaining = remainingMs(input.deadlineAt);
    if (remaining <= 0) throw deadlineError();
    const deadline = requestSignal(input.signal, remaining);
    const idleController = new AbortController();
    const consumerController = new AbortController();
    const signal = AbortSignal.any([input.signal, deadline.signal, idleController.signal, consumerController.signal]);
    let rawRequest: Record<string, unknown> = {
      provider: this.options.providerId,
      model: modelAudit(model),
    };
    let responseMeta: { status: number; headers: Record<string, string> } | undefined;
    let fetchFailure: unknown;
    let requestPayloadObserved = false;

    try {
      const effectiveCredential = await this.options.resolveCredential?.({ providerId: this.options.providerId, signal });
      signal.throwIfAborted();
      const auth = await this.options.models.getAuth(model, {
        ...(effectiveCredential === undefined ? {} : { apiKey: effectiveCredential }),
        signal,
      });
      if (auth === undefined) {
        throw new ProviderHttpError(
          PROVIDER_FAILURE_CODES.configuration,
          `Provider is not configured: ${this.options.providerId}.`,
        );
      }
      const requestRemaining = remainingMs(input.deadlineAt);
      if (requestRemaining <= 0) throw deadlineError();
      const requestApiKey = effectiveCredential ?? auth.auth.apiKey;
      const requestModel = auth.auth.baseUrl === undefined ? model : { ...model, baseUrl: auth.auth.baseUrl };
      const reasoning = normalizeThinkingLevel(input.reasoningEffort);
      const sessionId = input.correlationId ?? `${input.runSeed}-${input.delegateId}-${input.opportunityId}`;
      const delegateFetch = this.options.fetch ?? globalThis.fetch;
      const auditedFetch: typeof fetch = async (request, init) => {
        responseMeta = undefined;
        fetchFailure = undefined;
        try {
          const response = await delegateFetch(request, init);
          responseMeta = redactProviderAudit(responseAudit({
            status: response.status,
            headers: Object.fromEntries(response.headers.entries()),
          })) as { status: number; headers: Record<string, string> };
          return response;
        } catch (error) {
          fetchFailure = error;
          throw error;
        }
      };
      const streamOptions: ModelsSimpleStreamOptions = {
        ...(requestApiKey === undefined ? {} : { apiKey: requestApiKey }),
        ...(auth.auth.headers === undefined ? {} : { headers: auth.auth.headers }),
        ...(auth.env === undefined ? {} : { env: auth.env }),
        ...(reasoning === undefined ? {} : { reasoning }),
        ...(input.maxOutputTokens === undefined ? {} : { maxTokens: input.maxOutputTokens }),
        maxRetries: Math.max(0, (input.maxAttempts ?? 3) - 1),
        timeoutMs: Math.min(input.perRequestTimeoutMs, requestRemaining),
        signal,
        sessionId,
        ...(supportsFetchInstrumentation(requestModel) ? { fetch: auditedFetch } : {}),
        onPayload: (payload, requestModel) => {
          requestPayloadObserved = true;
          responseMeta = undefined;
          fetchFailure = undefined;
          rawRequest = redactProviderAudit({
            provider: this.options.providerId,
            model: modelAudit(requestModel),
            payload,
          }) as Record<string, unknown>;
        },
        onResponse: (response) => {
          responseMeta = redactProviderAudit(responseAudit(response)) as { status: number; headers: Record<string, string> };
        },
      };
      const context = toPiContext(input.messages ?? [{
        role: 'user',
        content: `You are a human MUN delegate. Use the available tool protocol for ${input.reason}.`,
      }], input.tools);
      const execute = async (): Promise<AssistantMessage> => {
        const stream = provider.streamSimple(requestModel, context, streamOptions);
        return input.onEvent === undefined
          ? raceWithSignal(stream.result(), signal)
          : consumeStream(stream, input, signal, idleController, consumerController);
      };
      const finalMessage = supportsFetchInstrumentation(requestModel)
        ? await execute()
        : await withGoogleResponseDiagnostics({
          api: requestModel.api,
          baseUrl: requestModel.baseUrl,
          start: () => {
            responseMeta = undefined;
            fetchFailure = undefined;
          },
          record: (response) => {
            responseMeta = redactProviderAudit(responseAudit(response)) as { status: number; headers: Record<string, string> };
          },
        }, execute);
      const rawResponse = redactProviderAudit({
        ...(responseMeta ?? {}),
        assistant: assistantAudit(finalMessage),
      }) as Record<string, unknown>;
      const result = toProviderCallResult(finalMessage, rawRequest, rawResponse);
      const responseRequestId = requestId(responseMeta);
      if (result.providerRequestId === undefined && responseRequestId !== undefined) {
        result.providerRequestId = responseRequestId;
      }
      return result;
    } catch (error) {
      const source = error instanceof PiAssistantMessageError && fetchFailure !== undefined ? fetchFailure : error;
      throw mapProviderError(source, input.signal, deadline.signal, responseMeta, requestPayloadObserved);
    } finally {
      deadline.dispose();
    }
  }

  async countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> {
    return {
      tokens: Math.ceil(Buffer.byteLength(input.text, 'utf8') / 2),
      method: 'byte_estimated',
    };
  }

  async probe(input: { reasoningEffort?: string } = {}): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const result = await this.complete({
      runSeed: 'probe',
      delegateId: 'probe',
      country: 'Probe',
      reason: 'motion_intent',
      continuation: 0,
      opportunityId: 'probe',
      messages: [{ role: 'user', content: 'Return a short acknowledgement.' }],
      ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
      signal: controller.signal,
      deadlineAt: Date.now() + 120_000,
      perRequestTimeoutMs: 120_000,
      maxAttempts: 1,
    });
    return {
      provider: this.options.providerId,
      model: this.options.modelId,
      connected: true,
      finishReason: result.finishReason ?? null,
      toolCalls: result.toolCalls.length,
    };
  }
}
