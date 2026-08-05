import type {
  ContextReading,
  Delegate,
  Invocation,
  InvocationTrace,
  ResolutionStep,
  ToolCallRecord,
  TraceEvent,
} from './types.js';
import { ambientLabel, eventLabel, opportunityWindow, stepPhaseGroup } from './present.js';

// ---------------------------------------------------------------------------
// Unified committee stream (implementation spec §10, §A6)
// ---------------------------------------------------------------------------

export type StreamRow =
  | { kind: 'event'; id: string; step: number; event: TraceEvent }
  | { kind: 'ambient'; id: string; step: number; activityId: string; delegateId: string; country: string; label: string; status: 'running' | 'completed' | 'failed' | 'cancelled'; startedAt: string }
  | { kind: 'tool'; id: string; step: number; activityId: string; delegateId: string | undefined; country: string | undefined; toolName: string; toolCallId: string; status: 'running' | 'success' | 'error'; createdAt: string }
  | { kind: 'phase'; id: string; step: number; label: string };

/** Map invocation statuses to stream row statuses. */
export function invocationRowStatus(status: string): 'running' | 'completed' | 'failed' | 'cancelled' {
  if (status === 'running') return 'running';
  if (status === 'failed' || status === 'format_failure') return 'failed';
  if (status === 'abandoned') return 'cancelled';
  return 'completed';
}

export function toolRowStatus(status: string): 'running' | 'success' | 'error' {
  if (status === 'running') return 'running';
  if (status === 'format_failure' || status === 'failed') return 'error';
  return 'success';
}

/** Invocation ids look like `<runId>_inv_<step>_<delegate>_<reason>_<cont>`; step_seq is authoritative when present. */
export function invocationStep(invocation: Invocation): number {
  if (typeof invocation.step_seq === 'number') return invocation.step_seq;
  const match = /_inv_(\d{6})_/.exec(invocation.id);
  return match?.[1] ? Number(match[1]) : 0;
}

export function stepFromEventId(eventId: string): number {
  const match = /_step_(\d{6})|_evt_(\d{6})/.exec(eventId);
  if (match?.[1]) return Number(match[1]);
  if (match?.[2]) return Number(match[2]);
  return Number(eventId.slice(-6)) || 0;
}

const delegateById = (delegates: Delegate[], id: string | undefined): Delegate | undefined =>
  delegates.find((item) => item.id === id);

/**
 * Merge committed events, invocation ambient rows, tool rows (omniscient only)
 * and phase separators into one chronological stream. Ordering: step asc;
 * within a step, ambient rows (by createdAt), then tool rows, then the
 * committed events (by eventSeq). Phase separators open each phase group.
 */
