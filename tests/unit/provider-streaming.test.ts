import { describe, expect, it } from 'vitest';
import { OpenAIStreamAccumulator } from '../../packages/providers/src/opencode-go.js';

describe('OpenAIStreamAccumulator', () => {
  it('assembles output, reasoning, tools, usage, and emits normalized deltas', () => {
    const events: Array<{ channel: string; content: string }> = [];
    const accumulator = new OpenAIStreamAccumulator((event) => events.push(event));
    accumulator.push({ choices: [{ delta: { reasoning_content: 'Checking policy. ' } }] });
    accumulator.push({ choices: [{ delta: { content: 'Prepared. ', tool_calls: [{ index: 0, id: 'call_1', function: { name: 'write_conference_notes', arguments: '{"content":"notes",' } }] } }] });
    accumulator.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"expected_revision":0}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 120, completion_tokens: 45, prompt_tokens_details: { cached_tokens: 30 } } });

    expect(events).toEqual([
      { channel: 'reasoning', content: 'Checking policy. ' },
      { channel: 'output', content: 'Prepared. ' },
      { channel: 'tool', content: 'write_conference_notes' },
    ]);
    expect(accumulator.result()).toMatchObject({
      content: 'Prepared. ',
      toolCalls: [{ id: 'call_1', name: 'write_conference_notes', arguments: { content: 'notes', expected_revision: 0 } }],
      usage: { inputTokens: 120, outputTokens: 45, cachedTokens: 30 },
      exposedReasoning: 'Checking policy. ',
      finishReason: 'tool_calls',
    });
  });
});
