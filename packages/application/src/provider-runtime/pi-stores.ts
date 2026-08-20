import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore, ModelsStore, ModelsStoreEntry, ModelsStoreOperationOptions } from '@earendil-works/pi-ai';
import type { HarnessDatabase } from '../../../persistence/src/index.js';

type SettingsStore = Pick<HarnessDatabase, 'db' | 'setting' | 'setSetting' | 'clearSetting'>;

const PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function settingKey(namespace: 'credential' | 'models', providerId: string): string {
  if (!PROVIDER_ID_PATTERN.test(providerId)) throw new Error(`Invalid provider ID: ${providerId}`);
  return `provider.${namespace}.${providerId}`;
}

function parseJson<T>(value: string): T {
  return JSON.parse(value) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === 'string');
}

function isCredential(value: unknown): value is Credential {
  if (!isRecord(value)) return false;
  if (value.type === 'api_key') return (value.key === undefined || typeof value.key === 'string') && (value.env === undefined || isStringRecord(value.env));
  return value.type === 'oauth' && typeof value.refresh === 'string' && typeof value.access === 'string' && typeof value.expires === 'number' && Number.isFinite(value.expires);
}

function parseCredential(value: string): Credential {
  const credential = parseJson<unknown>(value);
  if (!isCredential(credential)) throw new TypeError('Stored Pi credential is invalid.');
  return credential;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isJsonValue(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (isFiniteNumber(value)) return true;
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return false;
    ancestors.add(value);
    const valid = value.every((item) => isJsonValue(item, ancestors));
    ancestors.delete(value);
    return valid;
  }
  if (!isRecord(value)) return false;
  if (ancestors.has(value)) return false;
  ancestors.add(value);
  const valid = Object.values(value).every((item) => isJsonValue(item, ancestors));
  ancestors.delete(value);
  return valid;
}

function isModelCostRates(value: unknown): value is Record<'input' | 'output' | 'cacheRead' | 'cacheWrite', number> {
  return isRecord(value)
    && isFiniteNumber(value.input)
    && isFiniteNumber(value.output)
    && isFiniteNumber(value.cacheRead)
    && isFiniteNumber(value.cacheWrite);
}

function isModelCostTier(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const inputTokensAbove = value.inputTokensAbove;
  return isModelCostRates(value) && isFiniteNumber(inputTokensAbove);
}

function isModelCost(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const tiers = value.tiers;
  return isModelCostRates(value) && (tiers === undefined || (Array.isArray(tiers) && tiers.every(isModelCostTier)));
}

const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function isThinkingLevelMap(value: unknown): boolean {
  return isRecord(value) && Object.entries(value).every(([level, mapped]) => THINKING_LEVELS.has(level) && (typeof mapped === 'string' || mapped === null));
}

type ValueValidator = (value: unknown) => boolean;

function isObjectWith(value: unknown, validators: Record<string, ValueValidator>): boolean {
  return isRecord(value) && Object.entries(value).every(([key, entry]) => Object.hasOwn(validators, key) && (validators[key]?.(entry) ?? false));
}

function oneOf(values: readonly string[]): ValueValidator {
  return (value) => typeof value === 'string' && values.includes(value);
}

const isBoolean: ValueValidator = (value) => typeof value === 'boolean';
const isString: ValueValidator = (value) => typeof value === 'string';
const isFiniteNumberOrString: ValueValidator = (value) => isFiniteNumber(value) || typeof value === 'string';
const isStringArray: ValueValidator = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
const isSessionAffinityFormat = oneOf(['openai', 'openai-nosession', 'openrouter']);

function isChatTemplateKwargValue(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || isFiniteNumber(value)) return true;
  return isObjectWith(value, {
    $var: oneOf(['thinking.enabled', 'thinking.effort']),
    omitWhenOff: isBoolean,
  }) && isRecord(value) && '$var' in value;
}

function isChatTemplateKwargs(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every(isChatTemplateKwargValue);
}

