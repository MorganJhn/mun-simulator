import type { InvocationReason } from '../../contracts/src/index.js';

export interface ProviderToolCall { id: string; name: string; arguments: Record<string, unknown>; }
export interface ProviderMessage { role: 'system'|'user'|'assistant'|'tool'; content: string; toolCalls?: Array<{id:string;name:string;arguments:Record<string,unknown>}>; toolCallId?: string; }

export type ProviderStreamEvent = { channel: 'output' | 'reasoning' | 'tool'; content: string };
export interface ProviderCallInput { runSeed: string; delegateId: string; country: string; reason: InvocationReason; continuation: number; opportunityId: string; messages?: ProviderMessage[]; tools?: Array<Record<string,unknown>>; allowedToolNames?: string[]; model?: string; reasoningEffort?: string; maxOutputTokens?: number; correlationId?: string; maxAttempts?: number; streamingIdleTimeoutMs?: number; onEvent?: (event: ProviderStreamEvent) => void; /** Externally controlled abort signal; aborts the request and its retries (§5.2). */ signal: AbortSignal; /** Absolute opportunity deadline (epoch ms); never reset per retry (§5.2). */ deadlineAt: number; /** Per-request timeout budget (ms); clamped to the remaining deadline (§5.4). */ perRequestTimeoutMs: number; /** Current committed memory revisions (research/notebook) at input build time — lets deterministic adapters compute correct `expected_revision` values even when system writes (prep reset, listener observations) advanced the revision outside the visible message history. */ memoryRevisions?: { research: number; notebook: number }; }
export interface ProviderCallResult { content: string; toolCalls: ProviderToolCall[]; rawRequest: Record<string, unknown>; rawResponse: Record<string, unknown>; usage: { inputTokens: number; outputTokens: number; cachedTokens?:number }; finishReason?:string; providerRequestId?:string; exposedReasoning?:unknown; }
/** §audit BENCH-03: how a token count was produced. Heuristic counts must
 * never be presented as exact — telemetry records the method with the
 * value, and the recall threshold is calibrated against the same method
 * (byte_estimated) used for enforcement. */
export type TokenCountMethod = 'actual' | 'provider_reported' | 'tokenizer_estimated' | 'byte_estimated';

export interface ProviderAdapter { readonly id: string; complete(input: ProviderCallInput): Promise<ProviderCallResult>; countTokens(input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }>; probe(input?: { reasoningEffort?: string }): Promise<Record<string, unknown>>; }
export function redactSecrets(value: unknown): unknown { if(Array.isArray(value))return value.map(redactSecrets);if(value&&typeof value==='object'){const output:Record<string,unknown>={};for(const [key,entry] of Object.entries(value as Record<string,unknown>)){const secret=key.toLowerCase().includes('authorization')||key.toLowerCase().includes('api_key')||key.toLowerCase().includes('cookie');output[key]=secret?'[REDACTED]':redactSecrets(entry);}return output;}return value; }
