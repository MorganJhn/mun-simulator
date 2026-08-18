/**
 * §LLM-monitor test fixture: a per-delegate scripted provider that
 * distinguishes judge calls (correlationId suffix `-judge`) from delegate
 * calls. Judge usage is intentionally LARGE so any leak of judge tokens
 * into the delegate's generated-token budget is caught by assertions.
 */
import type { ProviderAdapter, ProviderCallInput, ProviderCallResult, TokenCountMethod } from '../../packages/providers/src/index.js';

export type ScriptedCall = { name: string; arguments: Record<string, unknown> };
export type ScriptedBatch = ScriptedCall[];

/** The nudge the fixture judge returns — asserted verbatim in payloads. */
export const NUDGE = 'Nudge the delegate toward deeper research on enforcement cooperation and conclude cleanly when the artifacts are substantive.';

export class LlmMonitorProvider implements ProviderAdapter {
  readonly id = 'llm-monitor';
  private readonly cursor = new Map<string, number>();
  readonly delegateInputs: Array<{ delegateId: string; continuation: number; correlationId: string; judge: boolean; messages: unknown[] }> = [];
  constructor(
    private readonly script: ScriptedBatch[],
    private readonly outputTokensPerCall: number,
    private readonly judgeMode: 'nudge' | 'empty' | 'throw',
    readonly perDelegate: Map<string, ScriptedBatch[]> = new Map(),
  ) {}
  async complete(input: ProviderCallInput): Promise<ProviderCallResult> {
    const judge = input.correlationId?.endsWith('-judge') ?? false;
    this.delegateInputs.push({ delegateId: input.delegateId, continuation: input.continuation, correlationId: input.correlationId ?? '', judge, messages: input.messages ?? [] });
    if (judge) {
      if (this.judgeMode === 'throw') throw new Error('judge transport failure');
      return {
        content: this.judgeMode === 'nudge' ? 'Nudge the delegate toward deeper research on enforcement cooperation and conclude cleanly when the artifacts are substantive.' : '',
        toolCalls: [],
        rawRequest: { adapter: 'llm-monitor', judge: true },
        rawResponse: {},
        usage: { inputTokens: 50, outputTokens: 5_000, cachedTokens: 0 },
        finishReason: 'stop',
        providerRequestId: 'judge_' + input.correlationId,
      };
    }
    const cursor = this.cursor.get(input.delegateId) ?? 0;
    this.cursor.set(input.delegateId, cursor + 1);
    const batch = (this.perDelegate.get(input.delegateId) ?? this.script)[cursor] ?? [];
    return {
      content: '',
      toolCalls: batch.map((call, index) => ({ id: `call_llm_${input.delegateId}_${cursor}_${index}`, ...call })),
      rawRequest: { adapter: 'llm-monitor' },
      rawResponse: { cursor },
      usage: { inputTokens: 100, outputTokens: this.outputTokensPerCall, cachedTokens: 0 },
      finishReason: batch.length ? 'tool_calls' : 'stop',
      providerRequestId: 'delegate_' + input.delegateId + '_' + cursor,
    };
  }
  countTokens(_input: { text: string }): Promise<{ tokens: number; method: TokenCountMethod }> {
    return Promise.resolve({ tokens: 0, method: 'byte_estimated' });
  }
  probe(): Promise<Record<string, unknown>> { return Promise.resolve({}); }
}
