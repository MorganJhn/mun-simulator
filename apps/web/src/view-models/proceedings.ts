import type { ActivityTraceResponse, Delegate, EventTiming, Invocation, InvocationTrace, StreamMoment, ToolCallRecord, TraceEvent } from '../types.js';
import type {
  CommitteeMoment,
  CommitteeMomentKind,
  MomentAmbientRow,
  MomentOperationBundle,
  MomentPublicCard,
  MomentReasoningRow,
  MomentToolGroup,
  MomentToolRow,
} from '../committeeMoments.model.js';
import { ambientLabel, ambientPastLabel, eventLabel, phaseLabel, stepPhaseGroup, stepPhaseLabel } from '../present.js';
import { toolRowStatus, toolSummaryFor } from '../committeeWorkspace.model.js';

// ---------------------------------------------------------------------------
// §remediation S2: the proceedings view model derives from StreamMoment —
// the materialized, paged, SSE-patched operator stream is the authoritative
// chronology. The v1 committed record layer (events/invocations/tool calls)
// is no longer a second timeline engine; it is consulted only by bounded
// detail surfaces (inspector, diagnostics, audit).
//
// Moment kinds → rendering:
//   proceeding (public)      → speech/motion/procedure public rows
//   document_presentation   → presentation card
//   question_exchange       → question exchange card
//   activity (omniscient)   → compact ambient activity rows (live status)
//   listener_cluster        → concurrent cluster rows
//   control_notice          → ambient notice rows (subordinate)
//   technical_notice        → step technical notice (failed/cancelled only)
//   step_boundary           → step grouping + step header
// ---------------------------------------------------------------------------

export type ProceedingsPublicItemVm =
  /** Compact official-record row (chair ruling, ballot opened, session
   * opened/closed, motion ordered, document approved/rejected, run
   * completed) — §10.3. */
  | { kind: 'procedure_row'; id: string; event: TraceEvent; label: string; time: string; recognition?: { requesterCount: number } | undefined }
  | { kind: 'speech_card'; id: string; moment: CommitteeMoment; cotw?: boolean | undefined }
  | { kind: 'motion_card'; id: string; moment: CommitteeMoment }
  | { kind: 'presentation_card'; id: string; moment: CommitteeMoment }
  | { kind: 'question_exchange'; id: string; moment: CommitteeMoment };

export type ProceedingsPrivateItemVm =
  /** Compact private activity row (one delegate, one action, executed/
   * committed distinction) — §10.6. */
  | { kind: 'activity_row'; id: string; bundle: MomentOperationBundle }
  /** Concurrent cluster: "While X was speaking" + member rows — §10.7. */
  | { kind: 'concurrent_cluster'; id: string; speakerId: string | null; rows: MomentAmbientRow[] }
  /** Tool summary rows (full-detail density only) — §10.8. */
  | { kind: 'tool_rows'; id: string; rows: MomentToolRow[] }
  /** §16.2 floor-request cluster: engine-recorded requesters by delegate id. */
  | { kind: 'floor_requests'; id: string; requesters: string[] }
  /** §16.4 listener-batch cluster from the committed system event payload. */
  | { kind: 'listener_batch'; id: string; listeners: string[]; failed: string[] }
  /** §remediation S2: ambient control/status notice (run status changed,
   * control accepted) — visually subordinate, never a public record. */
  | { kind: 'notice'; id: string; label: string; time: string };

export type ProceedingsOutcomeVm = {
  id: string;
  title: string;
  body?: string | undefined;
  committedAt: string;
  status: 'success' | 'failed' | 'partial';
};

/** One entry in the chronological operator feed. Public and private activity
 * stay in their original order inside each committed step. */
export type ProceedingsTimelineItemVm =
  | { kind: 'public'; id: string; item: ProceedingsPublicItemVm }
  | { kind: 'private'; id: string; item: ProceedingsPrivateItemVm }
  | { kind: 'outcome'; id: string; result: ProceedingsOutcomeVm }
  | { kind: 'technical'; id: string; notice: NonNullable<ProceedingsStepVm['technical']> };

export type ProceedingsStepVm = {
  step: number;
  stepId?: string | undefined;
  stepContext: string;
  stepLabel: string;
  summary: string;
  /** Step committed time from the step boundary moment (§10.2). */
  committedAt?: string | undefined;
  publicItems: ProceedingsPublicItemVm[];
  privateItems: ProceedingsPrivateItemVm[];
  timelineItems: ProceedingsTimelineItemVm[];
  outcome?: ProceedingsOutcomeVm | undefined;
  technical?: { id: string; label: string; text: string; time: string; severity: 'warning' | 'info' } | undefined;
  hasPublic: boolean;
  hasPrivate: boolean;
};

