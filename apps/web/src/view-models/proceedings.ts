import type { Delegate, EventTiming, Invocation, StreamMoment, ToolCallRecord, TraceEvent } from '../types.js';
import type {
  CommitteeMoment,
  CommitteeMomentKind,
  MomentAmbientRow,
  MomentOperationBundle,
  MomentPublicCard,
  MomentToolGroup,
  MomentToolRow,
} from '../committeeMoments.model.js';
import { ambientLabel, ambientPastLabel, eventLabel, phaseLabel, stepPhaseGroup } from '../present.js';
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

export type ProceedingsStepVm = {
  step: number;
  stepLabel: string;
  summary: string;
  /** Step committed time from the step boundary moment (§10.2). */
  committedAt?: string | undefined;
  publicItems: ProceedingsPublicItemVm[];
  privateItems: ProceedingsPrivateItemVm[];
  outcome?: ProceedingsOutcomeVm | undefined;
  technical?: { id: string; label: string; text: string; time: string; severity: 'warning' | 'info' } | undefined;
  hasPublic: boolean;
  hasPrivate: boolean;
};

/** Committed public event types (payload.type of proceeding moments). */
const SPEECH_TYPES = new Set(['speech.delivered', 'cotw.speech_committed']);
const MOTION_TYPES = new Set(['motion.submitted']);
const RULING_TYPES = new Set(['point.answered', 'chair.point_ruled', 'chair.point_rejected']);
const VOTE_OPEN_TYPES = new Set(['chair.ballot_opened', 'motion.ballot_closed']);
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
  'control.play_next_requested': 'Play next requested',
  'control.auto_start_requested': 'Auto-start requested',
  'control.pause_after_step_requested': 'Pause after step requested',
  'control.stop_now_requested': 'Stop requested',
  'control.resume_requested': 'Resume requested',
};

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
function bundleFor(moment: StreamMoment, step: number, delegates: Delegate[], invocations?: Invocation[], toolCalls?: ToolCallRecord[]): MomentOperationBundle {
  const activityId = moment.activityId ?? moment.id;
  const delegateId = moment.actorId ?? '';
  const country = delegates.find((item) => item.id === delegateId)?.country ?? delegateId;
  const label = moment.title;
  const timing: EventTiming = { startedAt: moment.startedAt };
  if (moment.completedAt !== undefined) timing.completedAt = moment.completedAt;
  // §10.8 full-detail opt-in: tool rows come from the v1 tool-call records
  // (fetched on demand when the density is full-detail — never on the
  // default screen). The bundle stays tool-less otherwise.
  let toolGroups: MomentToolGroup[] = [];
  let toolCallCount = 0;
  if (invocations !== undefined && toolCalls !== undefined) {
    const invocation = invocations.find((item) => item.activity_id === activityId);
    if (invocation) {
      const calls = toolCalls
        .filter((call) => call.invocationId === invocation.id)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      toolCallCount = calls.length;
      if (calls.length > 0) {
        const byName = new Map<string, MomentToolRow[]>();
        for (const call of calls) {
          const summary = toolSummaryFor(call.resultJson, call.name);
          const row: MomentToolRow = {
            id: `tool-${call.id}`,
            activityId,
            toolCallId: call.providerCallId,
            toolName: call.name,
            status: toolRowStatus(call.status),
            createdAt: call.createdAt,
            ...(summary ? { summary } : {}),
          };
          const rows = byName.get(call.name) ?? [];
          rows.push(row);
          byName.set(call.name, rows);
        }
        toolGroups = [...byName.entries()].map(([name, rows]) => ({ name, rows }));
      }
    }
  }
  return {
    id: `amb-${activityId}`,
    activityId,
    step,
    delegateId,
    country,
    presentLabel: ambientLabel(label),
    pastLabel: ambientPastLabel(label),
    status: bundleStatus(moment.status),
    timing,
    summaryFacts: moment.summary ? [moment.summary] : [],
    toolGroups,
    toolCallCount,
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
    const running = BUNDLE_LIVE_STATUSES.has(status as StreamMoment['status']);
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
  let kind: CommitteeMomentKind = 'phase_transition';
  if (RULING_TYPES.has(type)) kind = 'ruling';
  else if (VOTE_OPEN_TYPES.has(type)) kind = 'vote';
  else if (type === 'point.raised') kind = 'point_of_order';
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
      outcome: undefined,
      technical: undefined,
      floorRequesters: new Set(),
      listenerBatches: [],
    };
    for (const moment of moments) {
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
          const bundle = bundleFor(moment, step, input.delegates, input.invocations, input.toolCalls);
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
          acc.privateItems.push({ kind: 'notice', id: `notice-${moment.id}`, label: CONTROL_NOTICE_LABELS[moment.title] ?? moment.title, time: moment.startedAt });
          break;
        }
        case 'step_boundary':
          break;
      }
    }
    if (acc.floorRequesters.size > 0) {
      acc.privateItems.push({ kind: 'floor_requests', id: `floor-requests-${step}`, requesters: [...acc.floorRequesters] });
    }
    for (const batch of acc.listenerBatches) {
      acc.privateItems.push({ kind: 'listener_batch', id: `listener-batch-${step}`, listeners: batch.listeners, failed: batch.failed });
    }
    const boundary = boundaryByStep.get(step);
    const phaseAfter = typeof boundary?.metadata.phaseAfter === 'string' ? boundary.metadata.phaseAfter : undefined;
    const stepType = typeof boundary?.metadata.type === 'string' ? boundary.metadata.type : undefined;
    result.push({
      step,
      stepLabel: stepType ? stepPhaseGroup(stepType) : phaseAfter ? phaseLabel(phaseAfter) : `Step ${step}`,
      summary: boundary?.summary ?? '',
      ...(boundary?.startedAt ? { committedAt: boundary.startedAt } : {}),
      publicItems: acc.publicItems,
      privateItems: acc.privateItems,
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
  return stepsVm.reduce(
    (total, step) => total + step.publicItems.length + step.privateItems.length + (step.outcome ? 1 : 0),
    0,
  );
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
