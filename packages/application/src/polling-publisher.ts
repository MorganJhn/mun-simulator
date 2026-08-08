/**
 * Cross-process live delivery (remediation addendum §11).
 *
 * `RuntimeEventService` fans events out in-process only; a worker process
 * that appends events would never reach the API process's SSE clients.
 * This publisher polls the durable event store every ~150ms, folds each new
 * event into the stream projection, and fans it out to the same in-process
 * listeners the SSE handler subscribes to. The durable store remains
 * authoritative (§11.3).
 *
 * Per-run publication cursors are maintained in memory (§11.3): events this
 * process already fanned out (in-process emits and prior polls) are never
 * re-read, so a process-local emit and the next poll cannot double-publish.
 * A restarted process seeds its cursor at the current tail and relies on the
 * SSE Last-Event-ID replay for catch-up (§11.5.4-5); clients additionally
 * deduplicate by streamSeq (§11.4).
 */
import type { LivePublisher, RuntimeEventStore } from '../../ports/src/index.js';
import type { RuntimeEvent } from '../../domain/src/runtime-event.js';
import { NodeLivePublisher } from '../../persistence/src/index.js';
import type { CommitteeStreamProjector } from './stream-projector.js';

export class SqlitePollingPublisher implements LivePublisher {
  private readonly fanout = new NodeLivePublisher();
  /** Per-run publication cursor: the highest streamSeq this process fanned out. */
  private readonly cursors = new Map<string, number>();
  /** §audit PERF-05: explicitly subscribed run ids (live SSE clients). A
   * completed run with a watching client stays polled; a run nobody watches
   * and that is not executing is never polled again. */
  private readonly subscribed = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private projector: CommitteeStreamProjector | undefined;
  private stopped = false;

  constructor(
    private readonly options: {
      store: RuntimeEventStore;
      /** Active run ids (running/paused/stopping) — the only historical
       * population the poll ever scans. */
      listActiveRunIds: () => string[];
      intervalMs?: number;
    },
  ) {}

  /** The projector is wired after construction (spine <-> projector cycle). */
  attachProjector(projector: CommitteeStreamProjector): void { this.projector = projector; }

  /** §11.4: fan out + advance the publication cursor so the poll never re-reads it. */
  publish(event: RuntimeEvent): void {
    const previous = this.cursors.get(event.runId) ?? 0;
    if (event.streamSeq > previous) this.cursors.set(event.runId, event.streamSeq);
    this.fanout.publish(event);
  }

  on(listener: (event: RuntimeEvent) => void): () => void { return this.fanout.on(listener); }

  /** §audit PERF-05: keep polling this run while a live client watches it. */
  subscribe(runId: string): void { this.subscribed.add(runId); }

  /** §audit PERF-05: drop the explicit subscription (client disconnected). */
  unsubscribe(runId: string): void { this.subscribed.delete(runId); }

  start(): void {
    if (this.timer !== undefined) return;
    this.stopped = false;
    // Seed cursors at the current tail: history is delivered by the SSE
    // Last-Event-ID replay, not by live polling.
    for (const runId of this.options.listActiveRunIds()) {
      if (!this.cursors.has(runId)) this.cursors.set(runId, this.options.store.latestSequence(runId));
    }
    this.timer = setInterval(() => { this.poll(); }, this.options.intervalMs ?? 150);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private poll(): void {
    if (this.stopped) return;
    try {
      // §audit PERF-05: the candidate population is the active run set plus
      // explicit subscriptions — never the whole historical run universe.
      for (const runId of new Set([...this.options.listActiveRunIds(), ...this.subscribed])) {
        let cursor = this.cursors.get(runId);
        if (cursor === undefined) {
          // A run created after start: seed the DELIVERY cursor at the tail
          // (history is delivered by SSE Last-Event-ID replay, never live
          // polling), but still read from the projection offset so durable
          // events before the seed are folded in by this poll.
          cursor = this.options.store.latestSequence(runId);
          this.cursors.set(runId, cursor);
        }
        // §corrective S1: read from the EARLIER of the delivery cursor and
        // the projection offset. Direct store appends (commitStep effects)
        // bypass in-process publication, and live applications that failed
        // inside an engine transaction leave the projection offset behind —
        // a poll that only read past its own cursor would skip both forever.
        const projected = this.projector?.latestProjectedSeq(runId) ?? 0;
        const from = Math.min(cursor, projected);
        const deadline = Date.now() + 25;
        let current = from;
        let count = 0;
        while (Date.now() < deadline && count < 10_000) {
          const events = this.options.store.list(runId, current, 1000);
          if (!events.length) break;
          for (const event of events) {
            try {
              this.projector?.applyForSse(event);
              this.fanout.publish(event);
            } catch (error) {
              // §corrective S1: one event's projection failure (e.g. an FK
              // still mid-commit in another process) must not kill the poll
              // or advance past it — the next tick re-reads from the same
              // offset and retries. Publication stays retryable delivery.
              console.error('Projection apply failed during polling publication', event.runId, event.streamSeq, event.eventType, (error as Error).message);
            }
            current = event.streamSeq;
            count += 1;
          }
          if (events.length < 1000) break;
        }
        if (current > from) this.cursors.set(runId, Math.max(cursor, current));
      }
    } catch {
      // §corrective F3: a failing poll (e.g. the store closed under a test)
      // must not crash the process or spam output. The durable store is
      // authoritative; SSE Last-Event-ID replay covers any missed window,
      // and start() re-arms the timer after a stop.
      this.stop();
    }
  }
}
