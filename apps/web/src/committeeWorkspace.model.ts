import type {
  ContextReading,
  Delegate,
  EventTiming,
  Invocation,
  InvocationTrace,
  ResolutionStep,
  ToolCallRecord,
  TraceEvent,
} from './types.js';
import { ambientLabel, ambientPastLabel, opportunityWindow, stepPhaseGroup } from './present.js';

// ---------------------------------------------------------------------------
// Unified committee stream (corrective spec Part II/§30-34)
// ---------------------------------------------------------------------------

export type AmbientRow = {
  kind: 'ambient';
  id: string;
  step: number;
  activityId: string;
  delegateId: string;
  country: string;
  label: string;
  pastLabel: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  timing: EventTiming;
};

export type ToolRow = {
  kind: 'tool';
  id: string;
  step: number;
  activityId: string;
  delegateId: string | undefined;
  country: string | undefined;
  toolName: string;
  toolCallId: string;
  status: 'running' | 'success' | 'error';
  createdAt: string;
  summary?: string | undefined;
};

/** Repetitive sibling tool calls share one name group (spec §33). */
export type ToolGroupVm = {
  name: string;
  rows: ToolRow[];
};

/** One private operation plus the tool calls it caused (spec §30.2/30.3). */
export type PrivateGroupVm = {
  ambient: AmbientRow;
  toolGroups: ToolGroupVm[];
};

/** One committed step of the committee record (spec §11, §34). */
export type StepGroupVm = {
  step: number;
  phaseLabel: string;
  privateGroups: PrivateGroupVm[];
  orphanTools: ToolGroupVm[];
  committedEvents: TraceEvent[];
};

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

/** Completion time for an invocation = its last recorded provider message. */
export function completedAtFor(invocation: Invocation, traces: InvocationTrace[]): string | undefined {
  const trace = traces.find((item) => item.invocationId === invocation.id);
  return trace?.messages.at(-1)?.createdAt;
}

/**
 * Commit time (spec §9): when the operation's result entered the committed
 * record. Uses the earliest public event by the same delegate in the same
 * step (speech delivered, motion submitted, vote cast); otherwise the step
 * boundary (ResolutionStep.completedAt) when that step has resolved. Never
 * fabricated: preparation work has no commit and stays uncommitted.
 */
export function commitTimeFor(
  invocation: Invocation,
  publicEvents: TraceEvent[],
  steps: ResolutionStep[],
): string | undefined {
  const step = invocationStep(invocation);
  let earliest: string | undefined;
  for (const event of publicEvents) {
    if (event.actorId !== invocation.delegate_id) continue;
    if (stepFromEventId(event.stepId) !== step) continue;
    if (earliest === undefined || event.createdAt < earliest) earliest = event.createdAt;
  }
  if (earliest !== undefined) return earliest;
  const stepRow = steps.find((item) => item.stepSeq === step);
  if ((stepRow?.status === 'committed' || stepRow?.status === 'completed') && stepRow.completedAt) return stepRow.completedAt;
  return undefined;
}

/** One-line summary of a tool result, derived from the recorded payload only. */
export function toolSummaryFor(resultJson: string, toolName: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = resultJson === '' ? undefined : (JSON.parse(resultJson) as unknown);
  } catch {
    return undefined;
  }
  if (parsed === undefined || typeof parsed !== 'object' || parsed === null) return undefined;
  const result = parsed as { ok?: unknown; data?: unknown; error?: { message?: unknown } };
  if (result.ok === false) {
    const message = typeof result.error?.message === 'string' ? result.error.message : undefined;
    if (!message) return 'Operation failed';
    return message.length > 140 ? `${message.slice(0, 140)}…` : message;
  }
  const data = result.data as Record<string, unknown> | undefined;
  if (data && typeof data === 'object') {
    if (Array.isArray(data.notes)) return `Retrieved ${data.notes.length} ${data.notes.length === 1 ? 'note' : 'notes'}`;
    if (Array.isArray(data.events)) return `Read ${data.events.length} transcript ${data.events.length === 1 ? 'event' : 'events'}`;
    if (Array.isArray(data.results)) return `Found ${data.results.length} ${data.results.length === 1 ? 'source' : 'sources'}`;
    if (typeof data.revision === 'number') {
      if (typeof data.codePoints === 'number') return `Staged revision ${data.revision} · ${data.codePoints} code points`;
      return `Revision ${data.revision}`;
    }
    if (typeof data.title === 'string') return `Read "${data.title}"`;
    if (data.phase !== undefined) return 'Inspected committee state';
    if (data.staged === true) return 'Staged for the committee record';
  }
  // Terminal actions: the validation payload carries no data summary.
  const TERMINAL_SUMMARIES: Record<string, string> = {
    give_speech: 'Speech submitted for the record',
    cast_vote: 'Vote submitted',
    request_floor: 'Floor request submitted',
    raise_motion: 'Motion submitted',
    raise_point: 'Point raised',
    answer_point: 'Point answered',
    end_turn: 'Turn ended',
    end_preparation: 'Preparation ended',
  };
  return TERMINAL_SUMMARIES[toolName];
}

