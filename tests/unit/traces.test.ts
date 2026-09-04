import { describe, expect, it } from 'vitest';
import { parseMessage, parseRunTraces, type TraceRowInputs } from '../../packages/traces/src/index.js';

const deepseekResponse = {
  id: '32cea4b0-d25a-446a-bce8-7900b179ab91',
  object: 'chat.completion',
  created: 1785814898,
  model: 'deepseek-v4-flash',
  choices: [
    {
      index: 0,
      finish_reason: 'tool_calls',
      logprobs: null,
      message: {
        role: 'assistant',
        content: '',
        reasoning_content: 'Let me start by understanding the task. I am the delegate of China.',
        tool_calls: [
          { index: 0, id: 'call_search_1', type: 'function', function: { name: 'search_sources', arguments: '{"query":"PAROS","max_results":6}' } },
        ],
      },
    },
  ],
  usage: { prompt_tokens: 921, completion_tokens: 47, prompt_tokens_details: { cached_tokens: 512 } },
};

const harnessResponse = {
  ...deepseekResponse,
  _harness: { finish_reason: 'tool_calls', provider_request_id: 'req_x9', exposed_reasoning: 'Harness-copied reasoning text.' },
};

const deepseekRequest = {
  endpoint: 'https://opencode.ai/zen/go/v1',
  authorization: '[REDACTED]',
  body: { model: 'deepseek-v4-flash', reasoning_effort: 'high', messages: [{ role: 'system', content: 'protocol' }], tools: [] },
};

/** pi-ai openai-completions envelope (opencode-go / mimo adapters): the
 * assistant block carries reasoning_content with NO choices array. */
const piAssistantResponse = {
  status: 200,
  headers: { 'content-type': 'text/event-stream' },
  assistant: {
    api: 'openai-completions',
    provider: 'opencode-go',
    model: 'mimo-v2.5',
    responseModel: 'mimo-v2.5',
    responseId: 'resp_1',
    stopReason: 'toolCalls',
    rawStopReason: 'tool_use',
    reasoning_content: 'I need to respond to the roll call with only a submit_roll_call call.',
    usage: { inputTokens: 100, outputTokens: 20 },
  },
};

