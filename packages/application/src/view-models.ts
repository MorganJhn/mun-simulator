/**
 * Addendum §19.1/§19.2: exact camelCase view models for the v2 detail
 * endpoints. The API boundary projects raw snake_case rows into these typed
 * shapes — one naming convention across API and frontend, never mixed, and
 * never guessed via `Record<string, unknown>` casts.
 */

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
    stepAttemptId: row.step_attempt_id === null || row.step_attempt_id === undefined ? null : String(row.step_attempt_id),
    committedStepId: row.committed_step_id === null || row.committed_step_id === undefined ? null : String(row.committed_step_id),
    parentActivityId: row.parent_activity_id === null || row.parent_activity_id === undefined ? null : String(row.parent_activity_id),
    retryOfActivityId: row.retry_of_activity_id === null || row.retry_of_activity_id === undefined ? null : String(row.retry_of_activity_id),
    opportunityId: row.opportunity_id === null || row.opportunity_id === undefined ? null : String(row.opportunity_id),
    actorId: row.actor_id === null || row.actor_id === undefined ? null : String(row.actor_id),
    activityType: String(row.activity_type),
    triggerType: String(row.trigger_type),
    triggerRef: row.trigger_ref === null || row.trigger_ref === undefined ? null : String(row.trigger_ref),
    status: String(row.status),
    outcomeType: row.outcome_type === null || row.outcome_type === undefined ? null : String(row.outcome_type),
    outcomeRef: row.outcome_ref === null || row.outcome_ref === undefined ? null : String(row.outcome_ref),
    summary: row.summary === null || row.summary === undefined ? null : String(row.summary),
    startedStreamSeq: Number(row.started_stream_seq),
    endedStreamSeq: row.ended_stream_seq === null || row.ended_stream_seq === undefined ? null : Number(row.ended_stream_seq),
    startedAt: String(row.started_at),
    completedAt: row.completed_at === null || row.completed_at === undefined ? null : String(row.completed_at),
  };
}

export function attemptView(row: Record<string, unknown>): AttemptRecordView {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    retryOfAttemptId: row.retry_of_attempt_id === null || row.retry_of_attempt_id === undefined ? null : String(row.retry_of_attempt_id),
    intendedStepSeq: Number(row.intended_step_seq),
    phaseBefore: String(row.phase_before),
    resolutionType: String(row.resolution_type),
    status: String(row.status),
    workerOwner: String(row.worker_owner),
    workerEpoch: Number(row.worker_epoch),
    firstStreamSeq: Number(row.first_stream_seq),
    lastStreamSeq: row.last_stream_seq === null || row.last_stream_seq === undefined ? null : Number(row.last_stream_seq),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at === null || row.finished_at === undefined ? null : String(row.finished_at),
    stateBeforeHash: row.state_before_hash === null || row.state_before_hash === undefined ? null : String(row.state_before_hash),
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
    phaseBefore: row.phase_before === null || row.phase_before === undefined ? null : String(row.phase_before),
    phaseAfter: row.phase_after === null || row.phase_after === undefined ? null : String(row.phase_after),
    stateBeforeHash: row.state_before_hash === null || row.state_before_hash === undefined ? null : String(row.state_before_hash),
    stateAfterHash: row.state_after_hash === null || row.state_after_hash === undefined ? null : String(row.state_after_hash),
    effectsJson: row.effects_json === null || row.effects_json === undefined ? null : String(row.effects_json),
    attemptId: row.attempt_id === null || row.attempt_id === undefined ? null : String(row.attempt_id),
    firstStreamSeq: row.first_stream_seq === null || row.first_stream_seq === undefined ? null : Number(row.first_stream_seq),
    lastStreamSeq: row.last_stream_seq === null || row.last_stream_seq === undefined ? null : Number(row.last_stream_seq),
    createdAt: String(row.created_at),
    completedAt: String(row.completed_at),
  };
}

export function invocationView(row: Record<string, unknown>): InvocationRecordView {
  return {
    id: String(row.id),
    reason: String(row.reason),
    status: String(row.status),
    stepSeq: row.step_seq === null || row.step_seq === undefined ? null : Number(row.step_seq),
    payloadJson: row.payload_json === null || row.payload_json === undefined ? null : String(row.payload_json),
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
    summary: row.summary === null || row.summary === undefined ? null : String(row.summary),
    payloadJson: row.payload_json === null || row.payload_json === undefined ? null : String(row.payload_json),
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
