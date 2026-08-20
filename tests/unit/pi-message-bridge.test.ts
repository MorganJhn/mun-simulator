import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';
import { toPiContext, toProviderCallResult, toProviderStreamEvent } from '../../packages/providers/src/pi/message-bridge.js';

const openAiToolSchema = {
  type: 'function',
  function: {
    name: 'read_notes',
    description: 'Read the delegate notes.',
    strict: true,
    parameters: {
      type: 'object',
      properties: { revision: { type: 'string' } },
      required: ['revision'],
      additionalProperties: false,
    },
  },
};

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'openai-responses',
    provider: 'openai',
    model: 'gpt-test',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 123,
    ...overrides,
  };
}

describe('Pi message bridge', () => {
  it('preserves the required multi-turn harness history order', () => {
    const context = toPiContext([
      { role: 'system', content: 'Protocol' },
      { role: 'user', content: 'Speak' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_notes', arguments: {} }] },
      { role: 'tool', toolCallId: 'c1', content: '{"ok":true}' },
    ], [openAiToolSchema]);

    expect(context.systemPrompt).toBe('Protocol');
    expect(context.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'toolResult']);
    expect(context.messages.map((message) => message.timestamp)).toEqual([0, 0, 0]);
    expect(context.messages[0]).toMatchObject({ role: 'user', content: 'Speak' });
    expect(context.messages[1]).toMatchObject({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'c1', name: 'read_notes', arguments: {} }],
      stopReason: 'toolUse',
    });
    expect(context.messages[2]).toEqual({
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'read_notes',
      content: [{ type: 'text', text: '{"ok":true}' }],
      isError: false,
      timestamp: 0,
    });
  });

  it('coalesces multiple system prompts and keeps malformed tool output as text', () => {
    const context = toPiContext([
      { role: 'system', content: 'Protocol' },
      { role: 'system', content: 'Be concise' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read_notes', arguments: {} }] },
      { role: 'tool', toolCallId: 'c1', content: '{not-json' },
    ]);

    expect(context.systemPrompt).toBe('Protocol\n\nBe concise');
    expect(context.messages[1]).toMatchObject({
      role: 'toolResult',
      toolName: 'read_notes',
      content: [{ type: 'text', text: '{not-json' }],
    });
  });

  it('translates assistant text and OpenAI-shaped tool schemas without changing the schema', () => {
    const context = toPiContext([
      { role: 'assistant', content: 'I will check.', toolCalls: [{ id: 'c2', name: 'read_notes', arguments: { revision: 'latest' } }] },
    ], [openAiToolSchema]);

    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      content: [
        { type: 'text', text: 'I will check.' },
        { type: 'toolCall', id: 'c2', name: 'read_notes', arguments: { revision: 'latest' } },
      ],
    });
    expect(context.tools).toEqual([{
      name: 'read_notes',
      description: 'Read the delegate notes.',
      parameters: openAiToolSchema.function.parameters,
      constrainedSampling: { type: 'json_schema', strict: 'require' },
    }]);
  });

  it('maps final text, reasoning, tool calls, usage, stop reason, and response ID', () => {
    const message = assistant({
      content: [
        { type: 'thinking', thinking: 'Check notes. ' },
        { type: 'text', text: 'First. ' },
        { type: 'toolCall', id: 'c3', name: 'read_notes', arguments: { revision: 'latest' } },
        { type: 'thinking', thinking: 'Then answer.' },
        { type: 'text', text: 'Second.' },
      ],
      usage: {
        input: 21,
        output: 8,
        cacheRead: 5,
        cacheWrite: 3,
        reasoning: 2,
        totalTokens: 32,
        cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
      },
      stopReason: 'toolUse',
      responseId: 'resp_123',
    });

    expect(toProviderCallResult(message, { request: true }, { status: 200 })).toEqual({
      content: 'First. Second.',
      toolCalls: [{ id: 'c3', name: 'read_notes', arguments: { revision: 'latest' } }],
      rawRequest: { request: true },
      rawResponse: { status: 200 },
      usage: { inputTokens: 21, outputTokens: 8, cachedTokens: 5 },
      finishReason: 'tool_calls',
      providerRequestId: 'resp_123',
      exposedReasoning: 'Check notes. Then answer.',
    });
  });

  it('redacts nested request and response audit secrets at the result boundary', () => {
    const sentinel = 'SENTINEL_BRIDGE_SECRET';

    const result = toProviderCallResult(
      assistant(),
      {
        headers: { Authorization: `Bearer ${sentinel}` },
        body: { nested: { apiKey: sentinel }, safeRequest: 'visible' },
      },
      {
        headers: { cookie: sentinel, 'set-cookie': sentinel },
        body: { nested: { access_token: sentinel }, safeResponse: 'visible' },
      },
    );

    expect(JSON.stringify({ rawRequest: result.rawRequest, rawResponse: result.rawResponse })).not.toContain(sentinel);
    expect(result.rawRequest).toEqual({
      headers: { Authorization: '[REDACTED]' },
      body: { nested: { apiKey: '[REDACTED]' }, safeRequest: 'visible' },
    });
    expect(result.rawResponse).toEqual({
      headers: { cookie: '[REDACTED]', 'set-cookie': '[REDACTED]' },
      body: { nested: { access_token: '[REDACTED]' }, safeResponse: 'visible' },
    });
  });

  it.each([
    ['error' as const, 'Provider rejected the request.'],
    ['aborted' as const, 'Provider request was aborted.'],
  ])('rejects %s assistant messages with their error messages', (stopReason, errorMessage) => {
    expect(() => toProviderCallResult(assistant({ stopReason, errorMessage }))).toThrow(errorMessage);
  });

  it('maps only text, thinking, and tool-call start stream events', () => {
    const partial = assistant({
      content: [
        { type: 'text', text: 'Hello' },
        { type: 'thinking', thinking: 'Plan' },
        { type: 'toolCall', id: 'c4', name: 'read_notes', arguments: {} },
      ],
      stopReason: 'pending',
    });
    const events: AssistantMessageEvent[] = [
      { type: 'text_delta', contentIndex: 0, delta: 'lo', partial },
      { type: 'thinking_delta', contentIndex: 1, delta: 'an', partial },
      { type: 'toolcall_start', contentIndex: 2, partial },
      { type: 'toolcall_delta', contentIndex: 2, delta: '{}', partial },
      { type: 'done', reason: 'toolUse', message: assistant({ stopReason: 'toolUse' }) },
    ];

    expect(events.map(toProviderStreamEvent)).toEqual([
      { channel: 'output', content: 'lo' },
      { channel: 'reasoning', content: 'an' },
      { channel: 'tool', content: 'read_notes' },
      undefined,
      undefined,
    ]);
  });
});
