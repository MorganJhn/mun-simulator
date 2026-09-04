import type { HarnessDatabase } from '../../persistence/src/index.js';
import type { GslQueueView } from '../../contracts/src/index.js';

export class GslService {
  constructor(private readonly store: HarnessDatabase) {}

  ensureQueue(runId: string, instanceId: string): string {
    const existing = this.store.gsl.getQueue(runId, instanceId);
    if (existing) return String(existing.id);
    const stepId = this.store.getRun(runId) ? `${runId}_step_${String(this.store.getRun(runId)!.stepSeq + 1).padStart(6, '0')}` : null;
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
    const queue = this.store.db.prepare('SELECT * FROM gsl_queues WHERE id=?').get(queueId) as { run_id: string; scheduled_session_instance_id: string } | undefined;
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
    const stepId = `${runId}_step_${String(run.stepSeq + 1).padStart(6, '0')}`;
    return this.store.gsl.request(queueId, delegateId, stepId);
  }
}