/**
 * Group committed events, private operations and their tool calls by step
 * (corrective spec §11). The stream is ordered by committed step; within a
 * step, private execution precedes the committed record. Omniscient-only
 * rows are gated here; public events arrive already filtered upstream.
 */
export function selectGroupedStepEvents(
  events: TraceEvent[],
  invocations: Invocation[],
  toolCalls: ToolCallRecord[],
  steps: ResolutionStep[],
  delegates: Delegate[],
  traces: InvocationTrace[],
  omniscient: boolean,
): StepGroupVm[] {
  const phaseByStep = new Map<number, string>();
  for (const step of steps) phaseByStep.set(step.stepSeq, stepPhaseGroup(step.type));

  const invocationById = new Map<string, Invocation>();
  for (const invocation of invocations) invocationById.set(invocation.id, invocation);

  const eventRows = new Map<number, TraceEvent[]>();
  for (const event of events) {
    const step = stepFromEventId(event.stepId);
    const list = eventRows.get(step) ?? [];
    list.push(event);
    eventRows.set(step, list);
  }
  for (const list of eventRows.values()) list.sort((a, b) => a.eventSeq - b.eventSeq);

  const ambientRows = new Map<number, AmbientRow[]>();
  if (omniscient) {
    const publicEvents = events.filter((item) => item.visibility === 'public');
    for (const invocation of invocations) {
      const step = invocationStep(invocation);
      const delegate = delegateById(delegates, invocation.delegate_id);
      const completedAt = completedAtFor(invocation, traces);
      const committedAt = commitTimeFor(invocation, publicEvents, steps);
      const timing: EventTiming = { startedAt: invocation.created_at };
      if (completedAt !== undefined) timing.completedAt = completedAt;
      if (committedAt !== undefined) timing.committedAt = committedAt;
      ambientRows.set(step, [
        ...(ambientRows.get(step) ?? []),
        {
          kind: 'ambient',
          id: `amb-${invocation.id}`,
          step,
          activityId: invocation.id,
          delegateId: invocation.delegate_id,
          country: delegate?.country ?? invocation.delegate_id,
          label: ambientLabel(invocation.reason),
          pastLabel: ambientPastLabel(invocation.reason),
          status: invocationRowStatus(invocation.status),
          timing,
        },
      ]);
    }
    for (const list of ambientRows.values()) list.sort((a, b) => (a.timing.startedAt ?? '').localeCompare(b.timing.startedAt ?? ''));
  }

  const toolRows = new Map<number, ToolRow[]>();
  if (omniscient) {
    for (const call of toolCalls) {
      const invocation = invocationById.get(call.invocationId);
      const step = invocation ? invocationStep(invocation) : 0;
      const delegate = delegateById(delegates, invocation?.delegate_id);
      toolRows.set(step, [
        ...(toolRows.get(step) ?? []),
        {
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
          summary: toolSummaryFor(call.resultJson, call.name),
        },
      ]);
    }
    for (const list of toolRows.values()) list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  const stepNumbers = new Set([...eventRows.keys(), ...ambientRows.keys(), ...toolRows.keys()]);
  const groups: StepGroupVm[] = [];
  for (const step of [...stepNumbers].sort((a, b) => a - b)) {
    const privateGroups: PrivateGroupVm[] = [];
    const orphanTools: ToolGroupVm[] = [];
    if (omniscient) {
      const stepTools = toolRows.get(step) ?? [];
      for (const ambient of ambientRows.get(step) ?? []) {
        const owned = stepTools.filter((row) => row.activityId === ambient.activityId);
        const toolGroups = groupTools(owned);
        privateGroups.push({ ambient, toolGroups });
      }
      const ownedIds = new Set(privateGroups.flatMap((group) => group.toolGroups.flatMap((toolGroup) => toolGroup.rows.map((row) => row.id))));
      orphanTools.push(...groupTools(stepTools.filter((row) => !ownedIds.has(row.id))));
    }
    groups.push({
      step,
      phaseLabel: phaseByStep.get(step) ?? 'SESSION',
      privateGroups,
      orphanTools,
      committedEvents: eventRows.get(step) ?? [],
    });
  }
  return groups;
}

/** Group consecutive sibling calls by tool name (spec §33). */
function groupTools(rows: ToolRow[]): ToolGroupVm[] {
  const groups: ToolGroupVm[] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (last && last.name === row.toolName) {
      last.rows.push(row);
    } else {
      groups.push({ name: row.toolName, rows: [row] });
    }
  }
  return groups;
}

