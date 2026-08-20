/**
 * ControlRepository — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: control-repository.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { now } from './database.js';
import type { Sqlite } from './repositories.js';

export class ControlRepository {
  constructor(
    private readonly db: Sqlite,
  ) {
  }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

  acquireLease(runId: string, owner: string, ttlSeconds = 30): boolean { const expires=new Date(Date.now()+ttlSeconds*1000).toISOString(); return this.transaction(()=>{const current=this.db.prepare('SELECT owner,expires_at FROM command_leases WHERE run_id=?').get(runId) as {owner:string;expires_at:string}|undefined;if(current&&current.owner!==owner&&Date.parse(current.expires_at)>Date.now())return false;this.db.prepare('INSERT INTO command_leases(run_id,owner,expires_at) VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at').run(runId,owner,expires);return true;}); }

  releaseLease(runId: string, owner: string): void { this.db.prepare('DELETE FROM command_leases WHERE run_id=? AND owner=?').run(runId,owner); }

  /** Phase B (§11): atomic control-row gate for attempt activation.
   * §9.2: with an authority, additionally verify the worker owns the live
   * lease (owner+epoch+expiry) and no other attempt is active — a stale
   * worker is rejected before any provider work starts. */
  controlPermitsAttemptOpening(runId: string, expectRunning: boolean, authority?: { owner: string; epoch: number }): boolean {
    const row = this.db.prepare('SELECT desired_state,stop_requested,pause_after_step,worker_owner,worker_epoch,lease_expires_at,active_attempt_id FROM run_control WHERE run_id=?').get(runId) as { desired_state: string; stop_requested: number; pause_after_step: number; worker_owner: string | null; worker_epoch: number; lease_expires_at: string | null; active_attempt_id: string | null } | undefined;
    if (!row) return false;
    if (row.stop_requested !== 0 || row.pause_after_step !== 0) return false;
    if (expectRunning && row.desired_state !== 'running') return false;
    if (authority) {
      if (row.worker_owner !== authority.owner || row.worker_epoch !== authority.epoch) return false;
      if (!row.lease_expires_at || row.lease_expires_at <= now()) return false;
      if (row.active_attempt_id !== null) return false;
    }
    return true;
  }

  getCommand(commandId: string): unknown | undefined { const row=this.db.prepare("SELECT status,result_json FROM application_commands WHERE id=?").get(commandId) as {status:string;result_json:string|null}|undefined;return row?.status==='completed'&&row.result_json?JSON.parse(row.result_json):undefined; }

  /** §17: full idempotency record for replay/conflict decisions. */
  getCommandRecord(commandId: string): { runId: string; type: string; requestHash: string; status: 'accepted' | 'running' | 'completed' | 'failed'; resultJson: string | null; failureJson: string | null } | undefined {
    const row = this.db.prepare('SELECT run_id AS runId,type,request_hash AS requestHash,status,result_json AS resultJson,failure_json AS failureJson FROM application_commands WHERE id=?').get(commandId) as { runId: string; type: string; requestHash: string; status: string; resultJson: string | null; failureJson: string | null } | undefined;
    if (!row) return undefined;
    return { runId: row.runId, type: row.type, requestHash: row.requestHash, status: (row.status === 'running' ? 'running' : row.status === 'failed' ? 'failed' : row.status === 'completed' ? 'completed' : 'accepted'), resultJson: row.resultJson, failureJson: row.failureJson };
  }

  /** §17: record the structured failure of a command so repeats replay it. */
  failCommand(commandId: string, failure: unknown): void { this.db.prepare("UPDATE application_commands SET status='failed',failure_json=?,completed_at=? WHERE id=?").run(JSON.stringify(failure), now(), commandId); }

  startCommand(commandId: string, runId: string, type: string, request: unknown): void { this.db.prepare('INSERT INTO application_commands(id,run_id,type,request_hash,status,result_json,created_at,completed_at) VALUES(?,?,?,?,?,?,?,NULL)').run(commandId,runId,type,sha256Canonical(request),'running',null,now()); }

  completeCommand(commandId: string, result: unknown): void { this.db.prepare("UPDATE application_commands SET status='completed',result_json=?,completed_at=? WHERE id=?").run(JSON.stringify(result),now(),commandId); }

  providerProbe(providerId:string,model:string,configHash:string):Record<string,unknown>|undefined{const row=this.db.prepare('SELECT capability_json FROM provider_capability_probes WHERE provider_id=? AND model=? AND config_hash=?').get(providerId,model,configHash) as {capability_json:string}|undefined;if(!row)return undefined;try{const capability=JSON.parse(row.capability_json);return capability&&typeof capability==='object'&&!Array.isArray(capability)?capability as Record<string,unknown>:undefined;}catch{return undefined;}}

  listProviderProbes(): unknown[] { return this.db.prepare('SELECT id,provider_id AS providerId,model,config_hash AS configHash,endpoint_origin AS endpointOrigin,capability_json AS capabilityJson,raw_json AS rawJson,created_at AS createdAt FROM provider_capability_probes ORDER BY created_at,id').all(); }

  saveProviderProbe(id: string, providerId: string, model: string, configHash: string, endpointOrigin: string, capabilityJson: string, createdAt: string): void { this.db.prepare('INSERT OR REPLACE INTO provider_capability_probes(id,provider_id,model,config_hash,endpoint_origin,capability_json,raw_json,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id,providerId,model,configHash,endpointOrigin,capabilityJson,capabilityJson,createdAt); }

  /** §settings (migration 053): generic key/value rows backing every
   * registered SettingManifest — §13: settings_store is the ONE settings
   * backend (the dedicated credential tables and routes are retired).
   * Values are server-held; secret rows are never read by any route. */
  setting(settingId: string): { value: string; updatedAt: string } | undefined {
    const row = this.db.prepare('SELECT value, updated_at AS updatedAt FROM settings_store WHERE setting_id=?').get(settingId) as { value: string; updatedAt: string } | undefined;
    return row ?? undefined;
  }

  setSetting(settingId: string, value: string, nowIso: string): void {
    this.db.prepare(`INSERT INTO settings_store(setting_id,value,created_at,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(setting_id) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(settingId, value, nowIso, nowIso);
  }

  clearSetting(settingId: string): void {
    this.db.prepare('DELETE FROM settings_store WHERE setting_id=?').run(settingId);
  }

  listSettingsByPrefix(prefix: string): Array<{ settingId: string; value: string }> {
    return this.db.prepare('SELECT setting_id AS settingId, value FROM settings_store WHERE setting_id LIKE ? ORDER BY setting_id').all(`${prefix}%`) as Array<{ settingId: string; value: string }>;
  }

  controlRevision(runId: string): number | undefined {
    return (this.db.prepare('SELECT control_revision FROM run_control WHERE run_id=?').get(runId) as { control_revision: number } | undefined)?.control_revision;
  }

  setActiveAttempt(runId: string, attemptId: string, workerOwner: string): void { this.db.prepare('UPDATE run_control SET active_attempt_id=? WHERE run_id=? AND worker_owner=?').run(attemptId, runId, workerOwner); }

  clearActiveAttempt(runId: string, attemptId: string): void { this.db.prepare('UPDATE run_control SET active_attempt_id=NULL WHERE run_id=? AND active_attempt_id=?').run(runId, attemptId); }

  /** §18/Phase 8: staged recovery PRESERVES records — mark them abandoned, never delete. */
  abandonStaged(runId: string): void { this.transaction(()=>{const staged=this.db.prepare("SELECT id FROM invocations WHERE run_id=? AND status NOT IN ('committed','abandoned')").all(runId) as {id:string}[];for(const item of staged)this.db.prepare("UPDATE tool_calls SET record_state='abandoned' WHERE invocation_id=?").run(item.id);this.db.prepare("UPDATE invocations SET status='abandoned' WHERE run_id=? AND status NOT IN ('committed','abandoned')").run(runId);this.db.prepare("UPDATE provider_messages SET record_state='abandoned' WHERE run_id=? AND record_state='staged'").run(runId);this.db.prepare("UPDATE context_telemetry SET record_state='abandoned' WHERE run_id=? AND record_state='staged'").run(runId);this.db.prepare("UPDATE committee_document_operations SET status='abandoned',record_state='abandoned' WHERE run_id=? AND record_state='staged'").run(runId);this.db.prepare("UPDATE source_accesses SET record_state='abandoned' WHERE run_id=? AND record_state='staged'").run(runId);}); }

  /** §18: preserve the staged transport records of one abandoned attempt (mark, never delete).
   * §13 Workstream J: an abandoned attempt must not leave preparation
   * scheduler state looking live — 'working' statuses return to their
   * pre-round values, and operator interventions consumed by the dead
   * attempt are restored to 'queued' (restore availability per §13.2).
   * The restore is preparation-scoped: interventions consumed by a
   * COMMITTED round stay consumed (they were delivered), and a
   * conference-phase abandon must not resurrect them. */
  abandonAttemptRecords(runId: string, attemptId: string): void { this.transaction(()=>{
    this.db.prepare("UPDATE provider_messages SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);
    this.db.prepare("UPDATE context_telemetry SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);
    this.db.prepare("UPDATE tool_calls SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);
    this.db.prepare("UPDATE committee_document_operations SET status='abandoned',record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);
    this.db.prepare("UPDATE source_accesses SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);
    // §13.1/§13.2: one attempt per run is an invariant (worker lease), so a
    // preparation-phase abandon owns every 'working' status and every
    // consumed intervention on the run.
    // ponytail: if parallel per-delegate attempts ever exist, tag
    // interventions with the attempt id and scope the restore to it.
    const phase = (this.db.prepare('SELECT phase FROM runs WHERE id=?').get(runId) as { phase?: string } | undefined)?.phase;
    if (phase === 'preparation') {
      this.db.prepare("UPDATE preparation_delegate_states SET status='not_started',current_task=NULL,paused=0,updated_at=? WHERE run_id=? AND status='working'").run(now(), runId);
      this.db.prepare("UPDATE preparation_task_states SET status='pending',updated_at=? WHERE run_id=? AND status='working'").run(now(), runId);
      this.db.prepare("UPDATE preparation_interventions SET status='queued',consumed_at=NULL WHERE run_id=? AND status='consumed'").run(runId);
    }
  }); }
}