describe('parseMessage', () => {
  it('extracts reasoning, tool calls, usage, and ids from a real provider response', () => {
    const message = parseMessage({
      id: 'pmsg_run_x_inv_del_preparation_research_0',
      session_id: 'ses_del_preparation_1',
      invocation_id: 'inv_1',
      message_order: 0,
      role: 'assistant',
      normalized_content: '',
      normalized_payload_json: null,
      raw_request_json: JSON.stringify(deepseekRequest),
      raw_response_json: JSON.stringify(deepseekResponse),
      created_at: '2026-07-01T00:00:00.000Z',
    });
    expect(message.reasoning).toContain('Let me start by understanding the task');
    expect(message.toolCallIds).toEqual(['call_search_1']);
    expect(message.finishReason).toBe('tool_calls');
    expect(message.providerRequestId).toBe('32cea4b0-d25a-446a-bce8-7900b179ab91');
    expect(message.model).toBe('deepseek-v4-flash');
    expect(message.usage).toEqual({ inputTokens: 921, outputTokens: 47, cachedTokens: 512 });
    expect(message.adapter).toBe('opencode-go-v1');
  });

  it('prefers the _harness envelope on newer stored payloads', () => {
    const message = parseMessage({
      id: 'pmsg_run_x_inv_del_preparation_research_1',
      session_id: 'ses_del_preparation_1',
      invocation_id: 'inv_2',
      message_order: 0,
      role: 'assistant',
      normalized_content: '',
      normalized_payload_json: null,
      raw_request_json: JSON.stringify(deepseekRequest),
      raw_response_json: JSON.stringify(harnessResponse),
      created_at: '2026-07-01T00:00:00.001Z',
    });
    expect(message.reasoning).toBe('Harness-copied reasoning text.');
    expect(message.providerRequestId).toBe('req_x9');
    expect(message.usage).toEqual({ inputTokens: 921, outputTokens: 47, cachedTokens: 512 });
  });

  it('reads reasoning from the pi-ai assistant envelope (no choices array)', () => {
    const message = parseMessage({
      id: 'pmsg_run_x_inv_del_roll_call_0',
      session_id: 'ses_del_roll_call_1',
      invocation_id: 'inv_3',
      message_order: 0,
      role: 'assistant',
      normalized_content: '',
      normalized_payload_json: null,
      raw_request_json: JSON.stringify(deepseekRequest),
      raw_response_json: JSON.stringify(piAssistantResponse),
      created_at: '2026-07-01T00:00:00.002Z',
    });
    expect(message.reasoning).toBe('I need to respond to the roll call with only a submit_roll_call call.');
    expect(message.model).toBe('mimo-v2.5');
    expect(message.finishReason).toBe('toolCalls');
  });

  it('parses mock rows without reasoning or usage', () => {
    const message = parseMessage({
      id: 'pmsg_run_x_inv_del_motion_intent_0',
      session_id: null,
      invocation_id: 'inv_3',
      message_order: 0,
      role: 'assistant',
      normalized_content: '',
      normalized_payload_json: JSON.stringify({ role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'raise_motion', arguments: { topic: 'X' } }] }),
      raw_request_json: JSON.stringify({ adapter: 'deterministic-mock', reason: 'motion_intent' }),
      raw_response_json: JSON.stringify({ tool: 'raise_motion', arguments: { topic: 'X' } }),
      created_at: '2026-07-01T00:00:01.000Z',
    });
    expect(message.reasoning).toBeNull();
    expect(message.usage).toEqual({ inputTokens: null, outputTokens: null, cachedTokens: null });
    expect(message.adapter).toBe('deterministic-mock');
    expect(message.finishReason).toBeNull();
    expect(message.model).toBeNull();
    expect(message.toolCallIds).toEqual(['call_1']);
  });

  it('parses tool rows and derives the answered call id from the payload', () => {
    const message = parseMessage({
      id: 'pmsg_tool_call_42',
      session_id: 'ses_del_preparation_1',
      invocation_id: 'inv_3',
      message_order: 1,
      role: 'tool',
      normalized_content: '{"ok":true}',
      normalized_payload_json: JSON.stringify({ role: 'tool', content: '{"ok":true}', toolCallId: 'call_42' }),
      raw_request_json: null,
      raw_response_json: null,
      created_at: '2026-07-01T00:00:01.100Z',
    });
    expect(message.role).toBe('tool');
    expect(message.toolCallIds).toEqual(['call_42']);
    expect(message.content).toBe('{"ok":true}');
    expect(message.reasoning).toBeNull();
  });

  it('falls back to the id prefix when the tool payload is missing', () => {
    const message = parseMessage({
      id: 'pmsg_tool_call_99',
      session_id: null,
      invocation_id: null,
      message_order: 1,
      role: 'tool',
      normalized_content: '{}',
      normalized_payload_json: null,
      raw_request_json: null,
      raw_response_json: null,
      created_at: '2026-07-01T00:00:02.000Z',
    });
    expect(message.toolCallIds).toEqual(['call_99']);
  });

  it('tolerates unparseable raw payloads', () => {
    const message = parseMessage({
      id: 'pmsg_bad',
      session_id: null,
      invocation_id: 'inv_4',
      message_order: 0,
      role: 'assistant',
      normalized_content: 'plain text',
      normalized_payload_json: '{broken json',
      raw_request_json: 'also broken',
      raw_response_json: null,
      created_at: '2026-07-01T00:00:03.000Z',
    });
    expect(message.content).toBe('plain text');
    expect(message.reasoning).toBeNull();
    expect(message.toolCallIds).toEqual([]);
  });

  it('normalizes block-style reasoning arrays', () => {
    const message = parseMessage({
      id: 'pmsg_blocks',
      session_id: null,
      invocation_id: 'inv_5',
      message_order: 0,
      role: 'assistant',
      normalized_content: '',
      normalized_payload_json: null,
      raw_request_json: null,
      raw_response_json: JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'x', reasoning: [{ text: 'First block' }, { text: 'Second block' }] } }] }),
      created_at: '2026-07-01T00:00:04.000Z',
    });
    expect(message.reasoning).toBe('First block\n\nSecond block');
  });
});