export function buildStreamRows(
  events: TraceEvent[],
  invocations: Invocation[],
  toolCalls: ToolCallRecord[],
  steps: ResolutionStep[],
  delegates: Delegate[],
  omniscient: boolean,
): StreamRow[] {
  const rows: StreamRow[] = [];

  const stepGroups = new Map<number, string>();
  let lastGroup: string | undefined;
  for (const step of steps) {
    const group = stepPhaseGroup(step.type);
    if (group !== lastGroup) stepGroups.set(step.stepSeq, group);
    lastGroup = group;
  }

  const invocationByTool = new Map<string, Invocation>();
  for (const invocation of invocations) {
    invocationByTool.set(invocation.id, invocation);
  }

  const eventRows = new Map<number, TraceEvent[]>();
  const ambientRows = new Map<number, Extract<StreamRow, { kind: 'ambient' }>[]>();
  const toolRows = new Map<number, Extract<StreamRow, { kind: 'tool' }>[]>();
  const phaseRows = new Map<number, StreamRow>();

  for (const event of events) {
    const step = stepFromEventId(event.stepId);
    const list = eventRows.get(step) ?? [];
    list.push(event);
    eventRows.set(step, list);
  }
  for (const row of eventRows.values()) row.sort((a, b) => a.eventSeq - b.eventSeq);

  if (omniscient) {
    for (const invocation of invocations) {
      const step = invocationStep(invocation);
      const delegate = delegateById(delegates, invocation.delegate_id);
      const row: Extract<StreamRow, { kind: 'ambient' }> = {
        kind: 'ambient',
        id: `amb-${invocation.id}`,
        step,
        activityId: invocation.id,
        delegateId: invocation.delegate_id,
        country: delegate?.country ?? invocation.delegate_id,
        label: ambientLabel(invocation.reason),
        status: invocationRowStatus(invocation.status),
        startedAt: invocation.created_at,
      };
      const list = ambientRows.get(step) ?? [];
      list.push(row);
      ambientRows.set(step, list);
    }
    for (const row of ambientRows.values()) row.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  if (omniscient) {
    for (const call of toolCalls) {
      const invocation = invocationByTool.get(call.invocationId);
      const step = invocation ? invocationStep(invocation) : 0;
      const delegate = delegateById(delegates, invocation?.delegate_id);
      const row: Extract<StreamRow, { kind: 'tool' }> = {
        kind: 'tool',
        id: `tool-${call.id}`,
        step,
        activityId: call.invocationId,
        delegateId: delegate?.id,
        country: delegate?.country,
        toolName: call.name,
        toolCallId: call.providerCallId,
        status: toolRowStatus(call.status),
        createdAt: call.createdAt,
      };
      const list = toolRows.get(step) ?? [];
      list.push(row);
      toolRows.set(step, list);
    }
    for (const row of toolRows.values()) row.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  for (const [step, label] of stepGroups) {
    phaseRows.set(step, { kind: 'phase', id: `phase-${step}-${label}`, step, label });
  }

  const stepNumbers = new Set([
    ...eventRows.keys(),
    ...ambientRows.keys(),
    ...toolRows.keys(),
    ...phaseRows.keys(),
  ]);
  for (const step of [...stepNumbers].sort((a, b) => a - b)) {
    const phase = phaseRows.get(step);
    if (phase) rows.push(phase);
    for (const row of ambientRows.get(step) ?? []) rows.push(row);
    for (const row of toolRows.get(step) ?? []) rows.push(row);
    for (const event of eventRows.get(step) ?? []) {
      rows.push({ kind: 'event', id: `evt-${event.id}`, step, event });
    }
  }
  return rows;
}

/** The activity (invocation) behind a stream event, when one exists (§A15). */
export function activityForEvent(
  event: TraceEvent,
  invocations: Invocation[],
): Invocation | undefined {
  const step = stepFromEventId(event.stepId);
  const reasons: Record<string, string[]> = {
    'speech.delivered': ['recognized_speech'],
    'motion.submitted': ['motion_intent'],
  };
  const wanted = reasons[event.type];
  if (!wanted || !event.actorId) return undefined;
  return invocations.find(
    (item) => item.delegate_id === event.actorId && wanted.includes(item.reason) && invocationStep(item) === step,
  );
}

// ---------------------------------------------------------------------------
// Activity trace tree (implementation spec §11, §A7-A9)
// ---------------------------------------------------------------------------

export type TraceNodeKind =
  | 'root'
  | 'trigger'
  | 'context'
  | 'reasoning_cycle'
  | 'reasoning_step'
  | 'tool_call'
  | 'draft'
  | 'output'
  | 'error'
  | 'system';

export type TraceNodeStatus = 'pending' | 'running' | 'success' | 'error' | 'cancelled';

export type TracePreviewVm = {
  format: 'text' | 'json' | 'markdown' | 'key_value';
  text?: string | undefined;
  keyValues?: Array<{ label: string; value: string }> | undefined;
  resourceId?: string | undefined;
  openActionLabel?: string | undefined;
};

export type TraceNodeVm = {
  id: string;
  kind: TraceNodeKind;
  label: string;
  status: TraceNodeStatus;
  startedAt?: string | undefined;
  finishedAt?: string | undefined;
  durationMs?: number | undefined;
  summary?: string | undefined;
  inputPreview?: TracePreviewVm | undefined;
  outputPreview?: TracePreviewVm | undefined;
  children: TraceNodeVm[];
};

export type ActivityTraceVm = {
  activityId: string;
  delegateId: string;
  title: string;
  status: TraceNodeStatus;
  startedAt: string;
  finishedAt?: string | undefined;
  root: TraceNodeVm;
};

const WRITE_TOOLS: Record<string, 'research bank update' | 'conference notes'> = {
  write_research_bank: 'research bank update',
  write_conference_notes: 'conference notes',
};

const TERMINAL_TOOLS = new Set([
  'end_turn',
  'give_speech',
  'cast_vote',
  'raise_motion',
  'answer_point',
  'end_preparation',
  'request_floor',
  'raise_point',
]);

export function traceStatus(status: string): TraceNodeStatus {
  if (status === 'running') return 'running';
  if (status === 'failed' || status === 'format_failure') return 'error';
  if (status === 'abandoned') return 'cancelled';
  return 'success';
}

/** Preview for a tool argument/result blob; keeps payloads out of the tree by default. */
function previewFor(raw: string | null | undefined, label: string): TracePreviewVm | undefined {
  if (!raw || raw.trim() === '') return undefined;
  return { format: 'json', text: raw, openActionLabel: label };
}

/**
 * Build the nested trace for one invocation from the parsed trace record.
 * Node ids are stable (activity id / provider call id) so expansion state
 * survives live refetches (§A15).
 */
export function buildActivityTrace(
  invocation: Invocation,
  trace: InvocationTrace | undefined,
  reading: ContextReading | undefined,
  publicEvents: TraceEvent[],
): ActivityTraceVm {
  const activityId = invocation.id;
  const status = traceStatus(invocation.status);
  const startedAt = invocation.created_at;
  const finishedAt = trace?.messages.at(-1)?.createdAt;

  // Latest public event committed at or before this activity's step = the
  // floor state the activity responded to (§A9).
  const step = invocationStep(invocation);
  let triggerSummary: string | undefined;
  for (let index = publicEvents.length - 1; index >= 0; index -= 1) {
    const event = publicEvents[index];
    if (event && stepFromEventId(event.stepId) <= step) {
      triggerSummary = event.content;
      break;
    }
  }
  const opportunity = (() => {
    try {
      const payload = invocation.payload_json ? (JSON.parse(invocation.payload_json) as { opportunityId?: string }) : undefined;
      return payload?.opportunityId;
    } catch {
      return undefined;
    }
  })();

  const children: TraceNodeVm[] = [];
  children.push({
    id: `${activityId}-trigger`,
    kind: 'trigger',
    label: `Trigger: ${opportunityWindow(opportunity)}`,
    status: 'success',
    startedAt,
    summary: triggerSummary,
    children: [],
  });

  if (reading) {
    children.push({
      id: `${activityId}-context`,
      kind: 'context',
      label: 'Context read / state inspection',
      status: 'success',
      startedAt: reading.createdAt,
      summary: `${reading.estimatedTokens.toLocaleString()} estimated tokens · ${reading.level}`,
      children: [],
    });
  }

  const reasoningSteps = (trace?.messages ?? [])
    .flatMap((message) => (message.reasoning ? [message.reasoning] : []))
    .filter((text) => text.trim() !== '');
  children.push({
    id: `${activityId}-reasoning`,
    kind: 'reasoning_cycle',
    label: 'Reasoning cycle',
    status: reasoningSteps.length > 0 ? 'success' : 'pending',
    children: reasoningSteps.map((text, index) => ({
      id: `${activityId}-rs-${index}`,
      kind: 'reasoning_step',
      label: text.length > 96 ? `${text.slice(0, 96)}…` : text,
      status: 'success',
      summary: text.length > 96 ? text : undefined,
      children: [],
    })),
  });

  const calls = trace?.toolCalls ?? [];
  const terminal = [...calls].reverse().find((call) => TERMINAL_TOOLS.has(call.name));
  for (const call of calls) {
    if (call.name in WRITE_TOOLS) {
      // Draft content IS the memory-write payload (§A8).
      let content: string | undefined;
      try {
        const args = typeof call.arguments === 'string' ? (JSON.parse(call.arguments) as { content?: unknown }) : (call.arguments as { content?: unknown });
        content = typeof args.content === 'string' ? args.content : undefined;
      } catch {
        content = undefined;
      }
      children.push({
        id: `draft-${call.providerCallId}`,
        kind: 'draft',
        label: `Draft: ${WRITE_TOOLS[call.name]}`,
        status: traceStatus(call.status),
        startedAt: call.createdAt,
        inputPreview: content ? { format: 'markdown', text: content } : undefined,
        children: [],
      });
      continue;
    }
    children.push({
      id: `tool-${call.providerCallId}`,
      kind: 'tool_call',
      label: `Tool call: ${call.name}`,
      status: traceStatus(call.status),
      startedAt: call.createdAt,
      inputPreview: previewFor(typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments), 'View input'),
      outputPreview: previewFor(typeof call.result === 'string' ? call.result : JSON.stringify(call.result), 'View results'),
      children: [],
    });
  }

  const outputText = trace?.messages.filter((message) => message.role === 'assistant' && message.content.trim() !== '').at(-1)?.content;
  children.push({
    id: `${activityId}-output`,
    kind: 'output',
    label: 'Next action / output',
    status,
    startedAt,
    finishedAt,
    summary: terminal
      ? `${terminal.name}${outputText ? ` — ${outputText.length > 140 ? `${outputText.slice(0, 140)}…` : outputText}` : ''}`
      : outputText,
    outputPreview: outputText ? { format: 'text', text: outputText } : undefined,
    children: [],
  });

  return {
    activityId,
    delegateId: invocation.delegate_id,
    title: ambientLabel(invocation.reason),
    status,
    startedAt,
    finishedAt,
    root: {
      id: `act-${activityId}`,
      kind: 'root',
      label: `Root: ${ambientLabel(invocation.reason)}`,
      status,
      startedAt,
      finishedAt,
      children,
    },
  };
}
