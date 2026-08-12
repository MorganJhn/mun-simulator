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

export interface CreateReservationLease {
  commandId: string;
  requestHash: string;
  holderToken: string;
  generation: number;
  leaseExpiresAt: string;
}

export interface CreateRequestRecord {
  requestHash: string;
  status: 'reserved' | 'completed' | 'failed';
  result: unknown | null;
  failure: unknown | null;
  leaseExpiresAt: string | null;
  holderToken: string | null;
  generation: number;
}

export class ControlRepository {
  constructor(
    private readonly db: Sqlite,
  ) {
  }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

  acquireLease(runId: string, owner: string, ttlSeconds = 30): boolean { const expires=new Date(Date.now()+ttlSeconds*1000).toISOString(); return this.transaction(()=>{const current=this.db.prepare('SELECT owner,expires_at FROM command_leases WHERE run_id=?').get(runId) as {owner:string;expires_at:string}|undefined;if(current&&current.owner!==owner&&Date.parse(current.expires_at)>Date.now())return false;this.db.prepare('INSERT INTO command_leases(run_id,owner,expires_at) VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at').run(runId,owner,expires);return true;}); }

  releaseLease(runId: string, owner: string): void { this.db.prepare('DELETE FROM command_leases WHERE run_id=? AND owner=?').run(runId,owner); }

