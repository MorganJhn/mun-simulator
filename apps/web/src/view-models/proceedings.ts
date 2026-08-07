import type { ResolutionStep, TraceEvent } from '../types.js';
import {
  type CommitteeMoment,
  type MomentAmbientRow,
  type MomentOperationBundle,
  type MomentStepVm,
  type MomentToolRow,
  buildCommitteeMoments,
} from '../committeeMoments.model.js';
import type { Delegate, Invocation, StreamMoment, ToolCallRecord } from '../types.js';
import { invocationStep, stepFromEventId } from '../committeeWorkspace.model.js';

// ---------------------------------------------------------------------------
// §16 consultation of the whole — pure derivations over committed records
// ---------------------------------------------------------------------------

const COTW_OPEN_TYPES = new Set(['session.cotw_opened']);
const COTW_CLOSE_TYPES = new Set(['chair.cotw_closed', 'session.cotw_closing']);
const SPEAKER_RECOGNITION_TYPES = new Set(['chair.speaker_recognized', 'cotw.speaker_recognized']);
const COTW_RECOGNITION_TYPE = 'cotw.speaker_recognized';
/** Invocation reasons that record a genuine floor request: moderated caucus
 * `floor_intent` and COTW `cotw_floor_intent`. The engine only plans these
 * for delegates in the floor window, so no eligibility inference happens
 * here — requesters are exactly the delegates the engine recorded. */
const FLOOR_REQUEST_REASONS = new Set(['floor_intent', 'cotw_floor_intent']);
const LISTENER_BATCH_TYPE = 'cotw.listener_batch_completed';
const COTW_SPEECH_TYPES = new Set(['speech.delivered', 'cotw.speech_committed']);

/** One consultation-of-the-whole window: the event sequence range between a
 * `session.cotw_opened` and its closing (`chair.cotw_closed` /
 * `session.cotw_closing`); `closeSeq` is null while the window stays open. */
export type CotwWindowRange = { openSeq: number; closeSeq: number | null };

/**
 * §16.4 window scan: one O(n) pass over events in sequence order. A
 * `session.cotw_opened` opens a window, `chair.cotw_closed` /
 * `session.cotw_closing` close the currently open one. Session kind is never
 * guessed from payloads — only the committed event types open/close windows.
 */
export function buildCotwWindowRanges(events: TraceEvent[]): CotwWindowRange[] {
  const sorted = [...events].sort((a, b) => a.eventSeq - b.eventSeq);
  const ranges: CotwWindowRange[] = [];
  for (const event of sorted) {
    if (COTW_OPEN_TYPES.has(event.type)) {
      ranges.push({ openSeq: event.eventSeq, closeSeq: null });
    } else if (COTW_CLOSE_TYPES.has(event.type) && ranges.length > 0 && ranges[ranges.length - 1]!.closeSeq === null) {
      ranges[ranges.length - 1]!.closeSeq = event.eventSeq;
    }
  }
  return ranges;
}

/** Index of the window containing `seq`, or -1 when no window is open. */
export function cotwWindowFor(seq: number, ranges: CotwWindowRange[]): number {
  for (let index = 0; index < ranges.length; index += 1) {
    const range = ranges[index]!;
    if (seq < range.openSeq) return -1;
    if (range.closeSeq === null || seq <= range.closeSeq) return index;
  }
  return -1;
}

/** Delegate ids recorded in a recognition event's payload.requesters — the
 * engine includes only delegates who genuinely requested the floor. */
