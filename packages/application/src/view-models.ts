/**
 * Addendum §19.1/§19.2: exact camelCase view models for the v2 detail
 * endpoints. The API boundary projects raw snake_case rows into these typed
 * shapes — one naming convention across API and frontend, never mixed, and
 * never guessed via `Record<string, unknown>` casts.
 */

/** Null-tolerant row coercions (one spelling for every nullable column). */
const strOrNull = (value: unknown): string | null => value === null || value === undefined ? null : String(value);
const numOrNull = (value: unknown): number | null => value === null || value === undefined ? null : Number(value);

export type ActivityRecordView = {
  id: string;
  runId: string;
  stepAttemptId: string | null;
  committedStepId: string | null;
  parentActivityId: string | null;
  retryOfActivityId: string | null;
  opportunityId: string | null;
  actorId: string | null;
  activityType: string;
  triggerType: string;
  triggerRef: string | null;
  status: string;
  outcomeType: string | null;
  outcomeRef: string | null;
  summary: string | null;
  startedStreamSeq: number;
  endedStreamSeq: number | null;
  startedAt: string;
  completedAt: string | null;
};

export type AttemptRecordView = {
  id: string;
  runId: string;
  retryOfAttemptId: string | null;
  intendedStepSeq: number;
  phaseBefore: string;
  resolutionType: string;
  status: string;
  workerOwner: string;
  workerEpoch: number;
  firstStreamSeq: number;
  lastStreamSeq: number | null;
  startedAt: string;
  finishedAt: string | null;
  stateBeforeHash: string | null;
  retryOrdinal: number;
};

export type StepRecordView = {
  id: string;
  runId: string;
  stepSeq: number;
  type: string;
  status: string;
  summary: string;
  phaseBefore: string | null;
  phaseAfter: string | null;
  stateBeforeHash: string | null;
  stateAfterHash: string | null;
  effectsJson: string | null;
  attemptId: string | null;
  firstStreamSeq: number | null;
  lastStreamSeq: number | null;
  createdAt: string;
  completedAt: string;
};

export type InvocationRecordView = {
  id: string;
  reason: string;
  status: string;
  stepSeq: number | null;
  payloadJson: string | null;
  createdAt: string;
};

export type ContextRecordView = {
  invocationId: string;
  estimatedTokens: number;
  level: string;
};

export type RuntimeEventView = {
  streamSeq: number;
  eventType: string;
  authority: string;
  visibility: string;
  channel: string;
  summary: string | null;
  payloadJson: string | null;
};

/** §19.3: parsed random-draw record — never `result_json` on the frontend. */
export type RandomDrawRecord = {
  id: string;
  purpose: string;
  algorithm: string;
  seed: string;
  candidates: string[];
  result: string;
};

export function activityView(row: Record<string, unknown>): ActivityRecordView {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    stepAttemptId: strOrNull(row.step_attempt_id),
    committedStepId: strOrNull(row.committed_step_id),
    parentActivityId: strOrNull(row.parent_activity_id),
    retryOfActivityId: strOrNull(row.retry_of_activity_id),
    opportunityId: strOrNull(row.opportunity_id),
    actorId: strOrNull(row.actor_id),
    activityType: String(row.activity_type),
    triggerType: String(row.trigger_type),
    triggerRef: strOrNull(row.trigger_ref),
    status: String(row.status),
    outcomeType: strOrNull(row.outcome_type),
    outcomeRef: strOrNull(row.outcome_ref),
    summary: strOrNull(row.summary),
    startedStreamSeq: Number(row.started_stream_seq),
    endedStreamSeq: numOrNull(row.ended_stream_seq),
    startedAt: String(row.started_at),
    completedAt: strOrNull(row.completed_at),
  };
}

export function attemptView(row: Record<string, unknown>): AttemptRecordView {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    retryOfAttemptId: strOrNull(row.retry_of_attempt_id),
    intendedStepSeq: Number(row.intended_step_seq),
    phaseBefore: String(row.phase_before),
    resolutionType: String(row.resolution_type),
    status: String(row.status),
    workerOwner: String(row.worker_owner),
    workerEpoch: Number(row.worker_epoch),
    firstStreamSeq: Number(row.first_stream_seq),
    lastStreamSeq: numOrNull(row.last_stream_seq),
    startedAt: String(row.started_at),
    finishedAt: strOrNull(row.finished_at),
    stateBeforeHash: strOrNull(row.state_before_hash),
    retryOrdinal: row.retry_ordinal === null || row.retry_ordinal === undefined ? 0 : Number(row.retry_ordinal),
  };
}

export function stepView(row: Record<string, unknown>): StepRecordView {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    stepSeq: Number(row.step_seq),
    type: String(row.type),
    status: String(row.status),
    summary: String(row.summary),
    phaseBefore: strOrNull(row.phase_before),
    phaseAfter: strOrNull(row.phase_after),
    stateBeforeHash: strOrNull(row.state_before_hash),
    stateAfterHash: strOrNull(row.state_after_hash),
    effectsJson: strOrNull(row.effects_json),
    attemptId: strOrNull(row.attempt_id),
    firstStreamSeq: numOrNull(row.first_stream_seq),
    lastStreamSeq: numOrNull(row.last_stream_seq),
    createdAt: String(row.created_at),
    completedAt: String(row.completed_at),
  };
}

export function invocationView(row: Record<string, unknown>): InvocationRecordView {
  return {
    id: String(row.id),
    reason: String(row.reason),
    status: String(row.status),
    stepSeq: numOrNull(row.step_seq),
    payloadJson: strOrNull(row.payload_json),
    createdAt: String(row.created_at),
  };
}

export function contextView(row: Record<string, unknown>): ContextRecordView {
  return {
    invocationId: String(row.invocation_id),
    estimatedTokens: Number(row.estimated_tokens),
    level: String(row.level),
  };
}

export function runtimeEventView(row: Record<string, unknown>): RuntimeEventView {
  return {
    streamSeq: Number(row.stream_seq),
    eventType: String(row.event_type),
    authority: String(row.authority),
    visibility: String(row.visibility),
    channel: String(row.channel),
    summary: strOrNull(row.summary),
    payloadJson: strOrNull(row.payload_json),
  };
}

export function randomDrawView(row: { id: string; purpose: string; algorithm: string; seed: string; candidatesJson: string; resultJson: string }): RandomDrawRecord {
  return {
    id: row.id,
    purpose: row.purpose,
    algorithm: row.algorithm,
    seed: row.seed,
    candidates: JSON.parse(row.candidatesJson) as string[],
    result: JSON.parse(row.resultJson) as string,
  };
}