  /** Phase B (§11): atomic control-row gate for attempt activation. */
  controlPermitsAttemptOpening(runId: string, expectRunning: boolean): boolean {
    const row = this.db.prepare('SELECT desired_state,stop_requested,pause_after_step FROM run_control WHERE run_id=?').get(runId) as { desired_state: string; stop_requested: number; pause_after_step: number } | undefined;
    if (!row) return false;
    if (row.stop_requested !== 0 || row.pause_after_step !== 0) return false;
    if (expectRunning && row.desired_state !== 'running') return false;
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

  /** §corrective F0: a fenced create-run reservation lease. The holder
   * token is random per acquisition; the generation increases on takeover.
   * Every mutation is a CAS keyed on (holder_token, lease_generation). */
  getCreateRequest(commandId: string): CreateRequestRecord | undefined {
    const row = this.db.prepare('SELECT request_hash,status,result_json,failure_json,lease_expires_at,holder_token,lease_generation FROM create_run_requests WHERE id=?').get(commandId) as { request_hash: string; status: 'reserved' | 'completed' | 'failed'; result_json: string | null; failure_json: string | null; lease_expires_at: string | null; holder_token: string | null; lease_generation: number } | undefined;
    if (!row) return undefined;
    return { requestHash: row.request_hash, status: row.status, result: row.result_json === null ? null : JSON.parse(row.result_json), failure: row.failure_json === null ? null : JSON.parse(row.failure_json), leaseExpiresAt: row.lease_expires_at, holderToken: row.holder_token, generation: row.lease_generation };
  }

  /** §corrective F0: initial reservation. Returns the caller's lease when the
   * INSERT wins (changes === 1); otherwise the existing durable record. */
  reserveCreateRequest(commandId: string, requestHash: string, holderToken: string, nowIso: string, ttlMs: number): { acquired: true; lease: CreateReservationLease } | { acquired: false; record: CreateRequestRecord } {
    const expires = new Date(Date.parse(nowIso) + ttlMs).toISOString();
    const changes = this.db.prepare('INSERT OR IGNORE INTO create_run_requests(id,request_hash,result_json,created_at,status,lease_expires_at,holder_token,lease_generation) VALUES(?,?,NULL,?,?,?,?,0)').run(commandId, requestHash, nowIso, 'reserved', expires, holderToken).changes;
    if (changes > 0) return { acquired: true, lease: { commandId, requestHash, holderToken, generation: 0, leaseExpiresAt: expires } };
    return { acquired: false, record: this.getCreateRequest(commandId)! };
  }

  /** §corrective F0: CAS takeover of an expired reservation. The observed
   * (holder_token, generation) must match the row AND the lease must already
   * be expired; the generation bumps on success. Returns null when the
   * takeover lost the race (someone else owns it now). */
  takeOverExpiredCreateRequest(commandId: string, requestHash: string, observedHolderToken: string | null, observedGeneration: number, newHolderToken: string, nowIso: string, ttlMs: number): CreateReservationLease | null {
    const expires = new Date(Date.parse(nowIso) + ttlMs).toISOString();
    const changes = this.db.prepare("UPDATE create_run_requests SET holder_token=?,lease_generation=lease_generation+1,lease_expires_at=? WHERE id=? AND request_hash=? AND status='reserved' AND holder_token IS ? AND lease_generation=? AND lease_expires_at IS NOT NULL AND lease_expires_at<=?").run(newHolderToken, expires, commandId, requestHash, observedHolderToken, observedGeneration, nowIso).changes;
    if (changes !== 1) return null;
    const record = this.getCreateRequest(commandId)!;
    return { commandId, requestHash, holderToken: record.holderToken!, generation: record.generation, leaseExpiresAt: record.leaseExpiresAt! };
  }

  /** §corrective F0: CAS completion. Only the current holder may terminalize
   * the reservation; a stale holder gets false and must not publish a result. */
  completeCreateRequest(lease: CreateReservationLease, result: unknown): boolean {
    return this.db.prepare("UPDATE create_run_requests SET status='completed',result_json=?,completed_at=?,lease_expires_at=NULL WHERE id=? AND status='reserved' AND holder_token IS ? AND lease_generation=?").run(JSON.stringify(result), now(), lease.commandId, lease.holderToken, lease.generation).changes > 0;
  }

  /** §corrective F0: CAS failure recording. Only the current holder may mark
   * the reservation failed; a stale holder gets false and its failure is
   * discarded (the new holder owns the outcome). */
  failCreateRequest(lease: CreateReservationLease, failure: unknown): boolean {
    return this.db.prepare("UPDATE create_run_requests SET status='failed',failure_json=?,completed_at=?,lease_expires_at=NULL WHERE id=? AND status='reserved' AND holder_token IS ? AND lease_generation=?").run(JSON.stringify(failure), now(), lease.commandId, lease.holderToken, lease.generation).changes > 0;
  }

  /** §corrective F0: fenced lease renewal. Returns the renewed lease (same
   * token/generation, later expiry) or null when the holder was fenced. */
  renewCreateRequestLease(lease: CreateReservationLease, nowIso: string, ttlMs: number): CreateReservationLease | null {
    const expires = new Date(Date.parse(nowIso) + ttlMs).toISOString();
    const changes = this.db.prepare("UPDATE create_run_requests SET lease_expires_at=? WHERE id=? AND status='reserved' AND holder_token IS ? AND lease_generation=?").run(expires, lease.commandId, lease.holderToken, lease.generation).changes;
    if (changes !== 1) return null;
    return { ...lease, leaseExpiresAt: expires };
  }

  saveCreateRequest(commandId:string,requestHash:string,result:unknown):void{this.db.prepare('INSERT INTO create_run_requests(id,request_hash,result_json,created_at) VALUES(?,?,?,?)').run(commandId,requestHash,JSON.stringify(result),now());}

  providerProbe(providerId:string,model:string,configHash:string):Record<string,unknown>|undefined{const row=this.db.prepare('SELECT capability_json FROM provider_capability_probes WHERE provider_id=? AND model=? AND config_hash=?').get(providerId,model,configHash) as {capability_json:string}|undefined;if(!row)return undefined;try{const capability=JSON.parse(row.capability_json);return capability&&typeof capability==='object'&&!Array.isArray(capability)?capability as Record<string,unknown>:undefined;}catch{return undefined;}}

  listProviderProbes(): unknown[] { return this.db.prepare('SELECT id,provider_id AS providerId,model,config_hash AS configHash,endpoint_origin AS endpointOrigin,capability_json AS capabilityJson,raw_json AS rawJson,created_at AS createdAt FROM provider_capability_probes ORDER BY created_at,id').all(); }

  saveProviderProbe(id: string, providerId: string, model: string, configHash: string, endpointOrigin: string, capabilityJson: string, createdAt: string): void { this.db.prepare('INSERT OR REPLACE INTO provider_capability_probes(id,provider_id,model,config_hash,endpoint_origin,capability_json,raw_json,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id,providerId,model,configHash,endpointOrigin,capabilityJson,capabilityJson,createdAt); }

  /** §settings credential (migration 051): the operator-configured
   * server-held provider secret. The application layer consults the
   * environment first and this store as the restart-safe fallback. */
  providerCredential(providerId: string): { apiKey: string; updatedAt: string } | undefined {
    const row = this.db.prepare('SELECT api_key AS apiKey, updated_at AS updatedAt FROM provider_credentials WHERE provider_id=?').get(providerId) as { apiKey: string; updatedAt: string } | undefined;
    return row ?? undefined;
  }

  saveProviderCredential(providerId: string, apiKey: string, nowIso: string): void {
    this.db.prepare(`INSERT INTO provider_credentials(provider_id,api_key,created_at,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(provider_id) DO UPDATE SET api_key=excluded.api_key, updated_at=excluded.updated_at`).run(providerId, apiKey, nowIso, nowIso);
  }

  clearProviderCredential(providerId: string): void {
    this.db.prepare('DELETE FROM provider_credentials WHERE provider_id=?').run(providerId);
  }

  /** §settings (migration 053): generic key/value rows backing every
   * registered SettingManifest whose id is not bound to a specialized
   * backend. Values are server-held; secret rows are never read by any
   * route. */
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

  /** §web-search credential (migration 052): operator-configured
   * server-held web-search provider secret. Consulted after the matching
   * environment variable; the application layer owns that precedence. */
  webSearchCredential(providerId: string): { apiKey: string; updatedAt: string } | undefined {
    const row = this.db.prepare('SELECT api_key AS apiKey, updated_at AS updatedAt FROM web_search_credentials WHERE provider_id=?').get(providerId) as { apiKey: string; updatedAt: string } | undefined;
    return row ?? undefined;
  }

  saveWebSearchCredential(providerId: string, apiKey: string, nowIso: string): void {
    this.db.prepare(`INSERT INTO web_search_credentials(provider_id,api_key,created_at,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(provider_id) DO UPDATE SET api_key=excluded.api_key, updated_at=excluded.updated_at`).run(providerId, apiKey, nowIso, nowIso);
  }

  clearWebSearchCredential(providerId: string): void {
    this.db.prepare('DELETE FROM web_search_credentials WHERE provider_id=?').run(providerId);
  }

  controlRevision(runId: string): number | undefined {
    return (this.db.prepare('SELECT control_revision FROM run_control WHERE run_id=?').get(runId) as { control_revision: number } | undefined)?.control_revision;
  }

  setActiveAttempt(runId: string, attemptId: string, workerOwner: string): void { this.db.prepare('UPDATE run_control SET active_attempt_id=? WHERE run_id=? AND worker_owner=?').run(attemptId, runId, workerOwner); }

  clearActiveAttempt(runId: string, attemptId: string): void { this.db.prepare('UPDATE run_control SET active_attempt_id=NULL WHERE run_id=? AND active_attempt_id=?').run(runId, attemptId); }

  /** §18/Phase 8: staged recovery PRESERVES records — mark them abandoned, never delete. */
  abandonStaged(runId: string): void { this.transaction(()=>{const staged=this.db.prepare("SELECT id FROM invocations WHERE run_id=? AND status NOT IN ('committed','abandoned')").all(runId) as {id:string}[];for(const item of staged)this.db.prepare("UPDATE tool_calls SET record_state='abandoned' WHERE invocation_id=?").run(item.id);this.db.prepare("UPDATE invocations SET status='abandoned' WHERE run_id=? AND status NOT IN ('committed','abandoned')").run(runId);this.db.prepare("UPDATE provider_messages SET record_state='abandoned' WHERE run_id=? AND record_state='staged'").run(runId);this.db.prepare("UPDATE context_telemetry SET record_state='abandoned' WHERE run_id=? AND record_state='staged'").run(runId);this.db.prepare("UPDATE committee_document_operations SET status='abandoned',record_state='abandoned' WHERE run_id=? AND record_state='staged'").run(runId);this.db.prepare("UPDATE source_accesses SET record_state='abandoned' WHERE run_id=? AND record_state='staged'").run(runId);}); }

  /** §18: preserve the staged transport records of one abandoned attempt (mark, never delete). */
  abandonAttemptRecords(runId: string, attemptId: string): void { this.transaction(()=>{this.db.prepare("UPDATE provider_messages SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);this.db.prepare("UPDATE context_telemetry SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);this.db.prepare("UPDATE tool_calls SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);this.db.prepare("UPDATE committee_document_operations SET status='abandoned',record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);this.db.prepare("UPDATE source_accesses SET record_state='abandoned' WHERE run_id=? AND step_attempt_id=? AND record_state='staged'").run(runId,attemptId);}); }
}