export function recognitionRequesters(event: TraceEvent): string[] {
  const raw = event.payload?.requesters;
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * §16.2 floor-request set for one step: requesters recorded by committed
 * recognition events in the step, plus — when `currentStep` matches — live
 * floor-request invocations in that step (shown before the recognition
 * commits). Never invents requesters and never infers eligibility.
 */
export function floorRequestersForStep(
  events: TraceEvent[],
  invocations: Invocation[],
  step: number,
  currentStep?: number,
): string[] {
  const requesters: string[] = [];
  for (const event of events) {
    if (!SPEAKER_RECOGNITION_TYPES.has(event.type)) continue;
    if (stepFromEventId(event.stepId) !== step) continue;
    requesters.push(...recognitionRequesters(event));
  }
  if (currentStep === step) {
    for (const invocation of invocations) {
      if (!FLOOR_REQUEST_REASONS.has(invocation.reason)) continue;
      if (invocationStep(invocation) !== step) continue;
      requesters.push(invocation.delegate_id);
    }
  }
  return [...new Set(requesters)];
}

/** The committed `cotw.listener_batch_completed` system event of a step, if
 * any (§16.4): the engine records every non-speaker in `listeners` and the
 * no-op subset in `failed`. */
function listenerBatchForStep(events: TraceEvent[], step: number): { listeners: string[]; failed: string[] } | undefined {
  const event = events.find(
    (item) => item.type === LISTENER_BATCH_TYPE && item.visibility === 'system' && stepFromEventId(item.stepId) === step,
  );
  if (!event) return undefined;
  const rawListeners = event.payload?.listeners;
  const rawFailed = event.payload?.failed;
  return {
    listeners: Array.isArray(rawListeners) ? rawListeners.filter((item): item is string => typeof item === 'string') : [],
    failed: Array.isArray(rawFailed) ? rawFailed.filter((item): item is string => typeof item === 'string') : [],
  };
}

/** Step-grouped proceedings view model (ui-revamp §10): replaces the
 * universal MomentCard wrapper with a continuous timeline. Pure mapping —
 * unit tested (§25.1). */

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
  | { kind: 'listener_batch'; id: string; listeners: string[]; failed: string[] };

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
  /** Step committed time from the committed step record (§10.2). */
  committedAt?: string | undefined;
  publicItems: ProceedingsPublicItemVm[];
  privateItems: ProceedingsPrivateItemVm[];
  outcome?: ProceedingsOutcomeVm | undefined;
  technical?: { id: string; label: string; text: string; time: string; severity: 'warning' | 'info' } | undefined;
  hasPublic: boolean;
  hasPrivate: boolean;
};

/** Moment kinds that render as strong public cards (speech/motion/presentation/
 * question) versus compact procedure rows. */
const CARD_KINDS = new Set(['speech', 'motion', 'document_presentation', 'question_exchange']);
const PROCEDURE_KINDS = new Set(['ruling', 'vote', 'phase_transition', 'point_of_order']);

function publicItemFor(
  moment: CommitteeMoment,
  context: {
    recognitionByEventId: Map<string, { requesterCount: number }>;
    cotwSpeechByEventId: Map<string, boolean>;
  },
): ProceedingsPublicItemVm[] {
  const id = moment.id;
  switch (moment.kind) {
    case 'speech':
      return [{ kind: 'speech_card', id, moment, ...(context.cotwSpeechByEventId.has(moment.publicCards[0]?.event.id ?? '') ? { cotw: true } : {}) }];
    case 'motion':
      return [{ kind: 'motion_card', id, moment }];
    case 'document_presentation':
      return [{ kind: 'presentation_card', id, moment }];
    case 'question_exchange':
      return [{ kind: 'question_exchange', id, moment }];
    case 'ruling':
    case 'vote':
    case 'phase_transition':
    case 'point_of_order':
      return moment.publicCards.map((card) => {
        const recognition = context.recognitionByEventId.get(card.event.id);
        return {
          kind: 'procedure_row' as const,
          id: card.id,
          event: card.event,
          label: card.label,
          time: card.event.createdAt,
          ...(recognition ? { recognition } : {}),
        };
      });
    default:
      return [];
  }
}

function privateItemsFor(moment: CommitteeMoment): ProceedingsPrivateItemVm[] {
  const items: ProceedingsPrivateItemVm[] = [];
  for (const bundle of moment.operationBundles) {
    items.push({ kind: 'activity_row', id: bundle.id, bundle });
  }
  if (moment.concurrent && moment.concurrent.length > 0) {
    const speakerId =
      moment.publicCards.find((card) => COTW_SPEECH_TYPES.has(card.event.type))?.event.actorId ?? null;
    items.push({ kind: 'concurrent_cluster', id: `cluster-${moment.id}`, speakerId, rows: moment.concurrent });
  }
  return items;
}

/**
 * Build the step-grouped proceedings view model from committed records.
 * Public anchors dominate; private work renders as compact rows; routine
 * procedure renders as official-record rows; no universal moment card.
 */
