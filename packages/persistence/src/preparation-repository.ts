import { randomUUID } from 'node:crypto';
import { IdentityRepository } from './identity-repository.js';
import type {
  PreparationDelegateStatus,
  PreparationFeedPage,
  PreparationOverview,
  PreparationStreamChannel,
  PreparationTask,
} from '../../contracts/src/index.js';
import { now } from './database.js';
import type { Sqlite } from './repositories.js';

const TASKS: PreparationTask[] = ['research_foundation', 'position_paper', 'conference_notes', 'final_readiness'];

type InterventionKind = 'pause' | 'continue' | 'nudge' | 'accept_incomplete' | 'return_for_revision' | 'force_close';

export class PreparationRepository {
  constructor(private readonly db: Sqlite) {}

  ensureRun(runId: string, generatedTokenBudget: number): void {
    const timestamp = now();
    const delegates = this.db.prepare('SELECT id FROM run_delegates WHERE run_id=? ORDER BY roster_position').all(runId) as Array<{ id: string }>;
    const insertDelegate = this.db.prepare('INSERT OR IGNORE INTO preparation_delegate_states(run_id,delegate_id,generated_token_budget,updated_at) VALUES(?,?,?,?)');
    const insertTask = this.db.prepare('INSERT OR IGNORE INTO preparation_task_states(run_id,delegate_id,task,updated_at) VALUES(?,?,?,?)');
    this.db.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO preparation_provider_state(run_id,updated_at) VALUES(?,?)').run(runId, timestamp);
      for (const delegate of delegates) {
        insertDelegate.run(runId, delegate.id, generatedTokenBudget, timestamp);
        for (const task of TASKS) insertTask.run(runId, delegate.id, task, timestamp);
      }
    })();
  }

  beginRound(runId: string, delegateIds: string[]): { id: string; ordinal: number } {
    // v2 Task 8 (§10.4): round ordinals come from the durable
    // preparation_round namespace — never MAX(ordinal)+1 over rows.
    const ordinal = new IdentityRepository(this.db).reserve(runId, 'preparation_round');
    const id = `pr_${randomUUID().replaceAll('-', '')}`;
    this.db.prepare("INSERT INTO preparation_rounds(id,run_id,ordinal,status,delegate_ids_json,started_at) VALUES(?,?,?,'running',?,?)").run(id, runId, ordinal, JSON.stringify(delegateIds), now());
    return { id, ordinal };
  }

  completeRound(roundId: string, outcomes: Array<{ delegateId: string; task: PreparationTask; status: 'completed' | 'retry_scheduled' | 'budget_exhausted' | 'provider_blocked' | 'failed' | 'unverified'; generatedTokens: number; failureKind?: string; summary: string }>): void {
    const round = this.db.prepare('SELECT run_id FROM preparation_rounds WHERE id=?').get(roundId) as { run_id: string } | undefined;
    if (!round) throw Object.assign(new Error('Preparation round not found.'), { code: 'not_found' });
    this.db.transaction(() => {
      const insert = this.db.prepare('INSERT INTO preparation_round_outcomes(id,run_id,round_id,delegate_id,task,status,generated_tokens,failure_kind,summary,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
      for (const outcome of outcomes) insert.run(`pro_${randomUUID().replaceAll('-', '')}`, round.run_id, roundId, outcome.delegateId, outcome.task, outcome.status, outcome.generatedTokens, outcome.failureKind ?? null, outcome.summary, now());
      this.db.prepare("UPDATE preparation_rounds SET status='completed',completed_at=? WHERE id=?").run(now(), roundId);
    })();
  }

  rounds(runId: string): Array<Record<string, unknown>> {
    return this.db.prepare('SELECT id,ordinal,status,delegate_ids_json AS delegateIds,started_at AS startedAt,completed_at AS completedAt FROM preparation_rounds WHERE run_id=? ORDER BY ordinal').all(runId) as Array<Record<string, unknown>>;
  }

  overview(runId: string): PreparationOverview {
    const run = this.db.prepare('SELECT phase,status FROM runs WHERE id=?').get(runId) as { phase: string; status: string } | undefined;
    if (!run) throw Object.assign(new Error('Run not found.'), { code: 'not_found' });
    const round = this.db.prepare('SELECT COALESCE(MAX(ordinal),0) AS ordinal FROM preparation_rounds WHERE run_id=?').get(runId) as { ordinal: number };
    const rows = this.db.prepare(`
      SELECT d.id,d.country,d.roster_position,s.status,s.current_task,s.activity_state,s.activity_updated_at,(SELECT e.desired_state FROM execution_control e WHERE e.run_id=s.run_id AND e.delegate_id=s.delegate_id) AS hold_state,s.generated_tokens_used,s.generated_token_budget,s.failure_count,
        (SELECT COUNT(*) FROM source_accesses a WHERE a.run_id=d.run_id AND a.delegate_id=d.id) AS source_reads,
        (SELECT COUNT(*) FROM tool_calls t JOIN invocations i ON i.id=t.invocation_id WHERE i.run_id=d.run_id AND i.delegate_id=d.id) AS tool_calls,
        (SELECT COUNT(*) FROM preparation_stream_segments p WHERE p.run_id=d.run_id AND p.delegate_id=d.id AND p.channel='reasoning') AS reasoning_records,
        (SELECT COALESCE(MAX(revision),0) FROM research_revisions r WHERE r.run_id=d.run_id AND r.delegate_id=d.id) AS research_revision,
        (SELECT COALESCE(MAX(revision),0) FROM notebook_revisions n WHERE n.run_id=d.run_id AND n.delegate_id=d.id) AS notebook_revision,
        (SELECT MAX(current_revision) FROM committee_documents c WHERE c.run_id=d.run_id AND c.owner_delegate_id=d.id AND c.document_type='position_paper') AS position_paper_revision
      FROM run_delegates d JOIN preparation_delegate_states s ON s.run_id=d.run_id AND s.delegate_id=d.id
      WHERE d.run_id=? ORDER BY d.roster_position
    `).all(runId) as Array<Record<string, unknown>>;
    const taskRows = this.db.prepare('SELECT * FROM preparation_task_states WHERE run_id=? ORDER BY delegate_id,CASE task WHEN \'research_foundation\' THEN 1 WHEN \'position_paper\' THEN 2 WHEN \'conference_notes\' THEN 3 ELSE 4 END').all(runId) as Array<Record<string, unknown>>;
    const byDelegate = new Map<string, Array<Record<string, unknown>>>();
    for (const task of taskRows) byDelegate.set(String(task.delegate_id), [...(byDelegate.get(String(task.delegate_id)) ?? []), task]);
    const provider = this.providerState(runId);
    const delegates = rows.map((row) => ({
      delegateId: String(row.id), country: String(row.country), rosterPosition: Number(row.roster_position),
      status: String(row.status) as PreparationDelegateStatus, currentTask: row.current_task ? String(row.current_task) as PreparationTask : null,
      activityState: String(row.activity_state) as 'idle' | 'thinking' | 'executing', activityUpdatedAt: row.activity_updated_at == null ? null : String(row.activity_updated_at),
      // 081: paused derives from the unified execution_control hold row;
      // the s.paused flag is no longer read (kept as a write-only mirror).
      // Fail-closed: either the durable hold or the status enum parks.
      paused: row.hold_state === 'paused' || String(row.status) === 'paused', generatedTokensUsed: Number(row.generated_tokens_used), generatedTokenBudget: Number(row.generated_token_budget),
      sourceReads: Number(row.source_reads), toolCalls: Number(row.tool_calls), reasoningRecords: Number(row.reasoning_records), failureCount: Number(row.failure_count),
      positionPaperRevision: row.position_paper_revision == null ? null : Number(row.position_paper_revision), researchRevision: Number(row.research_revision), notebookRevision: Number(row.notebook_revision),
      tasks: (byDelegate.get(String(row.id)) ?? []).map((task) => ({
        task: String(task.task) as PreparationTask, status: String(task.status) as 'pending' | 'working' | 'coverage_met' | 'validation_flagged' | 'complete',
        opportunityCount: Number(task.opportunity_count), generatedTokens: Number(task.generated_tokens), consecutiveFocusCount: Number(task.consecutive_focus_count),
        lastProgressAt: task.last_progress_at == null ? null : String(task.last_progress_at), lastSelectionReason: task.last_selection_reason == null ? null : String(task.last_selection_reason),
      })),
    }));
    const status = run.phase === 'preparation_review' ? 'review' : run.status === 'paused' ? 'paused' : delegates.some((delegate) => delegate.status === 'working') ? 'running' : 'idle';
    return { runId, phase: run.phase, round: Number(round.ordinal), status, delegates, provider };
  }

  providerState(runId: string): PreparationOverview['provider'] {
    const row = this.db.prepare('SELECT * FROM preparation_provider_state WHERE run_id=?').get(runId) as Record<string, unknown> | undefined;
    const cutoff = new Date(Date.now() - 60_000).toISOString();
    const affected = this.db.prepare('SELECT DISTINCT delegate_id FROM preparation_provider_incidents WHERE run_id=? AND delegate_id IS NOT NULL AND created_at>=? ORDER BY delegate_id').all(runId, cutoff) as Array<{ delegate_id: string }>;
    return {
      state: (row?.state ?? 'closed') as 'closed' | 'open' | 'probing', reason: row?.reason == null ? null : String(row.reason), openedAt: row?.opened_at == null ? null : String(row.opened_at),
      affectedDelegateIds: affected.map((item) => item.delegate_id), retryCount: Number(row?.retry_count ?? 0), lastSuccessAt: row?.last_success_at == null ? null : String(row.last_success_at),
    };
  }

  setProviderState(runId: string, state: 'closed' | 'open' | 'probing', reason: string | null): void {
    const timestamp = now();
    this.db.prepare(`INSERT INTO preparation_provider_state(run_id,state,reason,opened_at,last_success_at,retry_count,updated_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(run_id) DO UPDATE SET state=excluded.state,reason=excluded.reason,opened_at=CASE WHEN excluded.state='open' THEN COALESCE(preparation_provider_state.opened_at,excluded.opened_at) ELSE NULL END,last_success_at=CASE WHEN excluded.state='closed' THEN excluded.last_success_at ELSE preparation_provider_state.last_success_at END,retry_count=CASE WHEN excluded.state='open' THEN preparation_provider_state.retry_count+1 ELSE 0 END,updated_at=excluded.updated_at`)
      .run(runId, state, reason, state === 'open' ? timestamp : null, state === 'closed' ? timestamp : null, state === 'open' ? 1 : 0, timestamp);
  }

  setDelegateStatus(runId: string, delegateId: string, status: PreparationDelegateStatus, task: PreparationTask | null = null): void {
    this.db.prepare('UPDATE preparation_delegate_states SET status=?,current_task=?,paused=?,updated_at=? WHERE run_id=? AND delegate_id=?')
      .run(status, task, status === 'paused' ? 1 : 0, now(), runId, delegateId);
  }

  /** §73: heartbeat for the delegate's live tool-loop phase. The tool loop
   * calls this around every provider round-trip so the operator can tell a
   * stalled agent (waiting on a tool call) from one that stopped entirely. */
  setDelegateActivity(runId: string, delegateId: string, activity: 'idle' | 'thinking' | 'executing'): void {
    this.db.prepare('UPDATE preparation_delegate_states SET activity_state=?,activity_updated_at=? WHERE run_id=? AND delegate_id=?').run(activity, now(), runId, delegateId);
  }

  /** §consecutive failures: count loop-level failures so the engine can
   * cap automatic retries (3) before parking a delegate for operator
   * review, and clear them on the next successful round. */
  recordDelegateFailure(runId: string, delegateId: string): void {
    this.db.prepare('UPDATE preparation_delegate_states SET failure_count=failure_count+1,updated_at=? WHERE run_id=? AND delegate_id=?').run(now(), runId, delegateId);
  }

  clearDelegateFailures(runId: string, delegateId: string): void {
    this.db.prepare('UPDATE preparation_delegate_states SET failure_count=0,updated_at=? WHERE run_id=? AND delegate_id=?').run(now(), runId, delegateId);
  }

  updateTask(input: { runId: string; delegateId: string; task: PreparationTask; status: 'pending' | 'working' | 'coverage_met' | 'validation_flagged' | 'complete'; generatedTokens?: number; selectionReason?: string }): void {
    const progress = input.status === 'coverage_met' || input.status === 'complete' ? now() : null;
    this.db.prepare(`UPDATE preparation_task_states SET status=?,opportunity_count=opportunity_count+1,generated_tokens=generated_tokens+?,consecutive_focus_count=consecutive_focus_count+1,last_progress_at=COALESCE(?,last_progress_at),last_selection_reason=COALESCE(?,last_selection_reason),updated_at=? WHERE run_id=? AND delegate_id=? AND task=?`)
      .run(input.status, input.generatedTokens ?? 0, progress, input.selectionReason ?? null, now(), input.runId, input.delegateId, input.task);
    if (input.generatedTokens) this.db.prepare('UPDATE preparation_delegate_states SET generated_tokens_used=generated_tokens_used+?,updated_at=? WHERE run_id=? AND delegate_id=?').run(input.generatedTokens, now(), input.runId, input.delegateId);
  }

  addGeneratedUsage(runId: string, delegateId: string, task: PreparationTask, generatedTokens: number): void {
    if (!Number.isFinite(generatedTokens) || generatedTokens <= 0) return;
    const tokens = Math.floor(generatedTokens);
    this.db.transaction(() => {
      this.db.prepare('UPDATE preparation_delegate_states SET generated_tokens_used=generated_tokens_used+?,updated_at=? WHERE run_id=? AND delegate_id=?').run(tokens, now(), runId, delegateId);
      this.db.prepare('UPDATE preparation_task_states SET generated_tokens=generated_tokens+?,updated_at=? WHERE run_id=? AND delegate_id=? AND task=?').run(tokens, now(), runId, delegateId, task);
    })();
  }

  lastMonitorRead(runId: string, delegateId: string): { tokens: number; percent: number } | null {
    const row = this.db.prepare("SELECT content FROM preparation_stream_segments WHERE run_id=? AND delegate_id=? AND channel='lifecycle' AND content LIKE 'mm.read.tokens=%' ORDER BY seq DESC LIMIT 1").get(runId, delegateId) as { content: string } | undefined;
    if (!row) return null;
    const tokens = Number(/tokens=(\d+)/.exec(row.content)?.[1] ?? NaN);
    const percent = Number(/percent=(\d+)/.exec(row.content)?.[1] ?? NaN);
    if (!Number.isFinite(tokens) || !Number.isFinite(percent)) return null;
    return { tokens, percent };
  }

  /** Count of stream segments for one invocation+channel — used to assign
   *  unique ordinals when several scheduler lines fire in one invocation. */
  countSegments(runId: string, delegateId: string, invocationId: string, channel: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM preparation_stream_segments WHERE run_id=? AND delegate_id=? AND invocation_id=? AND channel=?').get(runId, delegateId, invocationId, channel) as { n: number }).n;
  }

  recordFinding(input: { runId: string; delegateId: string; completionRequestId?: string | null; source: 'structural' | 'process' | 'semantic'; rule: string; severity: 'error' | 'warning' | 'review'; passage?: string | null; message: string }): void {
    this.db.prepare('INSERT INTO preparation_validation_findings(id,run_id,delegate_id,completion_request_id,source,rule,severity,passage,message,resolved,created_at) VALUES(?,?,?,?,?,?,?,?,?,0,?)')
      .run(`pvf_${randomUUID().replaceAll('-', '')}`, input.runId, input.delegateId, input.completionRequestId ?? null, input.source, input.rule, input.severity, input.passage ?? null, input.message, now());
  }

  queueIntervention(input: { runId: string; delegateId: string | null; kind: InterventionKind; task?: PreparationTask | null; text?: string | null; commandId: string }): void {
    const prior = this.db.prepare('SELECT 1 FROM preparation_interventions WHERE run_id=? AND command_id=?').get(input.runId, input.commandId);
    if (prior) return;
    // §remediation §16: one pending operator intent per (run, kind) — a
    // stale queued approval must never silently resolve a LATER review
    // (e.g. after a rollback forks a fresh branch).
    const pending = this.db.prepare("SELECT 1 FROM preparation_interventions WHERE run_id=? AND delegate_id IS NULL AND kind=? AND status='queued' LIMIT 1").get(input.runId, input.kind);
    if (pending) return;
    this.db.prepare('INSERT INTO preparation_interventions(id,run_id,delegate_id,kind,task,text,command_id,status,created_at) VALUES(?,?,?,?,?,?,?,\'queued\',?)')
      .run(`pi_${randomUUID().replaceAll('-', '')}`, input.runId, input.delegateId, input.kind, input.task ?? null, input.text ?? null, input.commandId, now());
  }

  consumeNextIntervention(runId: string, delegateId: string): Record<string, unknown> | undefined {
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM preparation_interventions WHERE run_id=? AND status='queued' AND (delegate_id=? OR delegate_id IS NULL) ORDER BY created_at,id LIMIT 1").get(runId, delegateId) as Record<string, unknown> | undefined;
      if (!row) return undefined;
      this.db.prepare("UPDATE preparation_interventions SET status='consumed',consumed_at=? WHERE id=? AND status='queued'").run(now(), row.id);
      return { id: row.id, kind: row.kind, task: row.task, text: row.text };
    })();
  }

  /** §prep-revision: consume the queued intervention of ONE kind for one
   * delegate (oldest first) — the engine uses it to pick up the operator's
   * return_for_revision feedback text when the review hold commits the
   * return decision, without racing other queued intents. */
  consumeInterventionOfKind(runId: string, delegateId: string, kind: string): Record<string, unknown> | undefined {
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM preparation_interventions WHERE run_id=? AND delegate_id=? AND kind=? AND status='queued' ORDER BY created_at,id LIMIT 1").get(runId, delegateId, kind) as Record<string, unknown> | undefined;
      if (!row) return undefined;
      this.db.prepare("UPDATE preparation_interventions SET status='consumed',consumed_at=? WHERE id=? AND status='queued'").run(now(), row.id);
      return { id: row.id, kind: row.kind, task: row.task, text: row.text };
    })();
  }

  /** §prep-revision: unresolved completion-validation findings for a
   * delegate — the durable record that its last end_preparation request was
   * rejected and the feedback was never addressed. */
  unresolvedFindings(runId: string, delegateId: string): string[] {
    return (this.db.prepare('SELECT message FROM preparation_validation_findings WHERE run_id=? AND delegate_id=? AND resolved=0 ORDER BY created_at,id').all(runId, delegateId) as Array<{ message: string }>).map((row) => row.message);
  }

  /** §prep-revision: the delegate's latest committed context-telemetry
   * level for its preparation session (the same byte-estimated counting the
   * runtime uses) — the revision working budget. Unknown → 'normal'. */
  latestContextLevel(runId: string, delegateId: string): 'normal' | 'warning' | 'compact' | 'hard_stop' {
    const row = this.db.prepare("SELECT context_telemetry.level FROM context_telemetry JOIN agent_sessions ON agent_sessions.id=context_telemetry.session_id WHERE context_telemetry.run_id=? AND context_telemetry.delegate_id=? AND agent_sessions.phase='preparation' AND context_telemetry.record_state='committed' ORDER BY context_telemetry.created_at DESC,context_telemetry.id DESC LIMIT 1").get(runId, delegateId) as { level: string } | undefined;
    return row ? (row.level as 'normal' | 'warning' | 'compact' | 'hard_stop') : 'normal';
  }

  consumeGlobalIntervention(runId: string): Record<string, unknown> | undefined {
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM preparation_interventions WHERE run_id=? AND delegate_id IS NULL AND status='queued' ORDER BY created_at,id LIMIT 1").get(runId) as Record<string, unknown> | undefined;
      if (!row) return undefined;
      this.db.prepare("UPDATE preparation_interventions SET status='consumed',consumed_at=? WHERE id=? AND status='queued'").run(now(), row.id);
      return { id: row.id, kind: row.kind, task: row.task, text: row.text };
    })();
  }

  extendBudget(runId: string, delegateId: string, generatedTokens: number, commandId: string, note?: string): void {
    if (!Number.isInteger(generatedTokens) || generatedTokens <= 0) throw Object.assign(new Error('Budget extension must be a positive integer.'), { code: 'invalid_preparation_budget' });
    this.db.transaction(() => {
      const prior = this.db.prepare('SELECT 1 FROM preparation_budget_entries WHERE run_id=? AND command_id=?').get(runId, commandId);
      if (prior) return;
      this.db.prepare('INSERT OR IGNORE INTO preparation_budget_entries(id,run_id,delegate_id,kind,generated_tokens,command_id,note,created_at) VALUES(?,?,?,\'operator_extension\',?,?,?,?)')
        .run(`pbe_${randomUUID().replaceAll('-', '')}`, runId, delegateId, generatedTokens, commandId, note ?? null, now());
      this.db.prepare('UPDATE preparation_delegate_states SET generated_token_budget=generated_token_budget+?,updated_at=? WHERE run_id=? AND delegate_id=?').run(generatedTokens, now(), runId, delegateId);
    })();
  }

  appendSegment(input: { runId: string; delegateId: string; invocationId: string | null; channel: PreparationStreamChannel; ordinal: number; content: string; status: string; relativeStartMs: number; relativeEndMs: number }): number {
    const id = `pss_${randomUUID().replaceAll('-', '')}`;
    const result = this.db.prepare('INSERT INTO preparation_stream_segments(id,run_id,delegate_id,invocation_id,channel,ordinal,content,status,content_start,content_end,relative_start_ms,relative_end_ms,created_at) VALUES(?,?,?,?,?,?,?,?,0,?,?,?,?)')
      .run(id, input.runId, input.delegateId, input.invocationId, input.channel, input.ordinal, input.content, input.status, input.content.length, input.relativeStartMs, input.relativeEndMs, now());
    return Number(result.lastInsertRowid);
  }

  /** Count of budget-reminder segments already recorded for a delegate —
   *  reminders are monotonic (30 → 10 → 5% remaining), so the count is the
   *  index of the next threshold owed. */
  budgetAnnouncementCount(runId: string, delegateId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM preparation_stream_segments WHERE run_id=? AND delegate_id=? AND channel='scheduler' AND content LIKE 'Preparation budget: %'").get(runId, delegateId) as { n: number };
    return Number(row.n);
  }

  feed(runId: string, delegateIds: string[], after: number, limit: number): PreparationFeedPage {
    if (delegateIds.length === 0) return { items: [], nextAfter: null };
    const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
    const placeholders = delegateIds.map(() => '?').join(',');
    const rows = this.db.prepare(`SELECT * FROM preparation_stream_segments WHERE run_id=? AND seq>? AND delegate_id IN (${placeholders}) ORDER BY seq LIMIT ?`).all(runId, after, ...delegateIds, safeLimit) as Array<Record<string, unknown>>;
    return {
      items: rows.map((row) => ({ id: String(row.id), runId: String(row.run_id), delegateId: String(row.delegate_id), invocationId: row.invocation_id == null ? null : String(row.invocation_id), channel: String(row.channel) as PreparationStreamChannel, ordinal: Number(row.ordinal), content: String(row.content), status: String(row.status), relativeStartMs: Number(row.relative_start_ms), relativeEndMs: Number(row.relative_end_ms), createdAt: String(row.created_at) })),
      nextAfter: rows.length ? Number(rows[rows.length - 1]!.seq) : null,
    };
  }

  recordProviderIncident(input: { runId: string; delegateId: string | null; invocationId: string | null; failureKind: string; retryCount: number; retryable: boolean; message: string; details?: Record<string, unknown> }): void {
    this.db.prepare('INSERT INTO preparation_provider_incidents(id,run_id,delegate_id,invocation_id,failure_kind,retry_count,retryable,message,details,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(`ppi_${randomUUID().replaceAll('-', '')}`, input.runId, input.delegateId, input.invocationId, input.failureKind, input.retryCount, input.retryable ? 1 : 0, input.message, input.details && Object.keys(input.details).length > 0 ? JSON.stringify(input.details) : null, now());
  }

  recentInfrastructureFailures(runId: string, windowMs: number): Array<Record<string, unknown>> {
    const cutoff = new Date(Date.now() - windowMs).toISOString();
    return this.db.prepare("SELECT * FROM preparation_provider_incidents WHERE run_id=? AND created_at>=? AND failure_kind IN ('provider_timeout','provider_transport','provider_rate_limited','provider_unavailable','provider_configuration') ORDER BY created_at,id").all(runId, cutoff) as Array<Record<string, unknown>>;
  }

  /** §interrupt: discard incomplete streamed work for one attempt — SIGINT semantics.
   * Deletes preparation_stream_segments whose invocation belongs to the attempt.
   * Abandoned invocations are already marked, but the observatory segments are
   * immediate and need explicit pruning so the UI rolls back to the last
   * committed action's stream. */
  discardSegmentsForAttempt(runId: string, attemptId: string): number {
    return this.db.transaction(() => {
      const invocations = this.db.prepare('SELECT id FROM invocations WHERE run_id=? AND step_attempt_id=?').all(runId, attemptId) as Array<{ id: string }>;
      if (invocations.length === 0) return 0;
      const ids = invocations.map((r) => r.id);
      const placeholders = ids.map(() => '?').join(',');
      const result = this.db.prepare(`DELETE FROM preparation_stream_segments WHERE run_id=? AND invocation_id IN (${placeholders})`).run(runId, ...ids);
      return Number(result.changes);
    })();
  }

  /** §interrupt: abandon any still-running preparation round — the attempt
   * that created it never completed, so the round is incomplete and should
   * not survive the rollback. */
  abandonRunningRound(runId: string): number {
    const result = this.db.prepare("UPDATE preparation_rounds SET status='failed',completed_at=? WHERE run_id=? AND status='running'").run(now(), runId);
    return Number(result.changes);
  }
}
