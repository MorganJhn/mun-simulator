/**
 * IntegrityVerifier — methods moved verbatim from HarnessDatabase
 * (persistence decomposition §13). Table group: integrity-verifier.
 *
 * Kept byte-compatible with the original method bodies; only the
 * receiver changed (`this.db` stays the raw better-sqlite3 connection).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { sha256Canonical } from '../../domain/src/canonical-json.js';
import { Xoshiro128StarStar } from '../../domain/src/prng.js';
import { relative, resolve } from 'node:path';
import type { Sqlite } from './repositories.js';
import { IDENTITY_NAMESPACES, type IdentityNamespace } from './identity-repository.js';
import { visibleLineageOf, visibleLineagePredicate } from './visible-lineage.js';

export class IntegrityVerifier {
  constructor(
    private readonly db: Sqlite,
  ) {
  }
  transaction<T>(work: () => T): T { return this.db.transaction(work)(); }

  integrity(runId: string, exportRoot?:string): { ok: boolean; checks: Record<string, boolean> } { const fk = this.db.prepare('PRAGMA foreign_key_check').all().length === 0; const quick = (this.db.prepare('PRAGMA quick_check').get() as Record<string,string>).quick_check === 'ok'; const steps = this.db.prepare('SELECT step_seq FROM resolution_steps WHERE run_id=? ORDER BY step_seq').all(runId) as {step_seq:number}[]; const events=this.db.prepare('SELECT event_seq,public_seq,step_id FROM trace_events WHERE run_id=? ORDER BY event_seq').all(runId) as {event_seq:number;public_seq:number|null;step_id:string}[]; const continuousSteps = steps.every((row,index) => row.step_seq===index+1); const continuousEvents=events.every((row,index)=>row.event_seq===index+1); const publicEvents=events.filter((row)=>row.public_seq!==null); const continuousPublic=publicEvents.every((row,index)=>row.public_seq===index+1); const committed=this.db.prepare("SELECT COUNT(*) AS n FROM trace_events LEFT JOIN resolution_steps ON resolution_steps.id=trace_events.step_id WHERE trace_events.run_id=? AND (resolution_steps.status IS NULL OR resolution_steps.status!='committed')").get(runId) as {n:number}; const maxPublic=(publicEvents.at(-1)?.public_seq??0); const cursor=this.db.prepare("SELECT COUNT(*) AS n FROM agent_sessions WHERE run_id=? AND event_cursor>? ").get(runId,maxPublic) as {n:number}; const snapshots=this.db.prepare('SELECT id,state_json,hash FROM timeline_snapshots WHERE run_id=?').all(runId) as Array<{id:string;state_json:string;hash:string}>;const snapshotHashes=snapshots.every((snapshot)=>sha256Canonical(JSON.parse(snapshot.state_json))===snapshot.hash);const sources=this.db.prepare('SELECT source_documents.text,source_documents.hash FROM source_documents JOIN runs ON runs.scenario_snapshot_id=source_documents.scenario_snapshot_id WHERE runs.id=?').all(runId) as Array<{text:string;hash:string}>;const sourceHashes=sources.every((source)=>createHash('sha256').update(source.text).digest('hex')===source.hash);const memory=this.db.prepare("SELECT content,hash FROM research_revisions WHERE run_id=? UNION ALL SELECT content,hash FROM notebook_revisions WHERE run_id=?").all(runId,runId) as Array<{content:string;hash:string}>;const memoryRevisionHashes=memory.every((row)=>createHash('sha256').update(row.content).digest('hex')===row.hash);const exports=this.db.prepare('SELECT path,content_hash FROM exports WHERE run_id=?').all(runId) as Array<{path:string;content_hash:string}>;const exportHashes=exportRoot===undefined?exports.every((row)=>/^[a-f0-9]{64}$/.test(row.content_hash)):this.verifyExportHashes(runId,exports,exportRoot);const committedAttempts=this.db.prepare("SELECT id FROM step_attempts WHERE run_id=? AND status='committed'").all(runId) as Array<{id:string}>;
    // §19: committed session history must be balanced by construction — any
    // materialization repair (history_repairs>0) is legacy malformed
    // history or an impossible committed invariant violation, and the
    // operator must see it instead of it being silently hidden.
    const historyRepairs=(this.db.prepare('SELECT COUNT(*) AS n FROM agent_session_history_repairs hr JOIN agent_sessions s ON s.id=hr.session_id WHERE s.run_id=?').get(runId) as {n:number}).n;
    const sessionHistoryNeedsNoRepair = historyRepairs === 0;
    // §7.5: a committed attempt contains no non-terminal activity.
    const committedAttemptsHaveOnlyTerminalActivities=committedAttempts.every((attempt)=>{const open=this.db.prepare("SELECT COUNT(*) AS n FROM activities WHERE step_attempt_id=? AND status IN ('scheduled','running','waiting')").get(attempt.id) as {n:number};return open.n===0;});
    const noCommittedAttemptHasScheduledActivities=committedAttempts.every((attempt)=>{const open=this.db.prepare("SELECT COUNT(*) AS n FROM activities WHERE step_attempt_id=? AND status='scheduled'").get(attempt.id) as {n:number};return open.n===0;});
    // §7.5: activity types match the resolution purpose (compaction is never prepare_motion).
    const activityTypeMatchesResolutionPurpose=committedAttempts.every((attempt)=>{const attemptRow=this.db.prepare('SELECT resolution_type FROM step_attempts WHERE id=?').get(attempt.id) as {resolution_type:string}|undefined;if(!attemptRow)return false;const types=this.db.prepare('SELECT DISTINCT activity_type AS type FROM activities WHERE step_attempt_id=?').all(attempt.id) as Array<{type:string}>;if(attemptRow.resolution_type==='compaction')return types.length>0&&types.every((row)=>row.type==='compact_delegate_session');return types.every((row)=>row.type!=='compact_delegate_session');});
    // §15.3: a complete bootstrap leaves none of these missing (detects legacy
    // incomplete runs and any future partial bootstrap).
    const hasScenarioSnapshot = this.db.prepare('SELECT COUNT(*) AS n FROM scenario_snapshots WHERE id=(SELECT scenario_snapshot_id FROM runs WHERE id=?)').get(runId) as { n: number };
    const hasControlRow = this.db.prepare('SELECT COUNT(*) AS n FROM run_control WHERE run_id=?').get(runId) as { n: number };
    const hasStreamSequence = this.db.prepare('SELECT COUNT(*) AS n FROM run_stream_sequences WHERE run_id=?').get(runId) as { n: number };
    const hasInitialSnapshot = this.db.prepare('SELECT COUNT(*) AS n FROM timeline_snapshots WHERE run_id=? AND branch_step_seq=0').get(runId) as { n: number };
    const rosterSizeRow = this.db.prepare("SELECT json_extract(config_json,'$.rosterSize') AS n FROM runs WHERE id=?").get(runId) as { n: number } | undefined;
    const delegateCount = (this.db.prepare('SELECT COUNT(*) AS n FROM run_delegates WHERE run_id=?').get(runId) as { n: number }).n;
    const hasAllDelegates = delegateCount === (rosterSizeRow?.n ?? -1);
    const hasPreparationSessions = this.db.prepare("SELECT COUNT(*) AS n FROM agent_sessions WHERE run_id=? AND phase='preparation'").get(runId) as { n: number };
    const missingChunks = this.db.prepare('SELECT COUNT(*) AS n FROM source_chunks c JOIN source_documents d ON d.id=c.source_document_id JOIN runs r ON r.scenario_snapshot_id=d.scenario_snapshot_id LEFT JOIN source_chunks_fts f ON f.chunk_id=c.id WHERE r.id=? AND f.chunk_id IS NULL').get(runId) as { n: number };
    const runSourcesCompleteRow = this.db.prepare('SELECT COUNT(*) AS n FROM source_documents WHERE scenario_snapshot_id=(SELECT scenario_snapshot_id FROM runs WHERE id=?)').get(runId) as { n: number };
    const runSourcesComplete = runSourcesCompleteRow.n > 0 && missingChunks.n === 0;
    // §22: fencing/control consistency. activeAttemptMatchesControl: the
    // control row's active attempt must exist and belong to the run.
    const runStatusRow = this.db.prepare('SELECT status FROM runs WHERE id=?').get(runId) as { status: string } | undefined;
    const activeAttemptRow = this.db.prepare("SELECT COUNT(*) AS n FROM run_control rc LEFT JOIN step_attempts t ON t.id=rc.active_attempt_id WHERE rc.run_id=? AND rc.active_attempt_id IS NOT NULL AND (t.id IS NULL OR t.run_id!=rc.run_id OR t.status!='running' OR t.worker_owner!=rc.worker_owner OR t.worker_epoch!=rc.worker_epoch OR t.intended_step_seq!=(SELECT step_seq+1 FROM runs WHERE id=rc.run_id) OR t.phase_before!=(SELECT phase FROM runs WHERE id=rc.run_id))").get(runId) as { n: number };
    const activeAttemptMatchesControl = activeAttemptRow.n === 0;
    // liveWorkerLeaseIsConsistent: a live worker must hold an unexpired lease
    // (a worker_owner with no lease means the coordinator died mid-run and
    // recovery has not run).
    const controlRow = this.db.prepare('SELECT desired_state AS desiredState,worker_owner AS workerOwner,lease_expires_at AS leaseExpiresAt,heartbeat_at AS heartbeatAt,worker_epoch AS workerEpoch,active_attempt_id AS activeAttemptId FROM run_control WHERE run_id=?').get(runId) as { desiredState: string; workerOwner: string | null; leaseExpiresAt: string | null; heartbeatAt: string | null; workerEpoch: number; activeAttemptId: string | null } | undefined;
    const liveWorkerLeaseIsConsistent = controlRow?.workerOwner === null ? controlRow?.leaseExpiresAt === null && controlRow?.heartbeatAt === null : Boolean(controlRow?.leaseExpiresAt && controlRow.heartbeatAt && controlRow.workerEpoch > 0);
    // completedRunHasNoRunningControl / failedRunRequiresRecovery: terminal
    // run states must not claim a worker or a running control.
    let completedRunHasNoRunningControl = true;
    let failedRunRequiresRecovery = true;
    if (runStatusRow?.status === 'completed') {
      completedRunHasNoRunningControl = (controlRow?.desiredState ?? '') !== 'running' && controlRow?.activeAttemptId === null && (controlRow?.workerOwner === null || controlRow?.workerOwner === undefined);
    }
    if (runStatusRow?.status === 'failed') {
      failedRunRequiresRecovery = (controlRow?.desiredState ?? '') !== 'running';
    }
    // commitLeaseWasValid: committed attempts never claim a worker epoch
    // newer than the control row (epochs only advance under fencing).
    const invalidEvidence = this.db.prepare("SELECT COUNT(*) AS n FROM step_attempts WHERE run_id=? AND status='committed' AND (commit_worker_owner IS NULL OR commit_worker_epoch IS NULL OR commit_lease_expires_at IS NULL OR committed_at IS NULL OR commit_lease_expires_at<=committed_at OR commit_worker_owner!=worker_owner OR commit_worker_epoch!=worker_epoch)").get(runId) as { n: number };
    const commitLeaseWasValid = invalidEvidence.n === 0;
    const committedRows = this.db.prepare("SELECT id,intended_step_seq AS step,state_before_hash AS hash FROM step_attempts WHERE run_id=? AND status='committed'").all(runId) as Array<{ id: string; step: number; hash: string | null }>;
    let attemptStateBeforeHashMatches = true;
    for (const attempt of committedRows) {
      if (attempt.hash === null) { attemptStateBeforeHashMatches = false; break; }
      // §timeline-061: resolve the before-state through the branch that
      // OWNS the attempt (its committed step's branch) — the latest command
      // state at the previous branch step (a Journey command mutated the
      // state there), else the immutable snapshot.
      const owner = this.db.prepare('SELECT branch_id AS branchId,branch_step_seq AS seq FROM resolution_steps WHERE run_id=? AND step_seq=?').get(runId, attempt.step) as { branchId: string | null; seq: number | null } | undefined;
      if (!owner?.branchId || owner.seq === null) { attemptStateBeforeHashMatches = false; break; }
      const command = this.db.prepare('SELECT hash FROM timeline_command_states WHERE run_id=? AND branch_id=? AND branch_step_seq=? ORDER BY rowid DESC LIMIT 1').get(runId, owner.branchId, owner.seq - 1) as { hash: string } | undefined;
      const beforeHash = command?.hash ?? (this.db.prepare('SELECT hash FROM timeline_snapshots WHERE run_id=? AND branch_id=? AND branch_step_seq=?').get(runId, owner.branchId, owner.seq - 1) as { hash: string } | undefined)?.hash;
      if (beforeHash === undefined || beforeHash !== attempt.hash) { attemptStateBeforeHashMatches = false; break; }
    }
    // committedActivitiesHaveTerminalTraceNodes: committed activities leave
    // no open trace nodes (running/waiting) behind.
    const openNodesOnCommitted = this.db.prepare("SELECT COUNT(*) AS n FROM activity_trace_nodes n JOIN activities a ON a.id=n.activity_id WHERE n.run_id=? AND a.committed_step_id IS NOT NULL AND n.status NOT IN ('completed','failed','cancelled','abandoned')").get(runId) as { n: number };
    const committedActivitiesHaveTerminalTraceNodes = openNodesOnCommitted.n === 0;
    // globalIdsAreCollisionSafe: every attempt-scoped id embeds the run's
    // 96-bit sha256 marker (§6), so two runs with shared suffixes can never
    // collide. provider_messages has a documented legacy fallback id.
    const runHash = createHash('sha256').update(runId).digest('hex').slice(0, 24);
    // Top-level ids start with <prefix><hash24>_; composite ids (trace nodes,
    // tool calls, provider messages, telemetry) embed the hash through their
    // parent id. provider_messages keeps a documented legacy fallback id.
    const prefixedTables: Array<[string, string]> = [['step_attempts', 'sat_'], ['activities', 'act_'], ['invocations', 'inv_'], ['runtime_events', 'rte_'], ['stream_moments', 'smo_']];
    const embeddedTables = ['activity_trace_nodes', 'tool_calls', 'provider_messages', 'context_telemetry'];
    let globalIdsAreCollisionSafe = true;
    for (const [table, prefix] of prefixedTables) {
      const bad = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE run_id=? AND id NOT LIKE ?`).get(runId, `${prefix}${runHash}_%`) as { n: number };
      if (bad.n > 0) { globalIdsAreCollisionSafe = false; break; }
    }
    if (globalIdsAreCollisionSafe) {
      for (const table of embeddedTables) {
        const bad = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE run_id=? AND id NOT LIKE ? AND NOT (id LIKE 'pmsg_tool_legacy_%')`).get(runId, `%${runHash}%`) as { n: number };
        if (bad.n > 0) { globalIdsAreCollisionSafe = false; break; }
      }
    }
    // retryRowsArePreserved: retry links never dangle (abandoned parent
    // attempts are kept, never deleted).
    const orphanRetries = this.db.prepare('SELECT COUNT(*) AS n FROM step_attempts t LEFT JOIN step_attempts p ON p.id=t.retry_of_attempt_id WHERE t.run_id=? AND t.retry_of_attempt_id IS NOT NULL AND p.id IS NULL').get(runId) as { n: number };
    const retryRowsArePreserved = orphanRetries.n === 0;
    // streamCursorIsMonotonic: the run's next-stream cursor never falls
    // behind the newest event.
    // projectionVersionMatches / projectionRowsNeverRegress: all moments are
    // written at the current projector version and never move backwards.
    // §E6: cursor equality (next_stream_seq is the next sequence to allocate,
    // so it equals MAX(stream_seq) when no range reservation is outstanding).
    const seqRow = this.db.prepare('SELECT next_stream_seq AS n FROM run_stream_sequences WHERE run_id=?').get(runId) as { n: number } | undefined;
    const maxEvent = this.db.prepare('SELECT COALESCE(MAX(stream_seq),0) AS n FROM runtime_events WHERE run_id=?').get(runId) as { n: number };
    const streamCursorIsMonotonic = seqRow === undefined || seqRow.n === maxEvent.n;
    const projectionStates = this.db.prepare('SELECT projector_name,projection_version,projection_generation,active_generation,rebuild_in_progress,last_stream_seq FROM stream_projection_state WHERE run_id=?').all(runId) as Array<{ projector_name: string; projection_version: number; projection_generation: number; active_generation: number; rebuild_in_progress: number; last_stream_seq: number }>;
    // §9.3: moments must match the ACTIVE generation (the generation readers
    // filter on). A shadow rebuild legitimately holds mixed generations until
    // its flip, so the lease exempts the generation half of the check; the
    // version half must always hold.
    const projectionVersionMatches = projectionStates.every((state) => { const moments = this.db.prepare('SELECT DISTINCT projection_version AS v,projection_generation AS g FROM stream_moments WHERE run_id=? AND projector_name=?').all(runId, state.projector_name) as Array<{ v: number; g: number }>; return moments.every((row) => row.v === state.projection_version && (state.rebuild_in_progress === 1 || row.g === state.active_generation)); });
    const regressedMoments = this.db.prepare('SELECT COUNT(*) AS n FROM stream_moments WHERE run_id=? AND last_stream_seq<first_stream_seq').get(runId) as { n: number };
    const projectionRowsNeverRegress = regressedMoments.n === 0;
    // entityQueriesAreRunScoped: attempt-scoped rows never point at entities
    // of another run (a cross-run reference would leak on run-scoped queries).
    const crossRunInvocations = this.db.prepare('SELECT COUNT(*) AS n FROM invocations i LEFT JOIN activities a ON a.id=i.activity_id WHERE i.run_id=? AND i.activity_id IS NOT NULL AND a.run_id!=i.run_id').get(runId) as { n: number };
    const crossRunTools = this.db.prepare('SELECT COUNT(*) AS n FROM tool_calls t LEFT JOIN invocations i ON i.id=t.invocation_id WHERE t.run_id=? AND t.invocation_id IS NOT NULL AND i.run_id!=t.run_id').get(runId) as { n: number };
    const crossRunNodes = this.db.prepare('SELECT COUNT(*) AS n FROM activity_trace_nodes n LEFT JOIN activities a ON a.id=n.activity_id WHERE n.run_id=? AND a.run_id!=n.run_id').get(runId) as { n: number };
    const entityQueriesAreRunScoped = crossRunInvocations.n === 0 && crossRunTools.n === 0 && crossRunNodes.n === 0;
    // publicProjectionContainsNoPrivateData: the projection materializes
    // public/system narrative moments plus omniscient operator activity
    // (§remediation S2: live activity is operator-proceedings content and is
    // filtered at READ time for public viewers); delegate-private content
    // never materializes.
    const privateMoments = this.db.prepare("SELECT COUNT(*) AS n FROM stream_moments WHERE run_id=? AND visibility NOT IN ('public','system','omniscient')").get(runId) as { n: number };
    const publicProjectionContainsNoPrivateData = privateMoments.n === 0;
    // scenarioSnapshotHashValid: the scenario snapshot's canonical hash
    // matches its content (tamper/partial-write detection).
    const scenarioRow = this.db.prepare('SELECT content_json AS json,hash FROM scenario_snapshots WHERE id=(SELECT scenario_snapshot_id FROM runs WHERE id=?)').get(runId) as { json: string; hash: string } | undefined;
    const scenarioSnapshotHashValid = scenarioRow !== undefined && sha256Canonical(JSON.parse(scenarioRow.json)) === scenarioRow.hash;
    // randomDrawsReproduce: every recorded draw replays to its recorded
    // result under the documented algorithm (§18).
    const draws = this.db.prepare('SELECT seed,candidates_json AS candidates,result_json AS result FROM random_draws WHERE run_id=?').all(runId) as Array<{ seed: string; candidates: string; result: string }>;
    let randomDrawsReproduce = true;
    for (const draw of draws) {
      const candidates = JSON.parse(draw.candidates) as string[];
      const replayed = candidates[Math.floor(new Xoshiro128StarStar(draw.seed).next() * candidates.length)];
      if (replayed !== (JSON.parse(draw.result) as string)) { randomDrawsReproduce = false; break; }
    }
    // §Phase-7 integrity: controller neutrality and durable opportunities.
  const activeControllers=this.db.prepare("SELECT delegate_id,COUNT(*) AS n FROM delegate_control_assignments WHERE run_id=? AND status IN ('active','scheduled') GROUP BY delegate_id HAVING n>1").all(runId) as {delegate_id:string;n:number}[];
  const oneActiveControllerPerDelegate=activeControllers.length===0;
  // A worker never waits on a human: windows settle in the loop's finally,
  // so an OPEN window whose opening step is already committed has leaked.
  const windowLeaks=this.db.prepare("SELECT w.id FROM participation_windows w JOIN resolution_steps s ON s.id=w.opened_step_id JOIN runs r ON r.id=w.run_id WHERE w.run_id=? AND w.status='open' AND s.step_seq<r.step_seq").all(runId) as {id:string}[];
  const humanOpportunityHasNoActiveWorkerAttempt=windowLeaks.length===0;
  const publicEventRows=this.db.prepare("SELECT payload_json FROM trace_events WHERE run_id=? AND visibility='public'").all(runId) as {payload_json:string}[];
  const publicEventsContainNoPrincipalIdentity=publicEventRows.every((row)=>!row.payload_json.includes('principalId')&&!row.payload_json.includes('principal_id'));
  // §timeline-061: immutable branch-owned snapshots and branch heads.
  // committedStepSnapshotsImmutable: every committed step owns a snapshot
  // row at its (branch_id, branch_step_seq) — the UNIQUE constraint makes
  // overwrite-style rewrites impossible; contiguity below catches gaps.
  const missingStepSnapshot=this.db.prepare("SELECT COUNT(*) AS n FROM resolution_steps s LEFT JOIN timeline_snapshots t ON t.run_id=s.run_id AND t.branch_id=s.branch_id AND t.branch_step_seq=s.branch_step_seq WHERE s.run_id=? AND s.branch_id IS NOT NULL AND s.branch_step_seq IS NOT NULL AND t.id IS NULL").get(runId) as { n: number };
  const committedStepSnapshotsImmutable=missingStepSnapshot.n===0;
  // branchHeadPointsToOwnLineage: the head snapshot belongs to the branch
  // (fork snapshots are branch-owned copies); the run root (seq 0) is
  // tolerated for branches that never committed a step.
  const badHeads=this.db.prepare('SELECT COUNT(*) AS n FROM timeline_branch_heads h LEFT JOIN timeline_snapshots t ON t.id=h.head_snapshot_id WHERE h.run_id=? AND (t.id IS NULL OR (t.branch_id!=h.branch_id AND t.branch_step_seq!=0))').get(runId) as { n: number };
  const branchHeadPointsToOwnLineage=badHeads.n===0;
  // runsStateMatchesActiveBranchHead: the runs.state_json cache equals the
  // active head — the latest command state at the head seq when present,
  // else the head snapshot.
  const headRow=this.db.prepare('SELECT t.hash AS snapshotHash,t.branch_step_seq AS seq FROM runs r JOIN timeline_branch_heads h ON h.run_id=r.id AND h.branch_id=r.active_branch_id JOIN timeline_snapshots t ON t.id=h.head_snapshot_id WHERE r.id=?').get(runId) as { snapshotHash: string; seq: number } | undefined;
  const headCommand=this.db.prepare('SELECT hash FROM timeline_command_states WHERE run_id=? AND branch_id=(SELECT active_branch_id FROM runs WHERE id=?) AND branch_step_seq=? ORDER BY rowid DESC LIMIT 1').get(runId, runId, headRow?.seq ?? -1) as { hash: string } | undefined;
  const runStateRow=this.db.prepare('SELECT state_json AS json FROM runs WHERE id=?').get(runId) as { json: string } | undefined;
  const runsStateMatchesActiveBranchHead=headRow!==undefined&&runStateRow!==undefined&&sha256Canonical(JSON.parse(runStateRow.json))===(headCommand?.hash??headRow.snapshotHash);
  // stateBeforeMatchesParentSnapshot / stateAfterHashMatchesSnapshot:
  // a linked before-snapshot must match the step's recorded before-hash —
  // or, when a Journey command mutated the state at that step, the command
  // state (the planner saw the post-command state). After-links must match
  // exactly. Legacy rows whose links were never provable stay NULL
  // (skipped).
  const beforeMismatch=this.db.prepare('SELECT COUNT(*) AS n FROM resolution_steps s JOIN timeline_snapshots t ON t.id=s.state_before_snapshot_id WHERE s.run_id=? AND s.state_before_hash IS NOT NULL AND t.hash!=s.state_before_hash AND NOT EXISTS (SELECT 1 FROM timeline_command_states c WHERE c.run_id=s.run_id AND c.branch_id=s.branch_id AND c.branch_step_seq=t.branch_step_seq AND c.hash=s.state_before_hash)').get(runId) as { n: number };
  const stateBeforeMatchesParentSnapshot=beforeMismatch.n===0;
  const afterMismatch=this.db.prepare('SELECT COUNT(*) AS n FROM resolution_steps s JOIN timeline_snapshots t ON t.id=s.state_after_snapshot_id WHERE s.run_id=? AND s.state_after_hash IS NOT NULL AND t.hash!=s.state_after_hash').get(runId) as { n: number };
  const stateAfterHashMatchesSnapshot=afterMismatch.n===0;
  // inactiveBranchSnapshotSequencesContiguous: per-branch snapshot
  // sequences run min..max without gaps (rewrites would collide with the
  // unique constraint; deletions would leave gaps). Forked branches start
  // at their fork seq, so contiguity is count == max-min+1.
  const sequenceGaps=this.db.prepare('SELECT COUNT(*) AS n FROM (SELECT branch_id,COUNT(*) AS c,MAX(branch_step_seq) AS m,MIN(branch_step_seq) AS mn FROM timeline_snapshots WHERE run_id=? GROUP BY branch_id) g WHERE g.c!=g.m-g.mn+1').get(runId) as { n: number };
  const inactiveBranchSnapshotSequencesContiguous=sequenceGaps.n===0;
  // ── v2 Task 12 checks ────────────────────────────────────────────────────
  // branchHeadSnapshotsConsistent: a document head must equal the newest
  // snapshot manifest evidence on its own branch — UNLESS the branch
  // committed steps after that checkpoint (live mutations legitimately
  // diverge; only frozen branches must match their manifest exactly).
  const docHeadMismatch=this.db.prepare(`SELECT COUNT(*) AS n FROM committee_document_branch_heads h
    JOIN (
      SELECT c.branch_id, c.manifest_json, c.step_seq, ROW_NUMBER() OVER (PARTITION BY c.branch_id ORDER BY c.step_seq DESC) AS position
      FROM run_phase_checkpoints c JOIN run_timeline_branches b ON b.id=c.branch_id WHERE c.run_id=?
    ) cp ON cp.branch_id=h.branch_id AND cp.position=1
    JOIN json_each(json_extract(cp.manifest_json,'$.artifactHeads.documents')) doc ON doc.value->>'id'=h.document_id
    WHERE h.run_id=? AND NOT EXISTS (
      SELECT 1 FROM resolution_steps s WHERE s.run_id=h.run_id AND s.branch_id=h.branch_id AND s.branch_step_seq>cp.step_seq)
      AND (
        COALESCE(doc.value->>'status', 'draft') IS NOT h.status OR
        COALESCE(doc.value->>'editMode', 'editable') IS NOT h.edit_mode OR
        COALESCE(doc.value->>'title', '') IS NOT h.title OR
        COALESCE(doc.value->>'topic', '') IS NOT h.topic OR
        COALESCE(CAST(doc.value->>'currentRevision' AS INTEGER), 0) IS NOT h.current_revision OR
        CAST(doc.value->>'submittedRevision' AS INTEGER) IS NOT h.submitted_revision OR
        doc.value->>'submittedContentHash' IS NOT h.submitted_content_hash OR
        doc.value->>'submittedStepId' IS NOT h.submitted_step_id OR
        doc.value->>'reviewedStepId' IS NOT h.reviewed_step_id OR
        doc.value->>'approvedStepId' IS NOT h.approved_step_id OR
        doc.value->>'rejectionCode' IS NOT h.rejection_code OR
        doc.value->>'rejectionSummary' IS NOT h.rejection_summary OR
        doc.value->>'assignedSymbol' IS NOT h.assigned_symbol
      )`).get(runId,runId) as { n: number };
  const branchHeadSnapshotsConsistent=docHeadMismatch.n===0;
  // activeLineageHeadsExist: only documents whose creation step is visible
  // on the active lineage require an active head. An abandoned-only document
  // remains valid audit history without being fabricated onto a child branch.
  const documentLineage = visibleLineageOf(this.db, runId);
  const documentLineagePredicate = visibleLineagePredicate('s', documentLineage);
  const missingActiveHeads=this.db.prepare(`SELECT COUNT(*) AS n FROM committee_documents d
    LEFT JOIN resolution_steps s ON s.id=d.created_step_id
    WHERE d.run_id=? AND (d.created_step_id IS NULL OR (${documentLineagePredicate.sql}))
      AND NOT EXISTS (
        SELECT 1 FROM committee_document_branch_heads h
        WHERE h.run_id=d.run_id AND h.branch_id=(SELECT active_branch_id FROM runs WHERE id=d.run_id) AND h.document_id=d.id)`)
    .get(runId, ...documentLineagePredicate.params) as { n: number };
  const activeLineageHeadsExist=missingActiveHeads.n===0;
  // commandStateEvidenceBranchSafe: every command-state row belongs to a
  // branch of THIS run (explicit check; the FK already guards dangling ids).
  const crossRunStates=this.db.prepare('SELECT COUNT(*) AS n FROM timeline_command_states c WHERE c.run_id=? AND NOT EXISTS (SELECT 1 FROM run_timeline_branches b WHERE b.id=c.branch_id AND b.run_id=c.run_id)').get(runId) as { n: number };
  const commandStateEvidenceBranchSafe=crossRunStates.n===0;
  // identitySequenceHeadsValid: every durable allocator has a sequence row,
  // and no row rewinds below any ordinal already persisted in its namespace.
  const identityRows = this.db.prepare('SELECT namespace,next_ordinal FROM run_identity_sequences WHERE run_id=?').all(runId) as Array<{ namespace: string; next_ordinal: number }>;
  const identityHeads = new Map(identityRows.map((row) => [row.namespace, row.next_ordinal]));
  const maxIdentityOrdinal: Record<IdentityNamespace, number> = {
    committee_document: (this.db.prepare('SELECT COALESCE(MAX(CAST(substr(id,-6) AS INTEGER)),0) AS n FROM committee_documents WHERE run_id=?').get(runId) as { n: number }).n,
    committee_session: (this.db.prepare('SELECT COALESCE(MAX(CAST(substr(id,-6) AS INTEGER)),0) AS n FROM committee_sessions WHERE run_id=?').get(runId) as { n: number }).n,
    deliberation_room: (this.db.prepare('SELECT COALESCE(MAX(CAST(substr(id,-6) AS INTEGER)),0) AS n FROM deliberation_rooms WHERE run_id=?').get(runId) as { n: number }).n,
    draft_resolution_question: (this.db.prepare("SELECT COALESCE(MAX(CAST(substr(substr(id, instr(id, '_ses_') + 5), 1, 3) AS INTEGER)),0) AS n FROM draft_resolution_questions WHERE run_id=?").get(runId) as { n: number }).n,
    timeline_branch: (this.db.prepare('SELECT COALESCE(MAX(ordinal),0) AS n FROM run_timeline_branches WHERE run_id=?').get(runId) as { n: number }).n,
    delegate_control_assignment: (this.db.prepare('SELECT COUNT(*) AS n FROM delegate_control_assignments WHERE run_id=?').get(runId) as { n: number }).n,
    preparation_round: (this.db.prepare('SELECT COALESCE(MAX(ordinal),0) AS n FROM preparation_rounds WHERE run_id=?').get(runId) as { n: number }).n,
    document_operation_batch: (this.db.prepare('SELECT COALESCE(MAX(CAST(substr(batch_id,-6) AS INTEGER)),0) AS n FROM committee_document_operations WHERE run_id=?').get(runId) as { n: number }).n,
  };
  const identitySequenceHeadsValid = IDENTITY_NAMESPACES.every((namespace) => {
    const next = identityHeads.get(namespace);
    return next !== undefined && next >= 1 && next > maxIdentityOrdinal[namespace];
  });
  const checks={foreignKeys:fk,quickCheck:quick,continuousSteps,continuousEvents,continuousPublicEvents:continuousPublic,eventsHaveCommittedStep:committed.n===0,cursorsWithinTranscript:cursor.n===0,snapshotHashes,sourceHashes,memoryRevisionHashes,exportHashes,committedAttemptsHaveOnlyTerminalActivities,noCommittedAttemptHasScheduledActivities,activityTypeMatchesResolutionPurpose,runHasScenarioSnapshot:hasScenarioSnapshot.n>0,runHasControlRow:hasControlRow.n>0,runHasStreamSequence:hasStreamSequence.n>0,runHasInitialSnapshot:hasInitialSnapshot.n>0,runHasAllDelegates:hasAllDelegates,runHasPreparationSessions:hasPreparationSessions.n>0,runSourcesComplete,activeAttemptMatchesControl,liveWorkerLeaseIsConsistent,completedRunHasNoRunningControl,failedRunRequiresRecovery,commitLeaseWasValid,attemptStateBeforeHashMatches,committedActivitiesHaveTerminalTraceNodes,globalIdsAreCollisionSafe,retryRowsArePreserved,streamCursorIsMonotonic,projectionVersionMatches,projectionRowsNeverRegress,entityQueriesAreRunScoped,publicProjectionContainsNoPrivateData,scenarioSnapshotHashValid,randomDrawsReproduce,oneActiveControllerPerDelegate,humanOpportunityHasNoActiveWorkerAttempt,publicEventsContainNoPrincipalIdentity,sessionHistoryNeedsNoRepair,committedStepSnapshotsImmutable,branchHeadPointsToOwnLineage,runsStateMatchesActiveBranchHead,stateBeforeMatchesParentSnapshot,stateAfterHashMatchesSnapshot,inactiveBranchSnapshotSequencesContiguous,branchHeadSnapshotsConsistent,activeLineageHeadsExist,commandStateEvidenceBranchSafe,identitySequenceHeadsValid}; return { ok: Object.values(checks).every(Boolean), checks }; }

  private verifyExportHashes(runId:string,exports:Array<{path:string;content_hash:string}>,exportRoot:string):boolean{if(!exports.length)return true;const root=resolve(exportRoot);const directory=resolve(root,runId);if(relative(root,directory).startsWith('..')||!existsSync(directory))return false;const actualDirectory=realpathSync(directory);if(relative(realpathSync(root),actualDirectory).startsWith('..'))return false;return exports.every((item)=>{const target=resolve(directory,item.path);if(relative(directory,target).startsWith('..')||!existsSync(target))return false;const actual=realpathSync(target);if(relative(actualDirectory,actual).startsWith('..'))return false;return createHash('sha256').update(readFileSync(actual)).digest('hex')===item.content_hash;});}

  /**
   * §audit PERF-09: fast per-run health for interactive surfaces — cheap
   * counts and state invariants only, never PRAGMA scans, per-row walks,
   * hashes or filesystem checks. The deep integrity() stays the explicit
   * verifier for diagnostics/CLI/manual action.
   */
  fastHealth(runId: string): { ok: boolean; checks: Record<string, boolean> } {
    const runExists = this.db.prepare('SELECT 1 FROM runs WHERE id=?').get(runId) !== undefined;
    if (!runExists) return { ok: false, checks: { run_exists: false } };
    const stepCount = (this.db.prepare('SELECT COUNT(*) AS n FROM resolution_steps WHERE run_id=?').get(runId) as { n: number }).n;
    const eventCount = (this.db.prepare('SELECT COUNT(*) AS n FROM trace_events WHERE run_id=?').get(runId) as { n: number }).n;
    const attempts = (this.db.prepare('SELECT COUNT(*) AS n FROM step_attempts WHERE run_id=?').get(runId) as { n: number }).n;
    const openActivities = (this.db.prepare("SELECT COUNT(*) AS n FROM activities WHERE run_id=? AND status IN ('scheduled','running','waiting')").get(runId) as { n: number }).n;
    const checks = {
      run_exists: true,
      has_steps: stepCount > 0,
      has_events: eventCount > 0,
      attempts_recorded: attempts > 0,
      no_open_activities: openActivities === 0,
    };
    return { ok: Object.values(checks).every(Boolean), checks };
  }
}