function isOpenRouterRouting(value: unknown): boolean {
  const isSort: ValueValidator = (entry) => typeof entry === 'string' || isObjectWith(entry, { by: isString, partition: (partition) => typeof partition === 'string' || partition === null });
  const isPrice: ValueValidator = (entry) => isObjectWith(entry, { prompt: isFiniteNumberOrString, completion: isFiniteNumberOrString, image: isFiniteNumberOrString, audio: isFiniteNumberOrString, request: isFiniteNumberOrString });
  const isPercentile: ValueValidator = (entry) => isFiniteNumber(entry) || isObjectWith(entry, { p50: isFiniteNumber, p75: isFiniteNumber, p90: isFiniteNumber, p99: isFiniteNumber });
  return isObjectWith(value, {
    allow_fallbacks: isBoolean,
    require_parameters: isBoolean,
    data_collection: oneOf(['deny', 'allow']),
    zdr: isBoolean,
    enforce_distillable_text: isBoolean,
    order: isStringArray,
    only: isStringArray,
    ignore: isStringArray,
    quantizations: isStringArray,
    sort: isSort,
    max_price: isPrice,
    preferred_min_throughput: isPercentile,
    preferred_max_latency: isPercentile,
  });
}

function isVercelGatewayRouting(value: unknown): boolean {
  return isObjectWith(value, { only: isStringArray, order: isStringArray });
}

function isOpenAICompletionsCompatibility(value: unknown): boolean {
  return isObjectWith(value, {
    supportsStore: isBoolean,
    supportsDeveloperRole: isBoolean,
    supportsReasoningEffort: isBoolean,
    supportsUsageInStreaming: isBoolean,
    supportsFinishReason: isBoolean,
    maxTokensField: oneOf(['max_completion_tokens', 'max_tokens']),
    requiresToolResultName: isBoolean,
    requiresAssistantAfterToolResult: isBoolean,
    requiresThinkingAsText: isBoolean,
    requiresReasoningContentOnAssistantMessages: isBoolean,
    thinkingFormat: oneOf(['openai', 'openrouter', 'deepseek', 'together', 'baseten', 'zai', 'qwen', 'chat-template', 'qwen-chat-template', 'string-thinking', 'ant-ling']),
    chatTemplateKwargs: isChatTemplateKwargs,
    chatTemplateArgs: isChatTemplateKwargs,
    openRouterRouting: isOpenRouterRouting,
    vercelGatewayRouting: isVercelGatewayRouting,
    zaiToolStream: isBoolean,
    supportsThinkingTokenBudget: isBoolean,
    supportsOpenAIGrammarTools: isBoolean,
    supportsStrictMode: isBoolean,
    cacheControlFormat: oneOf(['anthropic']),
    sendSessionAffinityHeaders: isBoolean,
    deferredToolsMode: oneOf(['kimi']),
    sessionAffinityFormat: isSessionAffinityFormat,
    supportsLongCacheRetention: isBoolean,
  });
}

function isOpenAIResponsesCompatibility(value: unknown): boolean {
  return isObjectWith(value, {
    supportsDeveloperRole: isBoolean,
    sessionAffinityFormat: isSessionAffinityFormat,
    supportsLongCacheRetention: isBoolean,
    supportsStrictMode: isBoolean,
    supportsOpenAIGrammarTools: isBoolean,
    supportsAdditionalTools: isBoolean,
    supportsToolSearch: isBoolean,
    supportsExplicitPromptCacheMode: isBoolean,
  });
}

function isAnthropicCompatibility(value: unknown): boolean {
  return isObjectWith(value, {
    supportsEagerToolInputStreaming: isBoolean,
    supportsLongCacheRetention: isBoolean,
    sendSessionAffinityHeaders: isBoolean,
    supportsCacheControlOnTools: isBoolean,
    supportsTemperature: isBoolean,
    forceAdaptiveThinking: isBoolean,
    allowEmptySignature: isBoolean,
    supportsStrictTools: isBoolean,
    supportsToolReferences: isBoolean,
  });
}

function isCompatibility(value: unknown, api: string): boolean {
  if (api === 'openai-completions') return isOpenAICompletionsCompatibility(value);
  if (api === 'openai-responses' || api === 'azure-openai-responses' || api === 'openai-codex-responses') return isOpenAIResponsesCompatibility(value);
  if (api === 'anthropic-messages') return isAnthropicCompatibility(value);
  if (api === 'bedrock-converse-stream') return isObjectWith(value, { supportsStrictMode: isBoolean });
  return false;
}

function isModel(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string'
    && typeof value.name === 'string'
    && typeof value.api === 'string'
    && typeof value.provider === 'string'
    && typeof value.baseUrl === 'string'
    && typeof value.reasoning === 'boolean'
    && Array.isArray(value.input)
    && value.input.every((input) => input === 'text' || input === 'image')
    && isModelCost(value.cost)
    && isFiniteNumber(value.contextWindow)
    && isFiniteNumber(value.maxTokens)
    && (value.thinkingLevelMap === undefined || isThinkingLevelMap(value.thinkingLevelMap))
    && (value.samplingParams === undefined || (isRecord(value.samplingParams) && isJsonValue(value.samplingParams)))
    && (value.headers === undefined || isStringRecord(value.headers))
    && (value.compat === undefined || isCompatibility(value.compat, value.api));
}

