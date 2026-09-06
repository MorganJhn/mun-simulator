import { describe, expect, it } from 'vitest';
import {
  projectStreamTraces,
  summarizeToolResult,
  type InvocationTrace,
} from '../../packages/traces/src/index.js';

/** The stream view must carry everything the proceedings render and nothing
 * they don't (per-step refetch hot path). */
describe('summarizeToolResult', () => {
  it('summarizes data shapes like the stream rows show', () => {
    expect(summarizeToolResult(JSON.stringify({ ok: true, data: { notes: [1, 2] } }), 'x')).toBe('Retrieved 2 notes');
    expect(summarizeToolResult(JSON.stringify({ ok: true, data: { events: [1] } }), 'x')).toBe('Read 1 transcript event');
    expect(summarizeToolResult(JSON.stringify({ ok: true, data: { results: [1, 2, 3] } }), 'x')).toBe('Found 3 sources');
    expect(summarizeToolResult(JSON.stringify({ ok: true, data: { revision: 4, codePoints: 900 } }), 'x')).toBe('Staged revision 4 · 900 code points');
    expect(summarizeToolResult(JSON.stringify({ ok: true, data: { title: 'Draft' } }), 'x')).toBe('Read "Draft"');
    expect(summarizeToolResult(JSON.stringify({ ok: true, data: { phase: 'conference' } }), 'x')).toBe('Inspected committee state');
    expect(summarizeToolResult(JSON.stringify({ ok: true, data: { staged: true } }), 'x')).toBe('Staged for the committee record');
  });
  it('reports failures and terminal actions', () => {
    expect(summarizeToolResult(JSON.stringify({ ok: false, error: { message: 'boom' } }), 'x')).toBe('boom');
    expect(summarizeToolResult(JSON.stringify({ ok: false }), 'x')).toBe('Operation failed');
    expect(summarizeToolResult(JSON.stringify({ ok: true, data: {} }), 'give_speech')).toBe('Speech submitted for the record');
  });
  it('never throws and yields undefined for empty/unparsable/non-object input', () => {
    expect(summarizeToolResult('', 'give_speech')).toBeUndefined();
    expect(summarizeToolResult('not json', 'give_speech')).toBeUndefined();
    expect(summarizeToolResult('"just a string"', 'give_speech')).toBeUndefined();
    expect(summarizeToolResult('null', 'give_speech')).toBeUndefined();
    expect(summarizeToolResult(JSON.stringify({ ok: true, data: {} }), 'unknown_tool')).toBeUndefined();
  });
});

const traceFixture = (): InvocationTrace => ({
  invocationId: 'inv-1',
  delegateId: 'del-1',
  reason: 'recognized_speech',
  status: 'completed',
  stage: 'conference',
  stepSeq: 12,
  phase: 'conference',
  opportunityId: null,
  continuation: null,
  promptTemplateVersion: 'v1',
  allowedToolNames: ['give_speech'],
  nudge: { reason: 'r', text: 'nudge text' },
  createdAt: '2026-01-01T00:00:00Z',
  messages: [{
    role: 'assistant',
    messageOrder: 0,
    createdAt: '2026-01-01T00:00:01Z',
    content: 'x'.repeat(6000),
    toolCallIds: ['call-1'],
    reasoning: 'why this move',
    finishReason: 'stop',
    providerRequestId: null,
    model: 'm',
    usage: { inputTokens: 1, outputTokens: 2, cachedTokens: null },
    adapter: null,
  }],
  toolCalls: [{
    providerCallId: 'call-1',
    name: 'give_speech',
    arguments: { speech: 'y'.repeat(3000) },
    result: { ok: true, data: {} },
    status: 'ok',
    createdAt: '2026-01-01T00:00:02Z',
  }],
  context: { estimatedTokens: 5, level: 'full' },
  summary: { messageCount: 1, toolCallCount: 1, distinctTools: ['give_speech'], reasoningChunks: 1, validated: false, failed: false },
});

describe('projectStreamTraces', () => {
  it('drops bodies but keeps reasoning, summaries, and link atoms', () => {
    const [slim] = projectStreamTraces([traceFixture()]);
    expect(slim!.invocationId).toBe('inv-1');
    expect(slim!.nudge).toEqual({ reason: 'r', text: 'nudge text' });
    expect(slim!.messages[0]!.reasoning).toBe('why this move');
    expect(slim!.messages[0]!.content).toBe('');
    expect(slim!.messages[0]!.toolCallIds).toEqual([]);
    expect(slim!.toolCalls[0]!.name).toBe('give_speech');
    expect(slim!.toolCalls[0]!.status).toBe('ok');
    expect(slim!.toolCalls[0]!.summary).toBe('Speech submitted for the record');
    expect(JSON.stringify(slim!.toolCalls[0]).length).toBeLessThan(300);
    expect(slim!.allowedToolNames).toBeNull();
    expect(slim!.context).toBeNull();
  });
  it('shrinks a megabyte-scale trace to atoms', () => {
    const full = JSON.stringify([traceFixture()]).length;
    const slim = JSON.stringify(projectStreamTraces([traceFixture()])).length;
    expect(slim).toBeLessThan(full / 3);
  });
});
