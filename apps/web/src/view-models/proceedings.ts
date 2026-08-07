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
import { invocationStep } from '../committeeWorkspace.model.js';

/** Step-grouped proceedings view model (ui-revamp §10): replaces the
 * universal MomentCard wrapper with a continuous timeline. Pure mapping —
 * unit tested (§25.1). */

export type ProceedingsPublicItemVm =
  /** Compact official-record row (chair ruling, ballot opened, session
   * opened/closed, motion ordered, document approved/rejected, run
   * completed) — §10.3. */
  | { kind: 'procedure_row'; id: string; event: TraceEvent; label: string; time: string }
  | { kind: 'speech_card'; id: string; moment: CommitteeMoment }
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
  | { kind: 'tool_rows'; id: string; rows: MomentToolRow[] };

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

function publicItemFor(moment: CommitteeMoment): ProceedingsPublicItemVm[] {
  const id = moment.id;
  switch (moment.kind) {
    case 'speech':
      return [{ kind: 'speech_card', id, moment }];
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
      return moment.publicCards.map((card) => ({
        kind: 'procedure_row' as const,
        id: card.id,
        event: card.event,
        label: card.label,
        time: card.event.createdAt,
      }));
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
    const speakerId = moment.publicCards.find((card) => card.event.type === 'speech.delivered')?.event.actorId ?? null;
    items.push({ kind: 'concurrent_cluster', id: `cluster-${moment.id}`, speakerId, rows: moment.concurrent });
  }
  if (moment.kind !== 'speech' && moment.operationBundles.length === 0 && !moment.concurrent && moment.publicCards.length === 0) {
    // no content — caller filters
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

  const stepRecordBySeq = new Map<number, ResolutionStep>();
  for (const step of steps) stepRecordBySeq.set(step.stepSeq, step);

  // §21.1: resolve legacy invocation ids to server activity ids.
  const activityIdByInvocation = new Map<string, string>();
  for (const invocation of invocations) {
    if (typeof invocation.activity_id === 'string') activityIdByInvocation.set(invocation.id, invocation.activity_id);
  }
  const resolve = (activityId: string): string => activityIdByInvocation.get(activityId) ?? activityId;

  const result: ProceedingsStepVm[] = [];
  for (const stepVm of stepsVm) {
    const publicItems: ProceedingsPublicItemVm[] = [];
    const privateItems: ProceedingsPrivateItemVm[] = [];
    let outcome: ProceedingsOutcomeVm | undefined;
    let technical: ProceedingsStepVm['technical'];
    let lastKind: string | null = null;

    for (const moment of stepVm.moments) {
      const items = publicItemFor(moment);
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
