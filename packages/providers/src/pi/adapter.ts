import {
  ModelsError,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Model,
  type Models,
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

const DEFAULT_STREAMING_IDLE_TIMEOUT_MS = 60_000;
const KEYLESS_RUNTIME_SENTINEL = 'custom-openai-keyless-runtime';
const AUDIT_RESPONSE_HEADERS = new Set(['content-type', 'request-id', 'retry-after', 'x-request-id']);
const STABLE_PROVIDER_CODES = new Set<string>(Object.values(PROVIDER_FAILURE_CODES));
const THINKING_LEVELS = new Set<ThinkingLevel>(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export interface PiProviderAdapterOptions {
  models: Pick<Models, 'getModel' | 'streamSimple'>;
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

function responseAudit(response: ProviderResponse): { status: number; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(response.headers)) {
    const normalized = name.toLowerCase();
    if (AUDIT_RESPONSE_HEADERS.has(normalized)) headers[normalized] = value;
  }
  return { status: response.status, headers };
}

function assistantAudit(message: AssistantMessage): Record<string, unknown> {
  return {
    api: message.api,
    provider: message.provider,
    model: message.model,
    responseModel: message.responseModel ?? null,
    responseId: message.responseId ?? null,
    stopReason: message.stopReason,
    rawStopReason: message.rawStopReason ?? null,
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
  cause: unknown,
): ProviderHttpError {
  const status = response?.status ?? structuredStatus(cause);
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
    { cause },
  );
}

function mapProviderError(
  error: unknown,
  inputSignal: AbortSignal,
  deadlineSignal: AbortSignal,
  response: { status: number; headers: Record<string, string> } | undefined,
): unknown {
  if (inputSignal.aborted) return abortReason(inputSignal);
  if (deadlineSignal.aborted) {
    const reason = abortReason(deadlineSignal);
    return reason instanceof OpportunityDeadlineExceededError ? deadlineError(reason) : reason;
  }
  if (error instanceof OpportunityDeadlineExceededError) return deadlineError(error);
  if (error instanceof ProviderHttpError) return error;

  if (isRecord(error) && typeof error.code === 'string' && STABLE_PROVIDER_CODES.has(error.code)) {
    return providerError(error.code as ProviderFailureCode, response, error);
  }
  if (error instanceof ModelsError) {
    const code = error.code === 'auth' || error.code === 'oauth' || error.code === 'provider'
      ? PROVIDER_FAILURE_CODES.configuration
      : error.code === 'model_validation' || error.code === 'stream'
        ? PROVIDER_FAILURE_CODES.rejected
        : PROVIDER_FAILURE_CODES.transport;
    return providerError(code, response, error);
  }

  const status = response?.status !== undefined && response.status >= 300
    ? response.status
    : structuredStatus(error);
  if (status !== undefined) return providerError(providerFailureCodeForStatus(status), response, error);

  if (isRecord(error) && (error.code === 'provider_origin_forbidden' || error.code === 'provider_redirect')) {
    return providerError(PROVIDER_FAILURE_CODES.rejected, response, error);
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return providerError(PROVIDER_FAILURE_CODES.timeout, response, error);
  }
  if (error instanceof PiAssistantMessageError && error.stopReason === 'aborted') {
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
): Promise<AssistantMessage> {
  const iterator = stream[Symbol.asyncIterator]();
  const idleTimeoutMs = Math.max(1, input.streamingIdleTimeoutMs ?? DEFAULT_STREAMING_IDLE_TIMEOUT_MS);
  while (true) {
    const next = await nextStreamEvent(iterator, idleTimeoutMs, signal, idleController);
    if (next.done) break;
    const converted = toProviderStreamEvent(next.value);
    if (converted !== undefined) input.onEvent?.(converted);
  }
  return raceWithSignal(stream.result(), signal);
}

export class PiProviderAdapter implements ProviderAdapter {
  readonly id: string;

  constructor(private readonly options: PiProviderAdapterOptions) {
    this.id = options.providerId;
  }

  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    const model = this.options.models.getModel(this.options.providerId, this.options.modelId);
    if (!model) {
      throw new ProviderHttpError(
        PROVIDER_FAILURE_CODES.configuration,
        `Provider model is not installed: ${this.options.providerId}/${this.options.modelId}.`,
      );
    }

    const remaining = remainingMs(input.deadlineAt);
    if (remaining <= 0) throw deadlineError();
    const deadline = requestSignal(input.signal, remaining);
    const idleController = new AbortController();
    const signal = AbortSignal.any([input.signal, deadline.signal, idleController.signal]);
    let rawRequest: Record<string, unknown> = {
      provider: this.options.providerId,
      model: modelAudit(model),
    };
    let responseMeta: { status: number; headers: Record<string, string> } | undefined;
    let fetchFailure: unknown;

    try {
      const effectiveCredential = await this.options.resolveCredential?.({ providerId: this.options.providerId, signal });
      signal.throwIfAborted();
      const requestRemaining = remainingMs(input.deadlineAt);
      if (requestRemaining <= 0) throw deadlineError();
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
        ...(effectiveCredential === undefined ? {} : { apiKey: effectiveCredential }),
        ...(reasoning === undefined ? {} : { reasoning }),
        ...(input.maxOutputTokens === undefined ? {} : { maxTokens: input.maxOutputTokens }),
        maxRetries: Math.max(0, (input.maxAttempts ?? 3) - 1),
        timeoutMs: Math.min(input.perRequestTimeoutMs, requestRemaining),
        signal,
        sessionId,
        fetch: auditedFetch,
        onPayload: (payload, requestModel) => {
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
      const stream = this.options.models.streamSimple(model, context, streamOptions);
      const finalMessage = input.onEvent === undefined
        ? await raceWithSignal(stream.result(), signal)
        : await consumeStream(stream, input, signal, idleController);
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
      throw mapProviderError(source, input.signal, deadline.signal, responseMeta);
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
