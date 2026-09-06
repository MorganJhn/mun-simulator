import type { HarnessDatabase } from '../../persistence/src/index.js';
import { stepId as mintStepId } from '../../domain/src/ids.js';
import type { GslQueueView } from '../../contracts/src/index.js';

export class GslService {
  constructor(private readonly store: HarnessDatabase) {}

  ensureQueue(runId: string, instanceId: string): string {
    const existing = this.store.gsl.getQueue(runId, instanceId);
    if (existing) return String(existing.id);
    const stepId = this.store.getRun(runId) ? mintStepId(runId, this.store.getRun(runId)!.stepSeq + 1) : null;
    return this.store.gsl.createQueue(runId, instanceId, stepId);
  }

  thresholdFor(runId: string, instanceId: string): number {
    const scenario = this.store.scenario(runId);
    const gsl = scenario.procedure.gsl;
    const queue = this.store.gsl.getQueue(runId, instanceId);
    if (!queue) {
      return gsl.mode === 'percent' ? Math.ceil((gsl.percent ?? 30) / 100 * this.store.delegates(runId).length) : (gsl.fixed ?? 5);
    }
    const entries = this.store.gsl.listEntries(String(queue.id)) as Array<{ status: string; position: number | null }>;
    const approvedCount = entries.filter((e) => e.status === 'approved' || e.status === 'spoken').length;
    const rosterLength = this.store.delegates(runId).length;
    const baseRaw = gsl.mode === 'percent'
      ? (approvedCount === 0 ? Math.ceil((gsl.percent ?? 30) / 100 * rosterLength) : Math.ceil((gsl.percent ?? 30) / 100 * approvedCount))
      : (gsl.fixed ?? 5);
    let threshold = Math.max(1, baseRaw);
    if (gsl.minSpeakers !== undefined) threshold = Math.max(threshold, gsl.minSpeakers);
    if (gsl.maxSpeakers !== undefined) threshold = Math.min(threshold, gsl.maxSpeakers);
    // A roster smaller than the fixed threshold can never reach it — clamp so
    // every delegate speaking once satisfies the floor-open condition.
    return Math.min(threshold, rosterLength);
  }

  thresholdForQueue(queueId: string, runId: string): number {
    const queue = this.store.gsl.getQueueById(queueId) as { run_id: string; scheduled_session_instance_id: string } | undefined;
    if (!queue) return 5;
    return this.thresholdFor(String(queue.run_id), String(queue.scheduled_session_instance_id));
  }

  canOpenFloor(runId: string, instanceId: string): boolean {
    const queue = this.store.gsl.getQueue(runId, instanceId);
    if (!queue) return false;
    const entries = this.store.gsl.listEntries(String(queue.id)) as Array<{ status: string }>;
    const spokenCount = entries.filter((e) => e.status === 'spoken').length;
    const threshold = this.thresholdFor(runId, instanceId);
    return spokenCount >= threshold;
  }

  /** §gsl-return: approved delegates still waiting to deliver their speech. */
  hasApprovedUnspoken(runId: string, instanceId: string): boolean {
    const queue = this.store.gsl.getQueue(runId, instanceId);
    if (!queue) return false;
    const entries = this.store.gsl.listEntries(String(queue.id)) as Array<{ status: string }>;
    return entries.some((e) => e.status === 'approved');
  }

  overview(runId: string, instanceId: string): GslQueueView | null {
    const queue = this.store.gsl.getQueue(runId, instanceId) as unknown as { id: string; run_id: string; scheduled_session_instance_id: string; status: string } | undefined;
    if (!queue) return null;
    const entries = this.store.gsl.listEntries(String(queue.id)) as Array<{ id: string; queue_id: string; delegate_id: string; status: string; position: number | null; created_at: string }>;
    const countryById = new Map(this.store.delegates(runId).map((d) => [d.id, d.country] as const));
    return {
      id: String(queue.id),
      runId: String(queue.run_id),
      scheduledSessionInstanceId: String(queue.scheduled_session_instance_id),
      status: queue.status as 'open' | 'active' | 'closed',
      entries: entries.map((e) => ({
        id: String(e.id),
        delegateId: String(e.delegate_id),
        country: countryById.get(String(e.delegate_id)) ?? String(e.delegate_id),
        status: e.status as 'pending' | 'approved' | 'spoken' | 'removed',
        position: e.position ?? null,
        createdAt: String(e.created_at),
      })),
      spokenCount: entries.filter((e) => e.status === 'spoken').length,
      threshold: this.thresholdFor(runId, instanceId),
    };
  }

  request(runId: string, delegateId: string): string {
    const branch = this.store.timelines.activeBranch(runId);
    const instanceId = branch ? this.store.timelines.activeScheduledSession(runId, branch.id)?.id : undefined;
    if (!instanceId) throw new Error('No scheduled session for GSL request');
    const queueId = this.ensureQueue(runId, instanceId);
    const run = this.store.getRun(runId)!;
    const stepId = mintStepId(runId, run.stepSeq + 1);
    return this.store.gsl.request(queueId, delegateId, stepId);
  }

  /** §remediation: ONE GSL mutation path for the HTTP routes and the agent
   * tool-loop — approve (auto-position), remove/cancel, mark-spoken, and
   * queue close live here, not in per-caller inline SQL or duplicated
   * find-and-approve rules. */
  private queueFor(runId: string): { id: string } | undefined {
    const branch = this.store.timelines.activeBranch(runId);
    const instanceId = branch ? this.store.timelines.activeScheduledSession(runId, branch.id)?.id : undefined;
    if (!instanceId) return undefined;
    return this.store.gsl.getQueue(runId, instanceId);
  }

  approveEntry(runId: string, delegateId: string, position?: number): { position: number } {
    const queue = this.queueFor(runId);
    if (!queue) throw new Error('No GSL queue');
    const entries = this.store.gsl.listEntries(String(queue.id)) as Array<{ id: string; delegate_id: string; status: string; position: number | null }>;
    const entry = entries.find((e) => e.delegate_id === delegateId);
    if (!entry) throw new Error('GSL entry not found');
    const pos = position ?? (Math.max(0, ...entries.filter((e) => e.status === 'approved').map((e) => e.position ?? 0)) + 1);
    this.store.gsl.approve(entry.id, pos, mintStepId(runId, this.store.getRun(runId)!.stepSeq + 1));
    return { position: pos };
  }

  removeEntry(runId: string, delegateId: string): boolean {
    const queue = this.queueFor(runId);
    if (!queue) return false;
    this.store.gsl.removeEntry(String(queue.id), delegateId);
    return true;
  }

  /** Marks the delegate's approved entry spoken; false when there is no
   * approved entry (callers decide whether that is an error). */
  markSpoken(runId: string, delegateId: string): boolean {
    const queue = this.queueFor(runId);
    if (!queue) return false;
    const entries = this.store.gsl.listEntries(String(queue.id)) as Array<{ id: string; delegate_id: string; status: string }>;
    const entry = entries.find((e) => e.delegate_id === delegateId && e.status === 'approved');
    if (!entry) return false;
    this.store.gsl.setSpoken(entry.id, mintStepId(runId, this.store.getRun(runId)!.stepSeq + 1));
    return true;
  }

  closeQueue(runId: string): boolean {
    const queue = this.queueFor(runId);
    if (!queue) return false;
    this.store.gsl.closeQueue(String(queue.id));
    return true;
  }
}
