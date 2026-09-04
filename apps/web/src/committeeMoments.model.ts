// ---------------------------------------------------------------------------
// Committee-moment display shapes (ui-revamp §6-13, §21).
//
// §remediation S2: the moments-based timeline (stream-projector +
// view-models/proceedings.ts) is the sole chronology engine. This module now
// carries ONLY the display types the stream renderers consume — the v1
// record-layer builders (buildCommitteeMoments, summarizeToolCalls, step
// summarization) were removed with the dual-write period.
// ---------------------------------------------------------------------------

import type { EventTiming, TraceEvent } from './types.js';

export type CommitteeMomentKind =
  | 'speech'
  | 'motion'
  | 'point_of_order'
  | 'ruling'
  | 'vote'
  | 'phase_transition'
  | 'delegate_preparation'
  | 'technical_exception'
  | 'document_presentation'
  | 'question_exchange';

/** One public floor record inside a moment (Level A). */
export interface MomentPublicCard {
  /** Row key: `evt-<eventId>`. */
  id: string;
  event: TraceEvent;
  /** Humanized event label (present.tsx). */
  label: string;
  /** Invocation that produced this event, when one exists. */
  activityId?: string | undefined;
}

/** A summarized private operation (Level B). */
export interface MomentOperationBundle {
  /** Row key: `amb-<invocationId>`. */
  id: string;
  activityId: string;
  step: number;
  delegateId: string;
  country: string;
  /** Source activity key. The stream uses it for readable action language. */
  activityType: string;
  presentLabel: string;
  pastLabel: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  timing: EventTiming;
  /** Semantic summary facts, e.g. "4 source queries · 1 result found". */
  summaryFacts: string[];
  /** The activity nudge the delegate's prompt carried (verbatim), if any. */
  nudge?: { reason: string; text: string } | undefined;
  /** Tool rows for full-detail mode only. */
  toolGroups: MomentToolGroup[];
  toolCallCount: number;
  /** Provider-exposed reasoning records, in original message order. */
  reasoningRows: MomentReasoningRow[];
}

export interface MomentToolGroup {
  name: string;
  rows: MomentToolRow[];
}

export interface MomentToolRow {
  id: string;
  activityId: string;
  invocationId: string;
  toolCallId: string;
  toolName: string;
  status: 'running' | 'success' | 'error';
  createdAt: string;
  summary?: string | undefined;
  arguments?: unknown;
  result?: unknown;
}

export interface MomentReasoningRow {
  id: string;
  activityId: string;
  invocationId: string;
  createdAt: string;
  content: string;
  /** True while the underlying invocation is still streaming this reasoning. */
  active?: boolean | undefined;
  model?: string | undefined;
  finishReason?: string | undefined;
  providerRequestId?: string | undefined;
  usage?: { inputTokens: number | null; outputTokens: number | null; cachedTokens: number | null } | undefined;
}

/** A lightweight concurrent activity row (Level C). */
export interface MomentAmbientRow {
  id: string;
  activityId: string;
  delegateId: string;
  country: string;
  label: string;
  pastLabel: string;
  status: 'running' | 'completed' | 'failed';
  startedAt?: string | undefined;
}

export interface MomentResultCard {
  id: string;
  title: string;
  body?: string | undefined;
  committedAt: string;
  status: 'success' | 'failed' | 'partial';
}

export interface MomentTechnical {
  id: string;
  label: string;
  text: string;
  time: string;
  severity: 'warning' | 'info';
}

export interface CommitteeMoment {
  id: string;
  step: number;
  stepLabel: string;
  kind: CommitteeMomentKind;
  headline: string;
  /** Earliest clock time among the moment's content. */
  time: string;
  publicCards: MomentPublicCard[];
  operationBundles: MomentOperationBundle[];
  concurrent?: MomentAmbientRow[] | undefined;
  result?: MomentResultCard | null;
  technical?: MomentTechnical | null;
}

export interface MomentStepVm {
  step: number;
  stepLabel: string;
  /** One concise outcome summary, e.g. "Motion passes 2–1". */
  summary: string;
  moments: CommitteeMoment[];
}
