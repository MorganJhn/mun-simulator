/**
 * v2 stream adapter (backend revision §21.1, Phase 9).
 *
 * The web reads the stream from /api/v2 (moments + live SSE patching); the
 * card grouping (committeeMoments.model) stays the rendering layer. The
 * dual-write period (§21.2) is over: the projection covers only a subset of
 * the committed record types (recognitions, caucus transitions and the like
 * have no moment), so the card model consumes the COMMITTED v1 records
 * (trace_events, invocations, tool_calls) as its audit source — the v1
 * endpoints remain for that purpose (§30.17) — while server moments remain
 * the identity anchor for live cache patches and activity selection.
 * Ordering within a step is the commit order, which equals the runtime
 * stream order (both are appended in commit sequence).
 */
import type { Delegate, Invocation, ResolutionStep, StreamMoment, ToolCallRecord, TraceEvent } from './types.js';
import { buildCommitteeMoments, type MomentStepVm } from './committeeMoments.model.js';
import { invocationStep, stepFromEventId } from './committeeWorkspace.model.js';

/** Server-allocated step sequence embedded in moment metadata. */
function stepSeqOf(moment: StreamMoment): number | undefined {
  const value = moment.metadata.stepSeq;
  return typeof value === 'number' ? value : undefined;
}

/** The step section a moment belongs to, when it is step-scoped. */
function stepOf(moment: StreamMoment): number | undefined {
  const own = stepSeqOf(moment);
  if (own !== undefined) return own;
  if (moment.kind === 'step_boundary') {
    const stepSeq = moment.metadata.stepSeq;
    return typeof stepSeq === 'number' ? stepSeq : undefined;
  }
  return undefined;
}

/**
 * Build the step-grouped stream view model: the full v1 record set ordered
 * by (step, eventSeq) — the v1 contract — with server moments available as
 * the authoritative identity/ordering source (dual-write, §21.2).
 */
export function buildV2Moments(input: {
  moments: StreamMoment[];
  events: TraceEvent[];
  invocations: Invocation[];
  toolCalls: ToolCallRecord[];
  steps: ResolutionStep[];
  delegates: Delegate[];
}): MomentStepVm[] {
  const { moments, events, invocations, toolCalls, steps, delegates } = input;
  if (moments.length === 0 && events.length === 0) return [];

  const result = buildCommitteeMoments(events, invocations, toolCalls, steps, delegates, []);

  // §21.1: selection and inspection use server activity ids, never legacy
  // invocation ids; resolve every row that the legacy model keyed by
  // invocation (invocations now carry their owning activity id).
  const activityIdByInvocation = new Map<string, string>();
  for (const invocation of invocations) {
    if (typeof invocation.activity_id === 'string') activityIdByInvocation.set(invocation.id, invocation.activity_id);
  }
  for (const stepVm of result) {
    for (const moment of stepVm.moments) {
      for (const card of moment.publicCards) {
        if (card.activityId) card.activityId = activityIdByInvocation.get(card.activityId) ?? card.activityId;
      }
      for (const bundle of moment.operationBundles) {
        bundle.activityId = activityIdByInvocation.get(bundle.activityId) ?? bundle.activityId;
      }
      for (const row of moment.concurrent ?? []) {
        row.activityId = activityIdByInvocation.get(row.activityId) ?? row.activityId;
      }
    }
  }
  return result;
}

/** Convenience: the step that a server moment belongs to (for cursors). */
export function momentStep(moment: StreamMoment, invocations: Invocation[]): number {
  const own = stepOf(moment);
  if (own !== undefined) return own;
  if (moment.activityId) {
    const invocation = invocations.find((item) => item.activity_id === moment.activityId);
    if (invocation) return invocationStep(invocation);
  }
  return 0;
}
