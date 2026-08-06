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
  private timer: NodeJS.Timeout | undefined;
  private projector: CommitteeStreamProjector | undefined;
  private stopped = false;

  constructor(
    private readonly options: {
      store: RuntimeEventStore;
      /** Run ids to poll; cheap — runs with no events are skipped by the store. */
      listRunIds: () => string[];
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

  start(): void {
    if (this.timer !== undefined) return;
    this.stopped = false;
    // Seed cursors at the current tail: history is delivered by the SSE
    // Last-Event-ID replay, not by live polling.
    for (const runId of this.options.listRunIds()) {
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
      for (const runId of this.options.listRunIds()) {
        const from = this.cursors.get(runId);
        if (from === undefined) {
          // A run created after start: seed at its tail, never replay history.
          this.cursors.set(runId, this.options.store.latestSequence(runId));
          continue;
        }
        const deadline = Date.now() + 25;
        let cursor = from;
        let count = 0;
        while (Date.now() < deadline && count < 10_000) {
          const events = this.options.store.list(runId, cursor, 1000);
          if (!events.length) break;
          for (const event of events) { this.projector?.applyForSse(event); this.fanout.publish(event); cursor = event.streamSeq; count += 1; }
          if (events.length < 1000) break;
        }
        if (cursor > from) this.cursors.set(runId, cursor);
      }
    } catch {
      // A failing poll (e.g. the store closed under a test) must not crash
      // the process; the durable store remains authoritative.
      this.stop();
    }
  }
}