/** Total rendered rows across all step groups (for the header count). */
export function countStepGroupRows(groups: StepGroupVm[]): number {
  let count = 0;
  for (const group of groups) {
    count += 1; // step header
    const hasPrivate = group.privateGroups.length > 0 || group.orphanTools.length > 0;
    if (hasPrivate) {
      count += 1; // PRIVATE EXECUTION subheader
      if (group.committedEvents.length > 0) count += 1; // COMMITTED RECORD subheader
    }
    for (const privateGroup of group.privateGroups) {
      count += 1; // ambient row
      count += privateGroup.toolGroups.reduce((total, toolGroup) => total + toolGroup.rows.length, 0);
    }
    count += group.orphanTools.reduce((total, toolGroup) => total + toolGroup.rows.length, 0);
    count += group.committedEvents.length;
  }
  return count;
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
// Activity trace tree (corrective spec §37-42)
// ---------------------------------------------------------------------------

export type TraceNodeKind =
  | 'root'
  | 'trigger'
  | 'context'
  | 'reasoning'
  | 'reasoning_step'
  | 'tool'
  | 'artifact'
  | 'output'
  | 'error';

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
  /** One-line summary, at most 180 characters (spec §39). */
  summary?: string | undefined;
  /** Raw content shown only when expanded / via the raw viewer (spec §39). */
  raw?: string | undefined;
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
  step: number;
  committedAt?: string | undefined;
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

/** Reasoning excerpt: at most 180 characters (spec §39). */
function reasoningExcerpt(texts: string[]): string | undefined {
  const joined = texts.join('\n\n').trim();
  if (joined === '') return undefined;
  return joined.length > 180 ? `${joined.slice(0, 180)}…` : joined;
}

/**
 * Build the nested trace for one invocation from the parsed trace record.
 * Reasoning prose is compressed to an excerpt; structured child steps are
 * never invented when only a final answer exists (spec §39, §55).
 */
export function buildActivityTrace(
  invocation: Invocation,
  trace: InvocationTrace | undefined,
  reading: ContextReading | undefined,
  publicEvents: TraceEvent[],
  steps: ResolutionStep[],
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
  if (triggerSummary && triggerSummary.length > 180) triggerSummary = `${triggerSummary.slice(0, 180)}…`;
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

  const reasoningTexts = (trace?.messages ?? [])
    .flatMap((message) => (message.reasoning ? [message.reasoning] : []))
    .filter((text) => text.trim() !== '');
  children.push({
    id: `${activityId}-reasoning`,
    kind: 'reasoning',
    label: 'Reasoning cycle',
    status: reasoningTexts.length > 0 ? 'success' : 'pending',
    startedAt,
    finishedAt,
    summary: reasoningExcerpt(reasoningTexts),
    raw: reasoningTexts.length > 0 ? reasoningTexts.join('\n\n') : undefined,
    children: [],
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
        id: `artifact-${call.providerCallId}`,
        kind: 'artifact',
        label: `Artifact: ${WRITE_TOOLS[call.name]}`,
        status: traceStatus(call.status),
        startedAt: call.createdAt,
        inputPreview: content ? { format: 'markdown', text: content } : undefined,
        children: [],
      });
      continue;
    }
    const argsRaw = typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments);
    const resultRaw = typeof call.result === 'string' ? call.result : JSON.stringify(call.result);
    children.push({
      id: `tool-${call.providerCallId}`,
      kind: 'tool',
      label: call.name,
      status: traceStatus(call.status),
      startedAt: call.createdAt,
      summary: toolSummaryFor(resultRaw, call.name),
      inputPreview: previewFor(argsRaw, 'Open request'),
      outputPreview: previewFor(resultRaw, 'Open response'),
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
    step,
    committedAt: commitTimeFor(invocation, publicEvents, steps),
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
