import { describe, expect, it } from 'vitest';
import { toProviderStreamEvent } from '../../packages/providers/src/pi/message-bridge.js';
import type { AssistantMessageEvent } from '@earendil-works/pi-ai';

describe('Pi streaming (replaces OpenAIStreamAccumulator)', () => {
  it('converts Pi text_delta, thinking_delta, and tool events to provider stream events', () => {
    const events: Array<{ channel: string; content: string }> = [];
    const push = (event: AssistantMessageEvent) => {
      const converted = toProviderStreamEvent(event);
      if (converted) events.push(converted);
    };
    push({ type: 'text_delta', contentIndex: 0, delta: 'Prepared. ', partial: { role: 'assistant', content: [], api: 'openai-responses', provider: 'test', model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'pending', timestamp: 0 } as unknown as import('@earendil-works/pi-ai').AssistantMessage });
    push({ type: 'thinking_delta', contentIndex: 1, delta: 'Checking policy. ', partial: { role: 'assistant', content: [], api: 'openai-responses', provider: 'test', model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'pending', timestamp: 0 } as unknown as import('@earendil-works/pi-ai').AssistantMessage });
    push({ type: 'toolcall_start', contentIndex: 2, partial: { role: 'assistant', content: [], api: 'openai-responses', provider: 'test', model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'pending', timestamp: 0 } as unknown as import('@earendil-works/pi-ai').AssistantMessage });

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ channel: 'output', content: 'Prepared. ' }),
        expect.objectContaining({ channel: 'reasoning', content: 'Checking policy. ' }),
      ]),
    );
  });
});