/** Committed public event types (payload.type of proceeding moments). */
const SPEECH_TYPES = new Set(['speech.delivered', 'cotw.speech_committed']);
const MOTION_TYPES = new Set(['motion.submitted']);
const RESULT_TYPES = new Set(['chair.ballot_result', 'chair.motion_rejected', 'motion.window_closed', 'motion.ordered']);
const RECOGNITION_TYPES = new Set(['chair.speaker_recognized', 'cotw.speaker_recognized']);
const COTW_OPEN_TYPES = new Set(['session.cotw_opened']);
const COTW_CLOSE_TYPES = new Set(['chair.cotw_closed', 'session.cotw_closing']);
const COTW_RECOGNITION_TYPE = 'cotw.speaker_recognized';
const COTW_SPEECH_TYPES = new Set(['speech.delivered', 'cotw.speech_committed']);
const LISTENER_BATCH_TYPE = 'cotw.listener_batch_completed';
const PRESENTATION_TYPES = new Set(['document.presentation_committed', 'document.presentation_absent']);
const QUESTION_TYPES = new Set(['document.question_selected', 'document.question_answered', 'document.question_unanswered', 'document.no_questions']);

/** Humanized labels for the ambient control/status notices. */
const CONTROL_NOTICE_LABELS: Record<string, string> = {
  play_next_requested: 'Advances one step',
  auto_start_requested: 'Starts automatic play',
  pause_after_step_requested: 'Pauses after this step',
  // Phase H (§49): `stop_requested` is the canonical stop_now event name;
  // `stop_now_requested` is kept for legacy persisted streams only.
  stop_requested: 'Stops the run',
  stop_now_requested: 'Stops the run',
  // Phase 1: `control.recover_requested` is canonical; `resume_requested`
  // (and `control.resume_requested`) survive for legacy persisted streams.
  recover_requested: 'Resumes the run',
  resume_requested: 'Resumes the run',
};

function controlNoticeLabel(moment: StreamMoment): string {
  const action = typeof moment.metadata.action === 'string' ? moment.metadata.action : '';
  const source = `${action} ${moment.title}`.toLowerCase();
  for (const [key, label] of Object.entries(CONTROL_NOTICE_LABELS)) {
    if (source.includes(key)) return label;
  }
  if (source.includes('run running')) return 'Run resumed';
  if (source.includes('run paused')) return 'Run paused';
  if (source.includes('run completed')) return 'Run completed';
  if (source.includes('run failed')) return 'Run stopped after an error';
  return eventLabel(moment.title.replace(/^control:\s*/i, '').replace(/^control\./i, ''));
}

/** The step sequence a moment belongs to (projection metadata). */
export function momentStepSeq(moment: StreamMoment): number | null {
  const own = moment.metadata.stepSeq;
  return typeof own === 'number' && Number.isFinite(own) ? own : null;
}

function stringArray(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
}

function metadataPayload(moment: StreamMoment): Record<string, unknown> {
  const raw = moment.metadata.payload;
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}
/** Reconstruct the committed public event a proceeding moment materialized
 * from (§remediation S2: proceeding moments carry the display payload). */
function momentEvent(moment: StreamMoment): TraceEvent {
  const meta = moment.metadata;
  return {
    id: typeof meta.eventId === 'string' ? meta.eventId : moment.id,
    stepId: typeof meta.committedStepId === 'string' ? meta.committedStepId : '',
    type: typeof meta.type === 'string' ? meta.type : moment.title,
    content: typeof meta.content === 'string' ? meta.content : (moment.summary ?? moment.title),
    visibility: 'public',
    actorId: typeof meta.actorId === 'string' ? meta.actorId : (moment.actorId ?? null),
    payload: metadataPayload(moment),
    eventSeq: moment.firstStreamSeq,
    publicSeq: null,
    createdAt: typeof meta.occurredAt === 'string' ? meta.occurredAt : moment.startedAt,
  };
}

/** The committed resolution (answer/unanswered close) of a question
 * exchange, reconstructed from the moment's resolution* metadata keys
 * (§17.3: selection and resolution render as two committed rows). */
