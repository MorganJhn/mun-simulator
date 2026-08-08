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
 *
 * Failure isolation: a transient error in one run's poll must never stop
 * the timer or suppress the other runs. Only an explicit `stop()` clears
 * the interval; per-run failures are reported through `onPollError` and
 * retried on the next tick.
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
  /** Explicitly subscribed run ids (live SSE clients) with a reference
   * count: two clients watching one run keep it subscribed until BOTH
   * disconnect. A completed run with a watching client stays polled; a run
   * nobody watches and that is not executing is never polled again. */
  private readonly subscriptions = new Map<string, number>();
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
      /** Per-run poll failure hook. The error is reported here and the
       * next tick retries the run; it never stops the timer. */
      onPollError?: (runId: string, error: Error) => void;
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

  /** §audit PERF-05: keep polling this run while a live client watches it.
   * Reference-counted: N subscriptions require N unsubscribes before the
   * run stops being polled. */
  subscribe(runId: string): void {
    this.subscriptions.set(runId, (this.subscriptions.get(runId) ?? 0) + 1);
  }

  /** §audit PERF-05: drop one subscription (client disconnected). */
  unsubscribe(runId: string): void {
    const current = this.subscriptions.get(runId) ?? 0;
    if (current <= 1) {
      this.subscriptions.delete(runId);
      return;
    }
    this.subscriptions.set(runId, current - 1);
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

    let runIds: Set<string>;
    try {
      runIds = new Set([
        ...this.options.listActiveRunIds(),
        ...this.subscriptions.keys(),
      ]);
    } catch (error) {
      // Discovery itself can fail (e.g. the store closed under a test);
      // report and keep the timer armed.
      this.options.onPollError?.(
        '*',
        error instanceof Error ? error : new Error(String(error)),
      );
      return;
    }

    for (const runId of runIds) {
      try {
        this.pollRun(runId);
      } catch (error) {
        // A failing poll (e.g. the store closed under a test) must not
        // crash the process, spam output, or stop the timer. The durable
        // store is authoritative; SSE Last-Event-ID replay covers any
        // missed window, and the next tick retries this run.
        this.options.onPollError?.(
          runId,
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
  }

  private pollRun(runId: string): void {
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
    this.projector?.syncTo(runId, tail);

    if (tail <= cursor) return;

    this.projectAndFanThrough(
      runId,
      cursor,
      tail,
      MAX_EVENTS_PER_TICK,
      MAX_POLL_WORK_MS,
    );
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
