import type { Database } from 'better-sqlite3';

export class GslRepository {
  constructor(private db: Database) {}
  createQueue(runId: string, instanceId: string, stepId: string | null): string {
    const id = `gsl_${runId}_${instanceId}_${Date.now()}`;
    this.db.prepare("INSERT INTO gsl_queues(id, run_id, scheduled_session_instance_id, status, opened_step_id, created_at) VALUES(?,?,?,?,?,?)").run(id, runId, instanceId, 'open', stepId, new Date().toISOString());
    return id;
  }
  request(queueId: string, delegateId: string, stepId: string): string {
    const id = `gsle_${queueId}_${delegateId}`;
    this.db.prepare("INSERT INTO gsl_entries(id, queue_id, delegate_id, status, requested_step_id, created_at) VALUES(?,?,?,?,?,?)").run(id, queueId, delegateId, 'pending', stepId, new Date().toISOString());
    return id;
  }
  approve(entryId: string, position: number, stepId: string): void {
    this.db.prepare("UPDATE gsl_entries SET status='approved', position=?, approved_step_id=? WHERE id=?").run(position, stepId, entryId);
  }
  setSpoken(entryId: string, stepId: string): void {
    this.db.prepare("UPDATE gsl_entries SET status='spoken', spoken_step_id=? WHERE id=?").run(stepId, entryId);
  }
  getQueue(runId: string, instanceId: string) {
    return this.db.prepare("SELECT * FROM gsl_queues WHERE run_id=? AND scheduled_session_instance_id=?").get(runId, instanceId) as unknown as { id: string; run_id: string; scheduled_session_instance_id: string; status: string } | undefined;
  }
  getQueueById(queueId: string) {
    return this.db.prepare("SELECT * FROM gsl_queues WHERE id=?").get(queueId) as unknown as { id: string; run_id: string; scheduled_session_instance_id: string; status: string } | undefined;
  }
  removeEntry(queueId: string, delegateId: string): void {
    this.db.prepare("UPDATE gsl_entries SET status='removed' WHERE queue_id=? AND delegate_id=?").run(queueId, delegateId);
  }
  closeQueue(queueId: string): void {
    this.db.prepare("UPDATE gsl_queues SET status='closed' WHERE id=?").run(queueId);
  }
  listEntries(queueId: string) {
    return this.db.prepare("SELECT * FROM gsl_entries WHERE queue_id=? ORDER BY position IS NULL, position ASC, created_at ASC").all(queueId) as unknown as Array<{ id: string; queue_id: string; delegate_id: string; status: string; position: number | null }>;
  }
}