function resolutionEventOf(moment: StreamMoment): TraceEvent | undefined {
  const meta = moment.metadata;
  const type = typeof meta.resolutionType === 'string' ? meta.resolutionType : undefined;
  if (!type) return undefined;
  const payload = meta.resolutionPayload !== null && typeof meta.resolutionPayload === 'object' && !Array.isArray(meta.resolutionPayload)
    ? (meta.resolutionPayload as Record<string, unknown>)
    : {};
  return {
    id: typeof meta.resolutionEventId === 'string' ? meta.resolutionEventId : `${moment.id}-res`,
    stepId: typeof meta.committedStepId === 'string' ? meta.committedStepId : '',
    type,
    content: typeof meta.resolutionContent === 'string' ? meta.resolutionContent : '',
    visibility: 'public',
    actorId: typeof meta.resolutionActorId === 'string' ? meta.resolutionActorId : null,
    payload,
    eventSeq: moment.lastStreamSeq,
    publicSeq: null,
    createdAt: typeof meta.resolutionOccurredAt === 'string' ? meta.resolutionOccurredAt : moment.completedAt ?? moment.startedAt,
  };
}

/** The committed public events of the LOADED moment set — a bounded,
 * page-sized reconstruction for the few derivations that still read event
 * shapes (motion-window strip, presentation sponsor/closing summaries).
 * This is never a full-history fetch. */
export function momentEvents(moments: StreamMoment[]): TraceEvent[] {
  const events: TraceEvent[] = [];
  for (const moment of moments) {
    if (moment.kind === 'proceeding' || moment.kind === 'document_presentation' || moment.kind === 'question_exchange') {
      events.push(momentEvent(moment));
      if (moment.kind === 'question_exchange') {
        const resolution = resolutionEventOf(moment);
        if (resolution) events.push(resolution);
      }
    }
  }
  return events;
}

/** The display card object for a public stream moment. */
function displayMoment(moment: StreamMoment, event: TraceEvent, kind: CommitteeMomentKind): CommitteeMoment {
  const step = momentStepSeq(moment) ?? 0;
  const card: MomentPublicCard = { id: `evt-${event.id}`, event, label: eventLabel(event.type) };
  return {
    id: `moment-${moment.id}`,
    step,
    stepLabel: `Step ${step}`,
    kind,
    headline: eventLabel(event.type),
    time: event.createdAt,
    publicCards: [card],
    operationBundles: [],
    result: null,
    technical: null,
  };
}

const BUNDLE_LIVE_STATUSES = new Set(['scheduled', 'running', 'waiting']);

function bundleStatus(status: StreamMoment['status']): MomentOperationBundle['status'] {
  if (BUNDLE_LIVE_STATUSES.has(status)) return 'running';
  if (status === 'failed') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  return 'completed';
}

