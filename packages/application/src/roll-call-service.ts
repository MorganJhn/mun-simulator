import type { HarnessDatabase } from '../../persistence/src/index.js';
import { stepId as mintStepId } from '../../domain/src/ids.js';
import type { RollCallSessionView } from '../../contracts/src/index.js';
import { thresholdYes } from '../../domain/src/procedure.js';

export class RollCallService {
  constructor(private readonly store: HarnessDatabase) {}

  ensureForSession(runId: string, instanceId: string | null): string {
    const existing = this.store.rollCall.getOpenForRun(runId, instanceId);
    if (existing) return String(existing.id);
    const stepId = this.store.getRun(runId) ? mintStepId(runId, this.store.getRun(runId)!.stepSeq + 1) : null;
    return this.store.rollCall.createSession(runId, instanceId, stepId);
  }

  submit(runId: string, delegateId: string, attendanceTypeId: string): void {
    const run = this.store.getRun(runId);
    if (!run) throw new Error('Run not found');
    const branch = this.store.timelines.activeBranch(runId);
    const instanceId = branch ? (this.store.timelines.activeScheduledSession(runId, branch.id)?.id ?? null) : null;
    const sessId = this.ensureForSession(runId, instanceId);
    const stepId = mintStepId(runId, run.stepSeq + 1);
    this.store.rollCall.addResponse(sessId, delegateId, attendanceTypeId, stepId);
  }

  /** Roll-call settlement: persist one response per delegate from the tool-loop
   * answers. Live submit_roll_call calls already wrote theirs; safe/fallback
   * answers and tool-less replies never execute, so without this canClose
   * stays false forever and the run re-parks every advance. Answers align
   * with delegates by index (same convention as the ballot phases). */
  settleFromAnswers(
    runId: string,
    delegates: Array<{ id: string }>,
    answers: Array<{ toolCalls?: Array<{ name?: string; arguments?: unknown }> }>,
    stepId: string,
  ): void {
    const run = this.store.getRun(runId);
    if (!run) throw new Error('Run not found');
    const branch = this.store.timelines.activeBranch(runId);
    const instanceId = branch ? (this.store.timelines.activeScheduledSession(runId, branch.id)?.id ?? null) : null;
    const sessId = this.ensureForSession(runId, instanceId);
    const responded = new Set(this.store.rollCall.listResponses(sessId).map((r) => String(r.delegate_id)));
    const types = (this.store.scenario(runId) as unknown as { procedure?: { rollCall?: { attendanceTypes?: Array<{ id: string }> } } })
      .procedure?.rollCall?.attendanceTypes?.map((t) => t.id) ?? [];
    const fallback = types.includes('present') ? 'present' : (types[0] ?? 'present');
    delegates.forEach((delegate, index) => {
      if (responded.has(delegate.id)) return;
      const calls = answers[index]?.toolCalls ?? [];
      const raw = calls.find((c) => c.name === 'submit_roll_call')
        ?.arguments as Record<string, unknown> | undefined;
      const wanted = raw?.attendance_type_id !== undefined ? String(raw.attendance_type_id) : fallback;
      this.store.rollCall.addResponse(sessId, delegate.id, types.includes(wanted) ? wanted : fallback, stepId);
    });
  }

  canClose(runId: string, instanceId: string | null): boolean {
    // §RoP-config: quorum is scenario configuration (procedure.majorities.quorum,
    // default simple majority — NMUN/HMUN rule 6). Late responses are still
    // recorded in parallel and never block the speakers list.
    const delegates = this.store.delegates(runId);
    if (delegates.length === 0) return false;
    const sess = this.store.rollCall.getOpenForRun(runId, instanceId);
    if (!sess) return false;
    const responses = this.store.rollCall.listResponses(String(sess.id));
    const responded = new Set(responses.map((r) => String(r.delegate_id)));
    const rule = this.store.scenario(runId).procedure.majorities?.quorum ?? { mode: 'simple_majority' as const };
    // Quorum measures against the roster being polled, not the responders —
    // otherwise a single response always reaches its own majority.
    return responded.size >= thresholdYes(rule, { present: delegates.length, roster: delegates.length });
  }

  close(runId: string, instanceId: string | null, stepId: string): void {
    const sess = this.store.rollCall.getOpenForRun(runId, instanceId);
    if (!sess) throw new Error('No open roll call to close');
    this.store.rollCall.closeSession(String(sess.id), stepId);
  }

  /** §remediation: ONE close path for every writer (engine hook, tool-loop
   * close_roll_call, operator route, responses auto-close). Resolves the
   * active session itself, mints the step id, no-ops (false) when nothing
   * is open so callers stay idempotent instead of throwing. */
  closeForRun(runId: string): boolean {
    const branch = this.store.timelines.activeBranch(runId);
    const instanceId = branch ? (this.store.timelines.activeScheduledSession(runId, branch.id)?.id ?? null) : null;
    const sess = this.store.rollCall.getOpenForRun(runId, instanceId);
    if (!sess) return false;
    const run = this.store.getRun(runId);
    this.store.rollCall.closeSession(String(sess.id), mintStepId(runId, (run?.stepSeq ?? 0) + 1));
    return true;
  }

  overview(runId: string, instanceId: string | null): RollCallSessionView | null {
    const sess = this.store.rollCall.getOpenForRun(runId, instanceId);
    const row = sess as unknown as { id: string; run_id: string; scheduled_session_instance_id: string | null; status: string; created_at: string; closed_at: string | null } | undefined;
    if (!row) {
      // try to find last closed session via direct query (fallback)
      const last = this.store.rollCall.latestSession(runId, instanceId) as unknown as { id: string; run_id: string; scheduled_session_instance_id: string | null; status: string; created_at: string; closed_at: string | null } | undefined;
      if (!last) return null;
      const responses = this.store.rollCall.listResponses(String(last.id));
      return {
        id: String(last.id),
        runId: String(last.run_id),
        scheduledSessionInstanceId: last.scheduled_session_instance_id,
        status: last.status as 'open' | 'closed',
        responses: responses.map((r) => ({ delegateId: String(r.delegate_id), attendanceTypeId: String(r.attendance_type_id), createdAt: String((r as unknown as { created_at: string }).created_at ?? new Date().toISOString()) })),
        createdAt: String(last.created_at),
        closedAt: last.closed_at ? String(last.closed_at) : null,
      };
    }
    const responses = this.store.rollCall.listResponses(String(row.id));
    return {
      id: String(row.id),
      runId: String(row.run_id),
      scheduledSessionInstanceId: row.scheduled_session_instance_id,
      status: row.status as 'open' | 'closed',
      responses: responses.map((r) => ({ delegateId: String(r.delegate_id), attendanceTypeId: String(r.attendance_type_id), createdAt: String((r as unknown as { created_at: string }).created_at ?? new Date().toISOString()) })),
      createdAt: String(row.created_at),
      closedAt: row.closed_at ? String(row.closed_at) : null,
    };
  }
}