function isModelsStoreEntry(value: unknown): value is ModelsStoreEntry {
  if (!isRecord(value) || !Array.isArray(value.models) || !value.models.every(isModel)) return false;
  return (value.lastModified === undefined || isFiniteNumber(value.lastModified))
    && (value.checkedAt === undefined || isFiniteNumber(value.checkedAt))
    && (value.etag === undefined || typeof value.etag === 'string');
}

function parseModelsStoreEntry(value: string): ModelsStoreEntry {
  const entry = parseJson<unknown>(value);
  if (!isModelsStoreEntry(entry)) throw new TypeError('Stored Pi model entry is invalid.');
  return entry;
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function raceWithAbortSignal<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  if (signal.aborted) {
    void operation.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void operation.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
    if (signal.aborted) onAbort();
  });
}

function stringifyJson(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new TypeError('Pi store values must be JSON-serializable.');
  return serialized;
}

export class SettingsCredentialStore implements CredentialStore {
  private readonly chains = new Map<string, Promise<void>>();

  constructor(private readonly store: SettingsStore) {
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const row = this.store.setting(settingKey('credential', providerId));
    if (!row) return undefined;
    return parseCredential(row.value);
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    const credentials: CredentialInfo[] = [];
    const rows = this.store.db
      .prepare("SELECT setting_id AS settingId, value FROM settings_store WHERE setting_id LIKE 'provider.credential.%' ORDER BY setting_id")
      .all() as Array<{ settingId: string; value: string }>;
    for (const row of rows) {
      const providerId = row.settingId.slice('provider.credential.'.length);
      if (!PROVIDER_ID_PATTERN.test(providerId)) continue;
      const credential = parseCredential(row.value);
      credentials.push({ providerId, type: credential.type });
    }
    return credentials;
  }

  modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: AuthOperationOptions): Promise<Credential | undefined> {
    const key = settingKey('credential', providerId);
    options?.signal?.throwIfAborted();
    return this.enqueue(providerId, async () => {
      options?.signal?.throwIfAborted();
      const current = this.store.setting(key);
      const currentCredential = current ? parseCredential(current.value) : undefined;
      const next = await fn(currentCredential);
      options?.signal?.throwIfAborted();
      if (next !== undefined) {
        if (!isCredential(next)) throw new TypeError('Pi credential is invalid.');
        this.store.setSetting(key, stringifyJson(next), new Date().toISOString());
      }
      return next ?? currentCredential;
    }, options?.signal);
  }

  delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    const key = settingKey('credential', providerId);
    options?.signal?.throwIfAborted();
    return this.enqueue(providerId, async () => {
      options?.signal?.throwIfAborted();
      this.store.clearSetting(key);
    }, options?.signal);
  }

  private enqueue<T>(providerId: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const previous = this.chains.get(providerId) ?? Promise.resolve();
    const queued = (async () => {
      await previous.catch(() => undefined);
      return task();
    })();
    const tail = queued.then(() => undefined, () => undefined);
    this.chains.set(providerId, tail);
    void tail.then(() => {
      if (this.chains.get(providerId) === tail) this.chains.delete(providerId);
    });
    return raceWithAbortSignal(queued, signal);
  }
}

export class SettingsModelsStore implements ModelsStore {
  constructor(private readonly store: SettingsStore) {
  }

  async read(providerId: string, options?: ModelsStoreOperationOptions): Promise<ModelsStoreEntry | undefined> {
    options?.signal?.throwIfAborted();
    const row = this.store.setting(settingKey('models', providerId));
    return row ? parseModelsStoreEntry(row.value) : undefined;
  }

  async write(providerId: string, entry: ModelsStoreEntry, options?: ModelsStoreOperationOptions): Promise<void> {
    options?.signal?.throwIfAborted();
    if (!isModelsStoreEntry(entry)) throw new TypeError('Pi model entry is invalid.');
    this.store.setSetting(settingKey('models', providerId), stringifyJson(entry), new Date().toISOString());
  }

  async delete(providerId: string, options?: ModelsStoreOperationOptions): Promise<void> {
    options?.signal?.throwIfAborted();
    this.store.clearSetting(settingKey('models', providerId));
  }
}