export function buildProceedings(input: {
  moments: StreamMoment[];
  events: TraceEvent[];
  invocations: Invocation[];
  toolCalls: ToolCallRecord[];
  steps: ResolutionStep[];
  delegates: Delegate[];
}): ProceedingsStepVm[] {
  const { events, invocations, toolCalls, steps, delegates } = input;
  const stepsVm: MomentStepVm[] = buildCommitteeMoments(events, invocations, toolCalls, steps, delegates, []);

  // §16.3/§16.4: recognition provenance and COTW speech context — one O(n)
  // pass over the committed event stream (window ranges + preceding
  // recognition type), queried per event position.
  const cotwRanges = buildCotwWindowRanges(events);
  const recognitionBefore = new Map<number, string>();
  {
    const sorted = [...events].sort((a, b) => a.eventSeq - b.eventSeq);
    let lastRecognition: string | null = null;
    for (const event of sorted) {
      recognitionBefore.set(event.eventSeq, lastRecognition ?? '');
      if (SPEAKER_RECOGNITION_TYPES.has(event.type)) lastRecognition = event.type;
    }
  }
  const recognitionByEventId = new Map<string, { requesterCount: number }>();
  const cotwSpeechByEventId = new Map<string, boolean>();
  for (const event of events) {
    if (SPEAKER_RECOGNITION_TYPES.has(event.type)) {
      recognitionByEventId.set(event.id, { requesterCount: recognitionRequesters(event).length });
    }
    // A speech belongs to the COTW window when the window is open at its
    // event position AND the recognition that preceded it was a cotw.*
    // recognition (§16.4).
    if (
      COTW_SPEECH_TYPES.has(event.type) &&
      cotwWindowFor(event.eventSeq, cotwRanges) >= 0 &&
      recognitionBefore.get(event.eventSeq) === COTW_RECOGNITION_TYPE
    ) {
      cotwSpeechByEventId.set(event.id, true);
    }
  }
  const listenerBatchEventIds = new Set(events.filter((event) => event.type === LISTENER_BATCH_TYPE).map((event) => event.id));

  const stepRecordBySeq = new Map<number, ResolutionStep>();
  for (const step of steps) stepRecordBySeq.set(step.stepSeq, step);

  // §21.1: resolve legacy invocation ids to server activity ids.
  const activityIdByInvocation = new Map<string, string>();
  for (const invocation of invocations) {
    if (typeof invocation.activity_id === 'string') activityIdByInvocation.set(invocation.id, invocation.activity_id);
  }
  const resolve = (activityId: string): string => activityIdByInvocation.get(activityId) ?? activityId;

  // §audit PERF-11: per-step derivations pre-indexed once — floor requesters
  // and listener batches never rescan the full event/invocation collections.
  const floorRequestersByStep = new Map<number, string[]>();
  for (const event of events) {
    if (!SPEAKER_RECOGNITION_TYPES.has(event.type)) continue;
    const step = stepFromEventId(event.stepId);
    const list = floorRequestersByStep.get(step) ?? [];
    list.push(...recognitionRequesters(event));
    floorRequestersByStep.set(step, list);
  }
  for (const invocation of invocations) {
    if (!FLOOR_REQUEST_REASONS.has(invocation.reason)) continue;
    const step = invocationStep(invocation);
    const list = floorRequestersByStep.get(step) ?? [];
    list.push(invocation.delegate_id);
    floorRequestersByStep.set(step, list);
  }
  for (const key of [...floorRequestersByStep.keys()]) floorRequestersByStep.set(key, [...new Set(floorRequestersByStep.get(key) ?? [])]);
  const listenerBatchByStep = new Map<number, { listeners: string[]; failed: string[] }>();
  for (const event of events) {
    if (event.type !== LISTENER_BATCH_TYPE || event.visibility !== 'system') continue;
    const rawListeners = event.payload?.listeners;
    const rawFailed = event.payload?.failed;
    listenerBatchByStep.set(stepFromEventId(event.stepId), {
      listeners: Array.isArray(rawListeners) ? rawListeners.filter((item): item is string => typeof item === 'string') : [],
      failed: Array.isArray(rawFailed) ? rawFailed.filter((item): item is string => typeof item === 'string') : [],
    });
  }

  const result: ProceedingsStepVm[] = [];
  for (const stepVm of stepsVm) {
    const publicItems: ProceedingsPublicItemVm[] = [];
    const privateItems: ProceedingsPrivateItemVm[] = [];
    let outcome: ProceedingsOutcomeVm | undefined;
    let technical: ProceedingsStepVm['technical'];
    let lastKind: string | null = null;

    // §16.2 floor-request cluster: engine-recorded requesters of the step.
    const requesters = floorRequestersByStep.get(stepVm.step) ?? [];
    if (requesters.length > 0) {
      privateItems.push({ kind: 'floor_requests', id: `floor-requests-${stepVm.step}`, requesters });
    }
    // §16.4 listener-batch cluster from the committed system event.
    const listenerBatch = listenerBatchByStep.get(stepVm.step);
    if (listenerBatch && listenerBatch.listeners.length > 0) {
      privateItems.push({ kind: 'listener_batch', id: `listener-batch-${stepVm.step}`, listeners: listenerBatch.listeners, failed: listenerBatch.failed });
    }

    for (const moment of stepVm.moments) {
      const items = publicItemFor(moment, { recognitionByEventId, cotwSpeechByEventId });
      for (const item of items) {
        if (item.kind === 'speech_card' || item.kind === 'motion_card') {
          item.moment.publicCards.forEach((card) => {
            if (card.activityId) card.activityId = resolve(card.activityId);
          });
          item.moment.operationBundles.forEach((bundle) => {
            bundle.activityId = resolve(bundle.activityId);
          });
          item.moment.concurrent?.forEach((row) => {
            row.activityId = resolve(row.activityId);
          });
        }
        publicItems.push(item);
      }
      if (CARD_KINDS.has(moment.kind)) {
        // private work attaches to its public anchor
        privateItems.push(...privateItemsFor(moment));
        lastKind = moment.kind;
        continue;
      }
      if (PROCEDURE_KINDS.has(moment.kind)) {
        privateItems.push(...privateItemsFor(moment));
        continue;
      }
      // delegate preparation / unattached / listener batches → compact rows
      if (moment.kind === 'delegate_preparation') {
        for (const bundle of moment.operationBundles) {
          bundle.activityId = resolve(bundle.activityId);
          privateItems.push({ kind: 'activity_row', id: bundle.id, bundle });
        }
        if (moment.concurrent) {
          privateItems.push({ kind: 'concurrent_cluster', id: `cluster-${moment.id}`, speakerId: null, rows: moment.concurrent });
        }
        continue;
      }
      if (moment.kind === 'technical_exception' && moment.technical) {
        // §16.4: the COTW listener-batch system event renders as the private
        // listener cluster, not as a technical notice.
        if (listenerBatchEventIds.has(moment.technical.id.slice('tech-'.length))) continue;
        technical = {
          id: moment.technical.id,
          label: moment.technical.label,
          text: moment.technical.text,
          time: moment.technical.time,
          severity: moment.technical.severity,
        };
        continue;
      }
    }
    if (stepVm.moments.some((moment) => moment.result)) {
      const moment = stepVm.moments.find((candidate) => candidate.result);
      const card = moment?.result;
      if (card) {
        outcome = {
          id: card.id,
          title: card.title,
          ...(card.body !== undefined ? { body: card.body } : {}),
          committedAt: card.committedAt,
          status: card.status,
        };
      }
    }

    const stepRecord = stepRecordBySeq.get(stepVm.step);
    result.push({
      step: stepVm.step,
      stepLabel: stepVm.stepLabel,
      summary: stepVm.summary,
      ...(stepRecord?.completedAt ? { committedAt: stepRecord.completedAt } : {}),
      publicItems,
      privateItems,
      ...(outcome ? { outcome } : {}),
      ...(technical ? { technical } : {}),
      hasPublic: publicItems.length > 0,
      hasPrivate: privateItems.length > 0,
    });
  }
  return result;
}

/** Convenience: the step a server moment belongs to (for cursors). */
export function proceedingsMomentStep(moment: StreamMoment, invocations: Invocation[]): number {
  const own = moment.metadata.stepSeq;
  if (typeof own === 'number') return own;
  if (moment.activityId) {
    const invocation = invocations.find((item) => item.activity_id === moment.activityId);
    if (invocation) return invocationStep(invocation);
  }
  return 0;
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
