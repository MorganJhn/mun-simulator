import type { Database } from 'better-sqlite3';

export class RollCallRepository {
  constructor(private db: Database) {}
  createSession(runId: string, instanceId: string | null, openedStepId: string | null): string {
    const id = `rc_${runId}_${Date.now()}`;
    this.db.prepare("INSERT INTO roll_call_sessions(id, run_id, scheduled_session_instance_id, status, opened_step_id, created_at) VALUES(?,?,?,?,?,?)").run(id, runId, instanceId, 'open', openedStepId, new Date().toISOString());
    return id;
  }
  addResponse(sessionId: string, delegateId: string, typeId: string, stepId: string): void {
    const id = `rcr_${sessionId}_${delegateId}`;
    this.db.prepare("INSERT INTO roll_call_responses(id, roll_call_session_id, delegate_id, attendance_type_id, status, submitted_step_id, created_at) VALUES(?,?,?,?,?,?,?)").run(id, sessionId, delegateId, typeId, 'submitted', stepId, new Date().toISOString());
  }
  listResponses(sessionId: string) { return this.db.prepare("SELECT * FROM roll_call_responses WHERE roll_call_session_id=?").all(sessionId) as unknown as Array<{ id: string; roll_call_session_id: string; delegate_id: string; attendance_type_id: string }>; }
  getOpenForRun(runId: string, instanceId: string | null) { return this.db.prepare("SELECT * FROM roll_call_sessions WHERE run_id=? AND (scheduled_session_instance_id IS ? OR scheduled_session_instance_id=?) AND status='open'").get(runId, instanceId, instanceId) as unknown as { id: string; run_id: string; scheduled_session_instance_id: string | null; status: string } | undefined; }
  latestSession(runId: string, instanceId: string | null) { return this.db.prepare("SELECT * FROM roll_call_sessions WHERE run_id=? AND (scheduled_session_instance_id IS ? OR scheduled_session_instance_id=?) ORDER BY created_at DESC LIMIT 1").get(runId, instanceId, instanceId) as unknown as { id: string; run_id: string; scheduled_session_instance_id: string | null; status: string; created_at: string; closed_at: string | null } | undefined; }
  hasAnySession(runId: string, instanceId: string | null): boolean { return this.db.prepare("SELECT status FROM roll_call_sessions WHERE run_id=? AND (scheduled_session_instance_id IS ? OR scheduled_session_instance_id=?) LIMIT 1").get(runId, instanceId, instanceId) !== undefined; }
  latestAttendanceTypeId(delegateId: string, runId: string): string | undefined { return (this.db.prepare("SELECT r.attendance_type_id FROM roll_call_responses r JOIN roll_call_sessions s ON s.id=r.roll_call_session_id WHERE r.delegate_id=? AND s.run_id=? ORDER BY r.created_at DESC LIMIT 1").get(delegateId, runId) as unknown as { attendance_type_id: string } | undefined)?.attendance_type_id; }
  closeSession(sessionId: string, stepId: string) { this.db.prepare("UPDATE roll_call_sessions SET status='closed', closed_step_id=?, closed_at=? WHERE id=?").run(stepId, new Date().toISOString(), sessionId); }
}
