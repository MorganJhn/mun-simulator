/**
 * InvocationRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: invocation-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import type { Sqlite } from './repositories.js';

export class InvocationRepository {
  constructor(
    private readonly db: Sqlite,
  ) {
  }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

  upsertInvocation(id: string, runId: string, delegateId: string, reason: string, status: string, stepAttemptId: string | null, activityId: string | null, payloadJson: string, createdAt: string): void { this.db.prepare('INSERT INTO invocations(id,run_id,delegate_id,reason,status,step_attempt_id,activity_id,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(id,runId,delegateId,reason,status,stepAttemptId,activityId,payloadJson,createdAt); }

  setInvocationStatus(id: string, status: string): void { this.db.prepare('UPDATE invocations SET status=? WHERE id=?').run(status, id); }

  setInvocationPayload(id: string, payloadJson: string): void { this.db.prepare('UPDATE invocations SET payload_json=? WHERE id=?').run(payloadJson, id); }

  failInvocation(id: string): void { this.db.prepare("UPDATE invocations SET status='failed' WHERE id=?").run(id); }

  invocationById(runId: string, id: string): unknown { return this.db.prepare('SELECT id,reason,status,step_seq AS stepSeq,payload_json AS payloadJson,created_at AS createdAt FROM invocations WHERE id=? AND run_id=?').get(id, runId); }

  invocationByActivity(runId: string, activityId: string): unknown[] { return this.db.prepare('SELECT id,reason,status,step_seq AS stepSeq,payload_json AS payloadJson,created_at AS createdAt FROM invocations WHERE run_id=? AND activity_id=? ORDER BY created_at,id').all(runId, activityId); }

  listInvocations(runId: string): unknown[] { return this.db.prepare('SELECT id,run_id,delegate_id,reason,status,step_attempt_id,activity_id,step_seq,created_at FROM invocations WHERE run_id=? ORDER BY created_at').all(runId); }

  traceInvocations(runId: string): unknown[] { return this.db.prepare("SELECT id,delegate_id,reason,status,CASE WHEN status='committed' THEN 'committed' WHEN status='abandoned' THEN 'abandoned' ELSE 'staged' END AS stage,step_seq,json_object('opportunityId',json_extract(payload_json,'$.opportunityId'),'continuation',json_extract(payload_json,'$.continuation'),'promptTemplateVersion',json_extract(payload_json,'$.promptTemplateVersion'),'allowedToolNames',json_extract(payload_json,'$.allowedToolNames'),'messages',(SELECT json_group_array(json_object('content',substr(json_extract(value,'$.content'),instr(json_extract(value,'$.content'),'ACTIVITY_NUDGE'),8000))) FROM json_each(invocations.payload_json,'$.messages') WHERE json_type(value,'$.content')='text' AND json_extract(value,'$.content') LIKE '%ACTIVITY_NUDGE%')) AS payload_json,created_at FROM invocations WHERE run_id=? ORDER BY created_at,id").all(runId); }

  abandonAttemptInvocations(runId: string, attemptId: string): void { this.db.prepare("UPDATE invocations SET status='abandoned' WHERE run_id=? AND step_attempt_id=? AND status!='committed'").run(runId, attemptId); }

  saveProviderMessage(id: string, runId: string, sessionId: string | null, invocationId: string | null, messageOrder: number, role: string, content: string, payloadJson: string | null, rawRequest: string | null, rawResponse: string | null, stepAttemptId: string | null, activityId: string | null, recordState: 'staged' | 'committed' | 'abandoned', createdAt: string): void { this.db.prepare('INSERT INTO provider_messages(id,run_id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,raw_request_json,raw_response_json,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(id,runId,sessionId,invocationId,messageOrder,role,content,payloadJson,rawRequest,rawResponse,stepAttemptId,activityId,recordState,createdAt); }

  listProviderMessages(runId: string): unknown[] { return this.db.prepare('SELECT * FROM provider_messages WHERE run_id=? ORDER BY created_at,message_order').all(runId); }

  traceMessages(runId: string): unknown[] { return this.db.prepare(`SELECT id,session_id,invocation_id,message_order,role,normalized_content,normalized_payload_json,CASE WHEN substr(raw_request_json,1,1000) LIKE '%\"adapter\"%' OR substr(raw_request_json,1,1000) LIKE '%\"endpoint\"%' THEN CASE WHEN json_valid(raw_request_json) THEN json_object('adapter',json_extract(raw_request_json,'$.adapter'),'endpoint',json_extract(raw_request_json,'$.endpoint'),'model',json_extract(raw_request_json,'$.model'),'body',json_object('model',json_extract(raw_request_json,'$.body.model'))) ELSE NULL END ELSE NULL END AS raw_request_json,raw_response_json,created_at FROM provider_messages WHERE run_id=? ORDER BY created_at,message_order,id`).all(runId); }

  insertToolCall(id: string, runId: string, invocationId: string, providerCallId: string, name: string, argumentsJson: string, resultJson: string, status: string, idempotencyHash: string, stepAttemptId: string | null, activityId: string | null, recordState: 'staged' | 'committed' | 'abandoned', createdAt: string): void { this.db.prepare('INSERT INTO tool_calls(id,run_id,invocation_id,provider_call_id,name,arguments_json,result_json,status,idempotency_hash,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(invocation_id, provider_call_id) DO NOTHING').run(id,runId,invocationId,providerCallId,name,argumentsJson,resultJson,status,idempotencyHash,stepAttemptId,activityId,recordState,createdAt); }

  toolCallByProviderCallId(runId: string, providerCallId: string): unknown { return this.db.prepare('SELECT id,name,arguments_json AS argumentsJson,result_json AS resultJson,status,record_state AS recordState FROM tool_calls WHERE provider_call_id=? AND run_id=?').get(providerCallId, runId); }

  toolCallResult(runId: string, providerCallId: string): string | undefined { return (this.db.prepare('SELECT result_json FROM tool_calls WHERE run_id=? AND provider_call_id=? ORDER BY created_at DESC LIMIT 1').get(runId, providerCallId) as { result_json: string } | undefined)?.result_json; }

  updateToolCallResult(runId: string, providerCallId: string, resultJson: string, invocationId: string): void { this.db.prepare("UPDATE tool_calls SET result_json=?,status='completed' WHERE run_id=? AND provider_call_id=? AND invocation_id=?").run(resultJson, runId, providerCallId, invocationId); }

  toolCallInvocationId(runId: string, providerCallId: string): string | undefined { return (this.db.prepare('SELECT invocation_id FROM tool_calls WHERE run_id=? AND provider_call_id=? ORDER BY created_at DESC LIMIT 1').get(runId, providerCallId) as { invocation_id: string } | undefined)?.invocation_id; }

  listToolCalls(runId: string): unknown[] { return this.db.prepare('SELECT id,invocation_id AS invocationId,provider_call_id AS providerCallId,name,arguments_json AS argumentsJson,result_json AS resultJson,status,created_at AS createdAt FROM tool_calls WHERE run_id=? ORDER BY created_at,id').all(runId); }

  toolCallCount(runId: string, delegateId: string, name: string): number { return Number((this.db.prepare("SELECT COUNT(*) AS count FROM tool_calls t JOIN invocations i ON i.id=t.invocation_id WHERE t.run_id=? AND i.delegate_id=? AND t.name=? AND t.record_state!='abandoned'").get(runId, delegateId, name) as { count: number }).count); }

  traceToolCalls(runId: string): unknown[] { return this.db.prepare('SELECT id,invocation_id,provider_call_id,name,arguments_json,result_json,status,created_at FROM tool_calls WHERE run_id=? ORDER BY created_at,id').all(runId); }

  executedProviderCallIds(runId: string, sessionId: string): string[] { return (this.db.prepare("SELECT DISTINCT tool_calls.provider_call_id FROM tool_calls JOIN provider_messages ON provider_messages.invocation_id=tool_calls.invocation_id WHERE tool_calls.run_id=? AND provider_messages.session_id=? AND provider_messages.record_state='committed'").all(runId, sessionId) as Array<{ provider_call_id: string }>).map((row) => row.provider_call_id); }

  saveContextTelemetry(id: string, runId: string, delegateId: string, sessionId: string | null, invocationId: string, estimatedTokens: number, level: string, estimated: number, countMethod: string, stepAttemptId: string | null, activityId: string | null, recordState: 'staged' | 'committed' | 'abandoned', createdAt: string): void { this.db.prepare('INSERT INTO context_telemetry(id,run_id,delegate_id,session_id,invocation_id,estimated_tokens,level,estimated,count_method,step_attempt_id,activity_id,record_state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id, invocation_id) DO NOTHING').run(id,runId,delegateId,sessionId,invocationId,estimatedTokens,level,estimated,countMethod,stepAttemptId,activityId,recordState,createdAt); }

  contextByActivity(runId: string, activityId: string): unknown[] { return this.db.prepare('SELECT invocation_id AS invocationId,estimated_tokens AS estimatedTokens,level FROM context_telemetry WHERE run_id=? AND activity_id=? ORDER BY created_at,id').all(runId, activityId); }

  contextByInvocation(runId: string, invocationId: string): unknown { return this.db.prepare('SELECT invocation_id AS invocationId,estimated_tokens AS estimatedTokens,level FROM context_telemetry WHERE invocation_id=? AND run_id=? ORDER BY created_at,id LIMIT 1').get(invocationId, runId); }

  listContext(runId: string): unknown[] { return this.db.prepare("SELECT id,delegate_id AS delegateId,invocation_id AS invocationId,estimated_tokens AS estimatedTokens,level,estimated,count_method AS countMethod,created_at AS createdAt FROM context_telemetry WHERE run_id=? AND record_state='committed' ORDER BY created_at,id").all(runId); }

  traceContext(runId: string): unknown[] { return this.db.prepare("SELECT invocation_id,estimated_tokens,level,count_method FROM context_telemetry WHERE run_id=? AND record_state='committed'").all(runId); }
}
