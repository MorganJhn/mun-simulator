import { describe, expect, it } from 'vitest';
import { buildProceedings } from '../../apps/web/src/view-models/proceedings.js';
import type { Invocation, ToolCallRecord } from '../../apps/web/src/types.js';
import type { StreamMoment } from '../../apps/web/src/types.js';
import type { Delegate } from '../../apps/web/src/types.js';
import type { InvocationTrace } from '../../packages/traces/src/index.js';

const delegate: Delegate = { id: 'del_1', country: 'France' } as unknown as Delegate;

const moment = {
  id: 'm1',
  kind: 'activity',
  status: 'completed',
  title: 'request_gsl',
  actorId: 'del_1',
  activityId: 'act_1',
  startedAt: '2026-09-04T10:00:00Z',
  firstStreamSeq: 1,
  lastStreamSeq: 1,
  metadata: { stepSeq: 1 },
} as unknown as StreamMoment;

const invocation: Invocation = {
  id: 'inv_1',
  delegate_id: 'del_1',
  reason: 'gsl_request',
  status: 'completed',
  stage: 'conference',
  activity_id: 'act_1',
  created_at: '2026-09-04T10:00:01Z',
};

const toolCall: ToolCallRecord = {
  id: 'tc_1',
  invocationId: 'inv_1',
  providerCallId: 'call_1',
  name: 'inspect_current_state',
  argumentsJson: '{}',
  resultJson: '{"ok":true}',
  status: 'completed',
  createdAt: '2026-09-04T10:00:02Z',
};

const trace = {
  invocationId: 'inv_1',
  messages: [{
    role: 'assistant',
    messageOrder: 2,
    createdAt: '2026-09-04T10:00:03Z',
    content: 'I will request the floor.',
    toolCallIds: [],
    reasoning: 'The floor should open after roll call.',
    finishReason: 'stop',
    providerRequestId: null,
    model: 'mimo-v2.5',
    usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 },
    adapter: null,
  }],
  toolCalls: [],
} as unknown as InvocationTrace;

describe('proceedings activity rows from the run-wide record layer', () => {
  it('fills each activity bundle with tool + reasoning rows, chronological', () => {
    const steps = buildProceedings({
      moments: [moment],
      delegates: [delegate],
      invocations: [invocation],
      toolCalls: [toolCall],
      traces: [trace],
    });
    const bundle = steps[0]!.privateItems.find((item) => item.kind === 'activity_row');
    expect(bundle).toBeDefined();
    if (bundle?.kind !== 'activity_row') return;
    expect(bundle.bundle.toolCallCount).toBe(1);
    expect(bundle.bundle.toolGroups[0]!.rows[0]!.toolName).toBe('inspect_current_state');
    expect(bundle.bundle.reasoningRows).toHaveLength(1);
    expect(bundle.bundle.reasoningRows[0]!.content).toBe('The floor should open after roll call.');
  });

  it('stays tool-less when the record layer is omitted (prep desk path)', () => {
    const steps = buildProceedings({ moments: [moment], delegates: [delegate] });
    const bundle = steps[0]!.privateItems.find((item) => item.kind === 'activity_row');
    if (bundle?.kind !== 'activity_row') return;
    expect(bundle.bundle.toolCallCount).toBe(0);
    expect(bundle.bundle.reasoningRows).toHaveLength(0);
  });
});