describe('parseInvocationTrace', () => {
  const baseInputs: TraceRowInputs = {
    messages: [
      {
        id: 'pmsg_run_x_inv_del_preparation_research_0',
        session_id: 'ses_del_preparation_1',
        invocation_id: 'inv_1',
        message_order: 0,
        role: 'assistant',
        normalized_content: '',
        normalized_payload_json: null,
        raw_request_json: JSON.stringify(deepseekRequest),
        raw_response_json: JSON.stringify(deepseekResponse),
        created_at: '2026-07-01T00:00:00.000Z',
      },
      {
        id: 'pmsg_tool_call_search_1',
        session_id: 'ses_del_preparation_1',
        invocation_id: 'inv_1',
        message_order: 1,
        role: 'tool',
        normalized_content: '{"ok":true,"data":{"results":[]}}',
        normalized_payload_json: JSON.stringify({ role: 'tool', content: '{"ok":true,"data":{"results":[]}}', toolCallId: 'call_search_1' }),
        raw_request_json: null,
        raw_response_json: null,
        created_at: '2026-07-01T00:00:00.900Z',
      },
    ],
    toolCalls: [
      {
        id: 'tc_1',
        invocation_id: 'inv_1',
        provider_call_id: 'call_search_1',
        name: 'search_sources',
        arguments_json: '{"query":"PAROS","max_results":6}',
        result_json: '{"ok":true,"data":{"results":[]}}',
        status: 'validated',
        created_at: '2026-07-01T00:00:00.900Z',
      },
    ],
    invocations: [
      {
        id: 'inv_1',
        delegate_id: 'del_1',
        reason: 'preparation_research',
        status: 'validated',
        stage: 'committed',
        step_seq: 3,
        payload_json: JSON.stringify({ opportunityId: 'opp_prepare_1_del_1', continuation: 0, promptTemplateVersion: 'v1', allowedToolNames: ['search_sources', 'read_source'] }),
        created_at: '2026-07-01T00:00:00.000Z',
      },
    ],
    context: [{ invocation_id: 'inv_1', estimated_tokens: 9664, level: 'normal' }],
    sessions: [{ id: 'ses_del_preparation_1', phase: 'preparation' }],
  };

  it('groups messages, tools, phase, payload, and context under the invocation', () => {
    const trace = parseRunTraces(baseInputs)[0]!;
    expect(trace.invocationId).toBe('inv_1');
    expect(trace.delegateId).toBe('del_1');
    expect(trace.stepSeq).toBe(3);
    expect(trace.phase).toBe('preparation');
    expect(trace.opportunityId).toBe('opp_prepare_1_del_1');
    expect(trace.continuation).toBe(0);
    expect(trace.promptTemplateVersion).toBe('v1');
    expect(trace.allowedToolNames).toEqual(['search_sources', 'read_source']);
    expect(trace.messages.map((message) => message.role)).toEqual(['assistant', 'tool']);
    expect(trace.messages[0]!.reasoning).toContain('Let me start');
    expect(trace.toolCalls[0]).toMatchObject({ providerCallId: 'call_search_1', name: 'search_sources', status: 'validated' });
    expect(trace.toolCalls[0]!.arguments).toEqual({ query: 'PAROS', max_results: 6 });
    expect(trace.context).toEqual({ estimatedTokens: 9664, level: 'normal' });
    expect(trace.summary).toEqual({
      messageCount: 2,
      toolCallCount: 1,
      distinctTools: ['search_sources'],
      reasoningChunks: 1,
      validated: true,
      failed: false,
    });
  });

  it('reports failed invocations and orders traces by created_at', () => {
    const inputs: TraceRowInputs = {
      ...baseInputs,
      invocations: [
        { ...baseInputs.invocations[0]!, id: 'inv_b', created_at: '2026-07-01T00:00:02.000Z', status: 'failed' },
        { ...baseInputs.invocations[0]!, id: 'inv_a', created_at: '2026-07-01T00:00:01.000Z', status: 'validated' },
      ],
      messages: [],
      toolCalls: [],
      context: [],
    };
    const traces = parseRunTraces(inputs);
    expect(traces.map((trace) => trace.invocationId)).toEqual(['inv_a', 'inv_b']);
    expect(traces[1]!.summary.failed).toBe(true);
    expect(traces[1]!.summary.validated).toBe(false);
  });

  it('leaves stepSeq null for uncommitted invocations', () => {
    const inputs: TraceRowInputs = {
      ...baseInputs,
      invocations: [{ ...baseInputs.invocations[0]!, stage: 'staged', step_seq: null }],
    };
    expect(parseRunTraces(inputs)[0]!.stepSeq).toBeNull();
  });

  it('returns a null phase when no session links the invocation', () => {
    const inputs: TraceRowInputs = { ...baseInputs, sessions: [] };
    expect(parseRunTraces(inputs)[0]!.phase).toBeNull();
  });

  it('extracts the activity nudge text from the invocation prompt payload', () => {
    const nudge = { reason: 'roll_call', text: 'Roll call is open, France. Respond with ONLY one submit_roll_call call.' };
    const payloadJson = JSON.stringify({
      opportunityId: 'opp_roll_call_1',
      continuation: 0,
      promptTemplateVersion: 'v1',
      allowedToolNames: ['submit_roll_call'],
      messages: [
        { role: 'system', content: 'protocol' },
        { role: 'user', content: `ACTIVITY_NUDGE ${JSON.stringify(nudge)}\n\nProcedure snapshot:\n{}` },
      ],
    });
    const inputs: TraceRowInputs = {
      ...baseInputs,
      invocations: [{ ...baseInputs.invocations[0]!, payload_json: payloadJson }],
    };
    expect(parseRunTraces(inputs)[0]!.nudge).toEqual(nudge);
  });

  it('leaves nudge null when the prompt carries no ACTIVITY_NUDGE marker', () => {
    expect(parseRunTraces(baseInputs)[0]!.nudge).toBeNull();
  });
});
