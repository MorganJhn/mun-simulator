/**
 * ActivityRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: activity-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import { now } from './database.js';
import type { Sqlite } from './repositories.js';

export class ActivityRepository {
  constructor(
    private readonly db: Sqlite,
  ) {
  }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

  insertActivity(id: string, runId: string, stepAttemptId: string, committedStepId: string | null, parentActivityId: string | null, retryOfActivityId: string | null, opportunityId: string | null, actorId: string | null, activityType: string, triggerType: string, triggerRef: string | null, status: string, outcomeType: string | null, outcomeRef: string | null, summary: string | null, startedStreamSeq: number, endedStreamSeq: number | null, startedAt: string, completedAt: string | null): void { this.db.prepare('INSERT INTO activities(id,run_id,step_attempt_id,committed_step_id,parent_activity_id,retry_of_activity_id,opportunity_id,actor_id,activity_type,trigger_type,trigger_ref,status,outcome_type,outcome_ref,summary,started_stream_seq,ended_stream_seq,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,runId,stepAttemptId,committedStepId,parentActivityId,retryOfActivityId,opportunityId,actorId,activityType,triggerType,triggerRef,status,outcomeType,outcomeRef,summary,startedStreamSeq,endedStreamSeq,startedAt,completedAt); }

  activityRow(runId: string, activityId: string): Record<string, unknown> | undefined { return this.db.prepare('SELECT * FROM activities WHERE run_id=? AND id=?').get(runId, activityId) as Record<string, unknown> | undefined; }

  activityExists(runId: string, activityId: string): boolean { return Boolean(this.db.prepare('SELECT 1 FROM activities WHERE run_id=? AND id=?').get(runId, activityId)); }

  openTraceNodes(activityId: string): Array<{ id: string; status: string }> { return this.db.prepare("SELECT id,status FROM activity_trace_nodes WHERE activity_id=? AND status IN ('pending','running')").all(activityId) as Array<{ id: string; status: string }>; }

  activityStatus(activityId: string): string | undefined { return (this.db.prepare('SELECT status FROM activities WHERE id=?').get(activityId) as { status: string } | undefined)?.status; }

  openActivities(attemptId: string, statuses: string[]): Array<{ id: string; activity_type: string; actor_id: string | null; trigger_type: string }> { return this.db.prepare(`SELECT id,activity_type,actor_id,trigger_type FROM activities WHERE step_attempt_id=? AND status IN (${statuses.map(() => '?').join(',')})`).all(attemptId, ...statuses) as Array<{ id: string; activity_type: string; actor_id: string | null; trigger_type: string }>; }

  cancelActivity(id: string, completedAt: string): void { this.db.prepare("UPDATE activities SET status='cancelled',completed_at=? WHERE id=?").run(completedAt, id); }

  failActivity(id: string, completedAt: string, summary: string): void { this.db.prepare("UPDATE activities SET status='failed',completed_at=?,outcome_type='failure',summary=? WHERE id=?").run(completedAt, summary, id); }

  rootNodeId(activityId: string): string | null { return (this.db.prepare('SELECT id FROM activity_trace_nodes WHERE activity_id=? AND parent_node_id IS NULL LIMIT 1').get(activityId) as { id: string } | undefined)?.id ?? null; }

  countActivitiesForStep(runId: string, stepId: string): number { return (this.db.prepare('SELECT COUNT(*) n FROM activities WHERE run_id=? AND committed_step_id=?').get(runId, stepId) as { n: number }).n; }

  attemptIdForCommittedStep(runId: string, stepId: string): string | undefined { return (this.db.prepare('SELECT step_attempt_id FROM activities WHERE run_id=? AND committed_step_id=? LIMIT 1').get(runId, stepId) as { step_attempt_id: string } | undefined)?.step_attempt_id; }

  activitiesForStep(runId: string, stepId: string): unknown[] { return this.db.prepare('SELECT * FROM activities WHERE run_id=? AND committed_step_id=? ORDER BY started_stream_seq,id').all(runId, stepId); }

  insertTraceNode(id: string, runId: string, activityId: string, parentNodeId: string | null, ordinal: number, nodeType: string, status: string, label: string, summary: string | null, inputRefJson: string | null, outputRefJson: string | null, metadataJson: string | null, startedAt: string, completedAt: string | null): void { this.db.prepare('INSERT INTO activity_trace_nodes(id,run_id,activity_id,parent_node_id,ordinal,revision,node_type,status,label,summary,input_ref_json,output_ref_json,metadata_json,started_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(activity_id, parent_node_id, ordinal) DO NOTHING').run(id,runId,activityId,parentNodeId,ordinal,1,nodeType,status,label,summary,inputRefJson,outputRefJson,metadataJson,startedAt,completedAt); }

  traceNodeById(nodeId: string): { activity_id: string; parent_node_id: string | null; node_type: string; revision: number; label: string } | undefined { return this.db.prepare('SELECT activity_id,parent_node_id,node_type,revision,label FROM activity_trace_nodes WHERE id=?').get(nodeId) as { activity_id: string; parent_node_id: string | null; node_type: string; revision: number; label: string } | undefined; }

  /** §39 reasoning stream: append one streamed thinking chunk to a reasoning
   * node's output ref (single-row read-modify-write; chunk appends are
   * sequential within one invocation). */
  appendReasoningChunk(nodeId: string, ordinal: number, content: string): void {
    this.db.transaction(() => {
      const row = this.db.prepare('SELECT output_ref_json FROM activity_trace_nodes WHERE id=?').get(nodeId) as { output_ref_json: string | null } | undefined;
      if (!row) return;
      const chunks = row.output_ref_json ? (JSON.parse(row.output_ref_json) as { chunks?: Array<{ ordinal: number; content: string }> }).chunks ?? [] : [];
      chunks.push({ ordinal, content });
      this.db.prepare('UPDATE activity_trace_nodes SET output_ref_json=? WHERE id=?').run(JSON.stringify({ chunks }), nodeId);
    })();
  }

  completeTraceNode(nodeId: string, status: string, completedAt: string, outputRefJson: string | null): void { this.db.prepare('UPDATE activity_trace_nodes SET status=?,revision=revision+1,completed_at=?,output_ref_json=? WHERE id=?').run(status, completedAt, outputRefJson, nodeId); }

  activityStatuses(activityIds: string[]): Array<{ id: string; status: string }> {
    if (activityIds.length === 0) return [];
    const placeholders = activityIds.map(() => '?').join(',');
    return this.db.prepare(`SELECT id,status FROM activities WHERE id IN (${placeholders})`).all(...activityIds) as Array<{ id: string; status: string }>;
  }

  abandonAttemptActivities(runId: string, attemptId: string): Array<{ id: string; activity_type: string; actor_id: string | null; trigger_type: string }> { const rows = this.openActivities(attemptId, ['scheduled', 'running', 'waiting']); this.db.prepare("UPDATE activities SET status='abandoned',completed_at=? WHERE run_id=? AND step_attempt_id=? AND status IN ('scheduled','running','waiting')").run(now(), runId, attemptId); return rows; }

  /** §2.4: open trace nodes of the attempt's activities are abandoned. */
  abandonAttemptTraceNodes(runId: string, attemptId: string): void { this.db.prepare("UPDATE activity_trace_nodes SET status='abandoned',completed_at=? WHERE run_id=? AND status NOT IN ('completed','failed','cancelled','abandoned') AND activity_id IN (SELECT id FROM activities WHERE run_id=? AND step_attempt_id=?)").run(now(), runId, runId, attemptId); }
}