/** Compact ambient activity row from an activity moment. */
function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function jsonForSummary(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

function visibleActivitySummary(summary: string | null | undefined): string[] {
  const value = summary?.trim();
  if (!value) return [];
  const lifecycle = /^[a-z0-9_]+\s+(?:scheduled|started|running|waiting|completed|failed|cancelled|abandoned|skipped)\.?$/i;
  return lifecycle.test(value) ? [] : [value];
}

/** Provider reasoning for one activity across all of its invocation continuations. */
export function reasoningRowsForActivity(
  activityId: string,
  invocations: Invocation[] | undefined,
  traces: InvocationTrace[] | undefined,
): MomentReasoningRow[] {
  if (!invocations || !traces) return [];
  const invocationIds = new Set(invocations.filter((item) => item.activity_id === activityId).map((item) => item.id));
  return traces
    .filter((trace) => invocationIds.has(trace.invocationId))
    .flatMap((trace) => trace.messages.flatMap((message) => {
      const content = message.reasoning?.trim();
      if (!content) return [];
      return [{
        id: `reasoning-${trace.invocationId}-${message.messageOrder}`,
        activityId,
        invocationId: trace.invocationId,
        createdAt: message.createdAt,
        content,
        ...(message.model ? { model: message.model } : {}),
        ...(message.finishReason ? { finishReason: message.finishReason } : {}),
        ...(message.providerRequestId ? { providerRequestId: message.providerRequestId } : {}),
        usage: message.usage,
      } satisfies MomentReasoningRow];
    }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** Best available raw text of a trace node (reasoning/message nodes store
 * the provider content in outputRef/inputRef/summary; prefer the deepest
 * nested string field, mirroring traceTree.v2). */
function traceNodeText(node: ActivityTraceResponse['nodes'][number]): string | undefined {
  const scan = (value: unknown): string | undefined => {
    if (typeof value === 'string') return value.trim() || undefined;
    if (value === null || value === undefined) return undefined;
    if (typeof value === 'object') {
      const record = value as Record<string, unknown>;
      for (const key of ['reasoning', 'analysis', 'thinking', 'text', 'content', 'summary']) {
        const nested = scan(record[key]);
        if (nested) return nested;
      }
    }
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  };
  return scan(node.outputRef) ?? scan(node.inputRef) ?? (node.summary?.trim() || undefined);
}

/** §39: derive the stream's tool/reasoning rows for ONE activity from the
 * focused v2 activity trace (persisted trace nodes + tool-call refs). This
 * replaces the run-wide v1 record layer for full-detail rows: expanded
 * activities fetch their own trace, and the bundle rows keep the same
 * MomentToolRow/MomentReasoningRow shapes with stable ids (`tool-<callId>` /
 * `reasoning-<traceNodeId>` — the trace node ids are stable per persisted
 * node, which is the derivable analog of the old
 * `reasoning-<invocationId>-<messageOrder>` keys). */
export function toolReasoningRowsFromTrace(
  trace: ActivityTraceResponse,
  activityId: string,
): { toolRows: MomentToolRow[]; reasoningRows: MomentReasoningRow[] } {
  const toolRows: MomentToolRow[] = [];
  const reasoningRows: MomentReasoningRow[] = [];
  for (const node of trace.nodes) {
    const metadata = node.metadata;
    if (node.nodeType === 'tool_call') {
      const ref = trace.refs[node.id];
      const toolCall = ref !== undefined && typeof ref.toolCall === 'object' && ref.toolCall !== null
        ? (ref.toolCall as Partial<ToolCallRecord> & Record<string, unknown>)
        : undefined;
      const providerCallId = typeof metadata.providerCallId === 'string' ? metadata.providerCallId : (toolCall?.providerCallId ?? node.id);
      const invocationId = typeof metadata.invocationId === 'string' ? metadata.invocationId : (toolCall?.invocationId ?? '');
      const callId = typeof toolCall?.id === 'string' ? toolCall.id : node.id;
      const name = typeof toolCall?.name === 'string' ? toolCall.name : node.label;
      const argumentsJson = typeof toolCall?.argumentsJson === 'string' ? toolCall.argumentsJson : '{}';
      const resultJson = typeof toolCall?.resultJson === 'string' ? toolCall.resultJson : '';
      const status = typeof toolCall?.status === 'string' ? toolCall.status : node.status;
      const createdAt = typeof toolCall?.createdAt === 'string'
        ? toolCall.createdAt
        : (node.startedAt ?? node.completedAt ?? '');
      const summary = toolSummaryFor(resultJson, name);
      toolRows.push({
        id: `tool-${callId}`,
        activityId,
        invocationId,
        toolCallId: providerCallId,
        toolName: name,
        status: toolRowStatus(status),
        createdAt,
        arguments: parseJson(argumentsJson),
        result: parseJson(resultJson),
        ...(summary !== undefined ? { summary } : {}),
      });
    } else if (node.nodeType === 'reasoning' || node.nodeType === 'message') {
      const content = traceNodeText(node);
      if (!content) continue;
      reasoningRows.push({
        id: `reasoning-${node.id}`,
        activityId,
        invocationId: typeof metadata.invocationId === 'string' ? metadata.invocationId : '',
        createdAt: node.startedAt ?? node.completedAt ?? '',
        content,
        active: node.status === 'running',
      });
    }
  }
  return { toolRows, reasoningRows };
}

/** §38: the activity inspector's tool-call records from the focused trace —
 * the per-activity replacement for the run-wide v1 tool-call list. */
export function toolCallRecordsFromTrace(trace: ActivityTraceResponse): ToolCallRecord[] {
  const records: ToolCallRecord[] = [];
  for (const node of trace.nodes) {
    if (node.nodeType !== 'tool_call') continue;
    const ref = trace.refs[node.id];
    const toolCall = ref !== undefined && typeof ref.toolCall === 'object' && ref.toolCall !== null
      ? (ref.toolCall as Partial<ToolCallRecord> & Record<string, unknown>)
      : undefined;
    records.push({
      id: typeof toolCall?.id === 'string' ? toolCall.id : node.id,
      invocationId: typeof node.metadata.invocationId === 'string' ? node.metadata.invocationId : (toolCall?.invocationId ?? ''),
      providerCallId: typeof node.metadata.providerCallId === 'string' ? node.metadata.providerCallId : (toolCall?.providerCallId ?? node.id),
      name: typeof toolCall?.name === 'string' ? toolCall.name : node.label,
      argumentsJson: typeof toolCall?.argumentsJson === 'string' ? toolCall.argumentsJson : '{}',
      resultJson: typeof toolCall?.resultJson === 'string' ? toolCall.resultJson : '',
      status: typeof toolCall?.status === 'string' ? toolCall.status : node.status,
      createdAt: typeof toolCall?.createdAt === 'string' ? toolCall.createdAt : (node.startedAt ?? node.completedAt ?? ''),
    });
  }
  return records;
}

function bundleFor(
  moment: StreamMoment,
  step: number,
  delegates: Delegate[],
  invocations?: Invocation[],
  toolCalls?: ToolCallRecord[],
  traces?: InvocationTrace[],
): MomentOperationBundle {
  const activityId = moment.activityId ?? moment.id;
  const delegateId = moment.actorId ?? '';
  const country = delegates.find((item) => item.id === delegateId)?.country ?? delegateId;
  const label = moment.title;
  const timing: EventTiming = { startedAt: moment.startedAt };
  if (moment.completedAt !== undefined) timing.completedAt = moment.completedAt;
  let toolGroups: MomentToolGroup[] = [];
  let toolCallCount = 0;
  let reasoningRows: MomentReasoningRow[] = [];
  if (invocations !== undefined) {
    const activityInvocations = invocations.filter((item) => item.activity_id === activityId);
    const invocationIds = new Set(activityInvocations.map((item) => item.id));
    const activityTraces = (traces ?? []).filter((trace) => invocationIds.has(trace.invocationId));
    const indexedTools = new Map<string, MomentToolRow>();

    for (const call of toolCalls ?? []) {
      if (!invocationIds.has(call.invocationId)) continue;
      const summary = toolSummaryFor(call.resultJson, call.name);
      indexedTools.set(call.providerCallId, {
        id: `tool-${call.id}`,
        activityId,
        invocationId: call.invocationId,
        toolCallId: call.providerCallId,
        toolName: call.name,
        status: toolRowStatus(call.status),
        createdAt: call.createdAt,
        arguments: parseJson(call.argumentsJson),
        result: parseJson(call.resultJson),
        ...(summary ? { summary } : {}),
      });
    }

    for (const trace of activityTraces) {
      for (const call of trace.toolCalls) {
        const existing = indexedTools.get(call.providerCallId);
        const summary = call.summary ?? toolSummaryFor(jsonForSummary(call.result), call.name);
        indexedTools.set(call.providerCallId, {
          id: existing?.id ?? `tool-${trace.invocationId}-${call.providerCallId}`,
          activityId,
          invocationId: trace.invocationId,
          toolCallId: call.providerCallId,
          toolName: call.name,
          status: existing?.status ?? toolRowStatus(call.status),
          createdAt: existing?.createdAt ?? call.createdAt,
          arguments: call.arguments,
          result: call.result,
          ...(summary ? { summary } : existing?.summary ? { summary: existing.summary } : {}),
        });
      }
    }

    const rows = [...indexedTools.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    toolCallCount = rows.length;
    toolGroups = rows.length > 0 ? [{ name: 'chronological', rows }] : [];

    reasoningRows = reasoningRowsForActivity(activityId, activityInvocations, activityTraces);
  }
  const nudge = (traces ?? []).map((trace) => trace.nudge).find((item): item is { reason: string; text: string } => item !== null);
  return {
    id: `amb-${activityId}`,
    activityId,
    step,
    delegateId,
    country,
    activityType: label,
    presentLabel: ambientLabel(label),
    pastLabel: ambientPastLabel(label),
    status: bundleStatus(moment.status),
    timing,
    summaryFacts: visibleActivitySummary(moment.summary),
    ...(nudge !== undefined ? { nudge } : {}),
    toolGroups,
    toolCallCount,
    reasoningRows,
  };
}

/** Concurrent listener rows from a listener-cluster moment. */
function ambientRowsFor(moment: StreamMoment, delegates: Delegate[]): MomentAmbientRow[] {
  const metadata = moment.metadata;
  const activityIds = stringArray(metadata.listenerActivityIds);
  const actorIds = stringArray(metadata.listenerActorIds);
  const statuses = metadata.listenerStatuses !== null && typeof metadata.listenerStatuses === 'object' ? (metadata.listenerStatuses as Record<string, unknown>) : {};
  const rows: MomentAmbientRow[] = [];
  actorIds.forEach((delegateId, index) => {
    const activityId = activityIds[index] ?? moment.id;
    const status = typeof statuses[activityId] === 'string' ? String(statuses[activityId]) : 'running';
    const running = BUNDLE_LIVE_STATUSES.has(status);
    const country = delegates.find((item) => item.id === delegateId)?.country ?? delegateId;
    rows.push({
      id: `amb-${activityId}`,
      activityId,
      delegateId,
      country,
      label: 'Listening',
      pastLabel: 'Listened',
      status: running ? 'running' : status === 'failed' ? 'failed' : 'completed',
      ...(running ? { startedAt: moment.startedAt } : {}),
    });
  });
  return rows;
}

function resultForEvent(event: TraceEvent): ProceedingsOutcomeVm {
  const failed = /fail|reject|no further|absent/i.test(event.content);
  return {
    id: `result-${event.id}`,
    title: event.type === 'chair.ballot_result' ? event.content : eventLabel(event.type),
    ...(event.type === 'chair.ballot_result' ? {} : { body: event.content }),
    committedAt: event.createdAt,
    status: failed ? 'failed' : 'success',
  };
}

function recognitionCount(event: TraceEvent): { requesterCount: number } | undefined {
  const requesters = stringArray(event.payload.requesters);
  return requesters.length > 0 ? { requesterCount: requesters.length } : undefined;
}

type StepAccumulator = {
  publicItems: ProceedingsPublicItemVm[];
  privateItems: ProceedingsPrivateItemVm[];
  timelineItems: ProceedingsTimelineItemVm[];
  outcome: ProceedingsOutcomeVm | undefined;
  technical: ProceedingsStepVm['technical'];
  floorRequesters: Set<string>;
  listenerBatches: Array<{ listeners: string[]; failed: string[] }>;
};

/** Cross-step COTW window state: a consultation window spans steps, so the
 * window-open flag and the last recognition are threaded through the whole
 * ordered walk, not reset per step (§16.4). */
type CotwWindowState = {
  cotwOpen: boolean;
  lastRecognition: string | null;
};

function classifyPublicEvent(acc: StepAccumulator, moment: StreamMoment, windowState: CotwWindowState): void {
  const event = momentEvent(moment);
  const type = event.type;
  if (COTW_OPEN_TYPES.has(type)) windowState.cotwOpen = true;
  else if (COTW_CLOSE_TYPES.has(type)) windowState.cotwOpen = false;
  if (RECOGNITION_TYPES.has(type)) {
    windowState.lastRecognition = type;
    for (const requester of stringArray(event.payload.requesters)) acc.floorRequesters.add(requester);
  }
  const cotw = COTW_SPEECH_TYPES.has(type) && windowState.cotwOpen && windowState.lastRecognition === COTW_RECOGNITION_TYPE;

  if (type === LISTENER_BATCH_TYPE) {
    const listeners = stringArray(event.payload.listeners);
    if (listeners.length > 0) {
      acc.listenerBatches.push({ listeners, failed: stringArray(event.payload.failed) });
    }
    return;
  }
  if (SPEECH_TYPES.has(type)) {
    acc.publicItems.push({ kind: 'speech_card', id: `moment-${moment.id}`, moment: displayMoment(moment, event, 'speech'), ...(cotw ? { cotw: true } : {}) });
    return;
  }
  if (MOTION_TYPES.has(type)) {
    acc.publicItems.push({ kind: 'motion_card', id: `moment-${moment.id}`, moment: displayMoment(moment, event, 'motion') });
    return;
  }
  if (PRESENTATION_TYPES.has(type)) {
    acc.publicItems.push({ kind: 'presentation_card', id: `moment-${moment.id}`, moment: displayMoment(moment, event, 'document_presentation') });
    return;
  }
  if (QUESTION_TYPES.has(type)) {
    acc.publicItems.push({ kind: 'question_exchange', id: `moment-${moment.id}`, moment: displayMoment(moment, event, 'question_exchange') });
    return;
  }
  const label = type === 'chair.ballot_result' ? event.content : eventLabel(type);
  const recognition = recognitionCount(event);
  acc.publicItems.push({
    kind: 'procedure_row',
    id: `moment-${moment.id}`,
    event,
    label,
    time: event.createdAt,
    ...(recognition ? { recognition } : {}),
  });
  if (RESULT_TYPES.has(type)) {
    acc.outcome = resultForEvent(event);
  }
}

/**
 * Build the step-grouped proceedings view model from stream moments.
 * Moment ordering is authoritative; moment status drives live/terminal
 * activity state; public/private hierarchy comes from moment kinds and
 * hierarchy metadata; step association uses committedStepId / stepSeq
 * projection metadata. `delegates` resolves country labels only (bounded
 * roster).
 */
export function buildProceedings(input: {
  moments: StreamMoment[];
  delegates: Delegate[];
  /** §10.8 full-detail opt-in: v1 tool-call records enrich activity bundles
   * with tool rows. Omitted (default) → bundles stay tool-less. */
  invocations?: Invocation[];
  toolCalls?: ToolCallRecord[];
  traces?: InvocationTrace[];
}): ProceedingsStepVm[] {
  const ordered = [...input.moments].sort((a, b) => a.firstStreamSeq - b.firstStreamSeq || a.lastStreamSeq - b.lastStreamSeq || a.id.localeCompare(b.id));

  // Step grouping: moments carry their step in projection metadata; the
  // walk keeps the current step so notices without a step land in the step
  // whose range contains them. Moments that precede the FIRST boundary (the
  // run's bootstrap control notices) are held and flushed into the first
  // real step — never an artificial "step 0" section.
  const byStep = new Map<number, StreamMoment[]>();
  const boundaryByStep = new Map<number, StreamMoment>();
  let currentStep = 0;
  let started = false;
  const pending: StreamMoment[] = [];
  for (const moment of ordered) {
    const own = momentStepSeq(moment);
    if (own !== null && own > 0) {
      if (!started) {
        started = true;
        currentStep = own;
        const first = byStep.get(own) ?? [];
        for (const held of pending) first.push(held);
        byStep.set(own, first);
      } else {
        currentStep = own;
      }
    } else if (!started) {
      pending.push(moment);
      continue;
    }
    if (moment.kind === 'step_boundary' && own !== null) boundaryByStep.set(own, moment);
    const list = byStep.get(currentStep) ?? [];
    list.push(moment);
    byStep.set(currentStep, list);
  }

  const result: ProceedingsStepVm[] = [];
  const windowState: CotwWindowState = { cotwOpen: false, lastRecognition: null };
  for (const [step, moments] of [...byStep.entries()].sort((a, b) => a[0] - b[0])) {
    const acc: StepAccumulator = {
      publicItems: [],
      privateItems: [],
      timelineItems: [],
      outcome: undefined,
      technical: undefined,
      floorRequesters: new Set(),
      listenerBatches: [],
    };
    for (const moment of moments) {
      const publicStart = acc.publicItems.length;
      const privateStart = acc.privateItems.length;
      const outcomeBefore = acc.outcome;
      const technicalBefore = acc.technical;
      switch (moment.kind) {
        case 'proceeding':
          classifyPublicEvent(acc, moment, windowState);
          break;
        case 'document_presentation': {
          const event = momentEvent(moment);
          acc.publicItems.push({ kind: 'presentation_card', id: `moment-${moment.id}`, moment: displayMoment(moment, event, 'document_presentation') });
          break;
        }
        case 'question_exchange': {
          const selection = momentEvent(moment);
          acc.publicItems.push({ kind: 'question_exchange', id: `moment-${moment.id}`, moment: displayMoment(moment, selection, 'question_exchange') });
          const resolution = resolutionEventOf(moment);
          if (resolution) {
            acc.publicItems.push({ kind: 'question_exchange', id: `moment-${moment.id}-res`, moment: displayMoment(moment, resolution, 'question_exchange') });
          }
          break;
        }
        case 'activity': {
          const bundle = bundleFor(moment, step, input.delegates, input.invocations, input.toolCalls, input.traces);
          acc.privateItems.push({ kind: 'activity_row', id: bundle.id, bundle });
          break;
        }
        case 'listener_cluster': {
          const rows = ambientRowsFor(moment, input.delegates);
          if (rows.length > 0) acc.privateItems.push({ kind: 'concurrent_cluster', id: `cluster-${moment.id}`, speakerId: null, rows });
          break;
        }
        case 'technical_notice': {
          // §remediation S2: failed/cancelled attempts are the technical
          // notice; running/completed attempts stay quiet (the attempt is
          // ambient operator machinery, not an exception).
          if (moment.status === 'failed' || moment.status === 'cancelled') {
            acc.technical = {
              id: `tech-${moment.id}`,
              label: moment.title,
              text: moment.summary ?? '',
              time: moment.startedAt,
              severity: 'warning',
            };
          }
          break;
        }
        case 'control_notice': {
          acc.privateItems.push({ kind: 'notice', id: `notice-${moment.id}`, label: controlNoticeLabel(moment), time: moment.startedAt });
          break;
        }
        case 'step_boundary':
          break;
      }
      for (const item of acc.publicItems.slice(publicStart)) {
        acc.timelineItems.push({ kind: 'public', id: item.id, item });
      }
      for (const item of acc.privateItems.slice(privateStart)) {
        acc.timelineItems.push({ kind: 'private', id: item.id, item });
      }
      if (acc.outcome !== undefined && acc.outcome !== outcomeBefore) {
        acc.timelineItems.push({ kind: 'outcome', id: acc.outcome.id, result: acc.outcome });
      }
      if (acc.technical !== undefined && acc.technical !== technicalBefore) {
        acc.timelineItems.push({ kind: 'technical', id: acc.technical.id, notice: acc.technical });
      }
    }
    if (acc.floorRequesters.size > 0) {
      const item: ProceedingsPrivateItemVm = { kind: 'floor_requests', id: `floor-requests-${step}`, requesters: [...acc.floorRequesters] };
      acc.privateItems.push(item);
      acc.timelineItems.push({ kind: 'private', id: item.id, item });
    }
    for (const batch of acc.listenerBatches) {
      const item: ProceedingsPrivateItemVm = { kind: 'listener_batch', id: `listener-batch-${step}`, listeners: batch.listeners, failed: batch.failed };
      acc.privateItems.push(item);
      acc.timelineItems.push({ kind: 'private', id: item.id, item });
    }
    const boundary = boundaryByStep.get(step);
    // §remediation S2: the boundary moment carries the step id at the top
    // level (`committedStepId`); older projections stored it in metadata as
    // `stepId`.
    const stepId = typeof boundary?.committedStepId === 'string'
      ? boundary.committedStepId
      : typeof boundary?.metadata.stepId === 'string'
        ? boundary.metadata.stepId
        : moments.map((moment) => moment.committedStepId).find((value): value is string => typeof value === 'string');
    const phaseAfter = typeof boundary?.metadata.phaseAfter === 'string' ? boundary.metadata.phaseAfter : undefined;
    const phaseBefore = typeof boundary?.metadata.phaseBefore === 'string' ? boundary.metadata.phaseBefore : undefined;
    const stepType = typeof boundary?.metadata.type === 'string' ? boundary.metadata.type : undefined;
    const summary = phaseBefore && phaseAfter
      ? phaseBefore === phaseAfter ? phaseLabel(phaseAfter) : `${phaseLabel(phaseBefore)} → ${phaseLabel(phaseAfter)}`
      : phaseAfter ? phaseLabel(phaseAfter) : '';
    result.push({
      step,
      ...(stepId ? { stepId } : {}),
      stepContext: stepType ? stepPhaseGroup(stepType) : phaseAfter ? phaseLabel(phaseAfter) : 'Committee session',
      stepLabel: stepType ? stepPhaseLabel(stepType) : phaseAfter ? phaseLabel(phaseAfter) : 'Committee update',
      summary,
      ...(boundary?.startedAt ? { committedAt: boundary.startedAt } : {}),
      publicItems: acc.publicItems,
      privateItems: acc.privateItems,
      timelineItems: acc.timelineItems,
      ...(acc.outcome ? { outcome: acc.outcome } : {}),
      ...(acc.technical ? { technical: acc.technical } : {}),
      hasPublic: acc.publicItems.length > 0,
      hasPrivate: acc.privateItems.length > 0,
    });
  }
  return result;
}

/** Convenience: the step a server moment belongs to (for cursors). */
export function proceedingsMomentStep(moment: StreamMoment): number {
  return momentStepSeq(moment) ?? 0;
}

export function countProceedingsRows(stepsVm: ProceedingsStepVm[]): number {
  return stepsVm.reduce((total, step) => total + step.timelineItems.length, 0);
}

/**
 * Default opening step (§12.3, §24.1): a completed run opens at the latest
 * substantive step — the last step containing a public anchor — with earlier
 * steps collapsed. Live runs open at the current step.
 */
export function proceedingsDefaultOpenStep(stepsVm: ProceedingsStepVm[], runStepSeq: number, terminal: boolean): number {
  if (terminal) {
    for (let index = stepsVm.length - 1; index >= 0; index -= 1) {
      const step = stepsVm[index];
      if (step && step.hasPublic) return step.step;
    }
    return stepsVm.at(-1)?.step ?? runStepSeq;
  }
  return runStepSeq;
}
