/**
 * Cross-process live delivery (remediation addendum §11; post-9afd2cc §4).
 *
 * `RuntimeEventService` fans events out in-process only; a worker process
 * that appends events would never reach the API process's SSE clients.
 * This publisher polls the durable event store, folds each new event into
 * the stream projection, and fans it out to the same in-process listeners
 * the SSE handler subscribes to. The durable store remains authoritative.
 *
 * Important distinction:
 * - projector state = highest contiguous durable event folded into projection;
 * - publisher cursor = highest contiguous event fanned to this process;
 * - neither may jump.
 *
 * The publisher never fans out past an unprojectable or unpublished lower
 * event: projection recovery and fanout ordering are separate
 * responsibilities, and the poll heals projection BEFORE fanning anything.
 */
import type { LivePublisher, RuntimeEventStore } from '../../ports/src/index.js';
import type { RuntimeEvent } from '../../domain/src/runtime-event.js';
import { NodeLivePublisher } from '../../persistence/src/index.js';
import type { CommitteeStreamProjector } from './stream-projector.js';

const POLL_PAGE_SIZE = 1000;
const MAX_EVENTS_PER_TICK = 10_000;
const MAX_POLL_WORK_MS = 25;

export class SqlitePollingPublisher implements LivePublisher {
  private readonly fanout = new NodeLivePublisher();
  /** Highest CONTIGUOUS stream_seq fanned by this process. */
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
  attachProjector(projector: CommitteeStreamProjector): void {
    this.projector = projector;
  }

  /**
   * If event N arrives while cursor P < N-1, project and fan P+1..N in order.
   */
  publish(event: RuntimeEvent): void {
    let cursor = this.cursors.get(event.runId);

    if (cursor === undefined) {
      cursor = event.streamSeq - 1;
      this.cursors.set(event.runId, cursor);
    }

    if (event.streamSeq <= cursor) return;

    this.projectAndFanThrough(
      event.runId,
      cursor,
      event.streamSeq,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
    );
  }

  on(listener: (event: RuntimeEvent) => void): () => void {
    return this.fanout.on(listener);
  }

  /** §audit PERF-05: keep polling this run while a live client watches it. */
  subscribe(runId: string): void {
    this.subscribed.add(runId);
  }

  /** §audit PERF-05: drop the explicit subscription (client disconnected). */
  unsubscribe(runId: string): void {
    this.subscribed.delete(runId);
  }

  start(): void {
    if (this.timer !== undefined) return;

    this.stopped = false;

    // Seed cursors at the current tail: history is delivered by the SSE
    // Last-Event-ID replay, not by live polling.
    for (const runId of this.options.listActiveRunIds()) {
      if (!this.cursors.has(runId)) {
        this.cursors.set(runId, this.options.store.latestSequence(runId));
      }
    }

    this.timer = setInterval(
      () => this.poll(),
      this.options.intervalMs ?? 150,
    );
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
      const runIds = new Set([
        ...this.options.listActiveRunIds(),
        ...this.subscribed,
      ]);

      for (const runId of runIds) {
        let cursor = this.cursors.get(runId);

        if (cursor === undefined) {
          // A run created after start: seed the DELIVERY cursor at the tail
          // (history is delivered by SSE Last-Event-ID replay, never live
          // polling), but still heal the projection below the seed.
          cursor = this.options.store.latestSequence(runId);
          this.cursors.set(runId, cursor);
        }

        const tail = this.options.store.latestSequence(runId);

        // Heal projection before fanout. If projection fails, fan nothing
        // above the failure; the next poll retries from the same offset.
        try {
          this.projector?.syncTo(runId, tail);
        } catch {
          continue;
        }

        if (tail <= cursor) continue;

        this.projectAndFanThrough(
          runId,
          cursor,
          tail,
          MAX_EVENTS_PER_TICK,
          MAX_POLL_WORK_MS,
        );
      }
    } catch {
      // §corrective F3: a failing poll (e.g. the store closed under a test)
      // must not crash the process or spam output. The durable store is
      // authoritative; SSE Last-Event-ID replay covers any missed window,
      // and start() re-arms the timer after a stop.
      this.stop();
    }
  }

  private projectAndFanThrough(
    runId: string,
    afterExclusive: number,
    throughInclusive: number,
    maxEvents: number,
    maxWorkMs: number,
  ): number {
    const projector = this.projector;
    if (projector === undefined) return afterExclusive;

    try {
      projector.syncTo(runId, throughInclusive);
    } catch {
      return afterExclusive;
    }

    let cursor = afterExclusive;
    let count = 0;
    const deadline = Number.isFinite(maxWorkMs)
      ? Date.now() + maxWorkMs
      : Number.POSITIVE_INFINITY;

    while (
      cursor < throughInclusive
      && count < maxEvents
      && Date.now() <= deadline
    ) {
      const remaining = throughInclusive - cursor;
      const page = this.options.store.list(
        runId,
        cursor,
        Math.min(POLL_PAGE_SIZE, remaining),
      );

      if (page.length === 0) break;

      for (const stored of page) {
        if (stored.streamSeq > throughInclusive) break;

        const expected = cursor + 1;
        if (stored.streamSeq !== expected) return cursor;

        this.fanout.publish(stored);
        cursor = stored.streamSeq;
        count += 1;
        this.cursors.set(runId, cursor);

        if (count >= maxEvents || Date.now() > deadline) return cursor;
      }
    }

    return cursor;
  }
}
