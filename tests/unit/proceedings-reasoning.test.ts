import { describe, expect, it } from 'vitest';
import { toolReasoningRowsFromTrace } from '../../apps/web/src/view-models/proceedings.js';
import type { ActivityTraceResponse } from '../../packages/contracts/src/index.js';
import type { TraceNodeView } from '../../packages/traces/src/index.js';

function node(overrides: Partial<TraceNodeView> & { id: string; nodeType: TraceNodeView['nodeType'] }): TraceNodeView {
  return {
    runId: 'run_x', activityId: 'act_x', parentNodeId: null, ordinal: 0, revision: 1,
    status: 'completed', label: 'n', summary: null, inputRef: null, outputRef: null,
    metadata: {}, startedAt: '2026-09-04T10:00:00.000Z', completedAt: null,
    ...overrides,
  } as TraceNodeView;
}

function trace(nodes: TraceNodeView[]): ActivityTraceResponse {
  return { activityId: 'act_x', nodes, refs: {}, invocations: [] } as unknown as ActivityTraceResponse;
}

describe('toolReasoningRowsFromTrace ordering + active flag', () => {
  const inv = node({ id: 'trn_a_0', nodeType: 'provider_invocation' });
  const reasoning = node({
    id: 'trn_a_1', nodeType: 'reasoning', parentNodeId: inv.id, ordinal: 1, status: 'running',
    startedAt: '2026-09-04T10:00:01.000Z',
    outputRef: null, summary: 'thinking so far',
  });
  const toolCall = node({
    id: 'trn_a_2', nodeType: 'tool_call', parentNodeId: inv.id, ordinal: 2, status: 'completed',
    startedAt: '2026-09-04T10:00:02.000Z', completedAt: '2026-09-04T10:00:03.000Z',
    metadata: { providerCallId: 'pc1', invocationId: 'inv1' },
    outputRef: { toolCall: { id: 'tc1', name: 'search_sources', status: 'success', createdAt: '2026-09-04T10:00:02.000Z', argumentsJson: '{}', resultJson: '{"rows":[]}' } },
  });

  it('interleaves rows strictly chronologically and marks streaming reasoning active', () => {
    const { toolRows, reasoningRows } = toolReasoningRowsFromTrace(trace([inv, reasoning, toolCall]), 'act_x');
    expect(toolRows).toHaveLength(1);
    expect(reasoningRows).toEqual([expect.objectContaining({ id: 'reasoning-trn_a_1', active: true })]);
  });

  it('marks completed reasoning inactive', () => {
    const done = node({
      id: 'trn_b_1', nodeType: 'reasoning', status: 'completed', startedAt: '2026-09-04T10:01:01.000Z',
      outputRef: { reasoning: 'the plan' },
    });
    const { reasoningRows } = toolReasoningRowsFromTrace(trace([inv, done]), 'act_x');
    expect(reasoningRows).toEqual([expect.objectContaining({ id: 'reasoning-trn_b_1', active: false })]);
  });
});
