/**
 * Cross-process live delivery (remediation addendum §11; post-9afd2cc §4).
 *
 * `RuntimeEventService` fans events out in-process only; a worker process
 * that appends events would never reach the API process's SSE clients.
 * This polling service discovers durable tails for active/subscribed runs
 * and asks the RuntimeDeliveryBroker to catch each run up — the broker
 * owns the delivery cursor, projection application, and ordered fanout.
 *
 * Failure isolation: a transient error in one run's poll must never stop
 * the timer or suppress the other runs. Only an explicit `stop()` clears
 * the interval; per-run failures are reported through `onPollError` and
 * retried on the next tick.
 */
import type { RuntimeDeliveryBroker } from './runtime-delivery-broker.js';

export class SqlitePollingPublisher {
  /** Explicitly subscribed run ids (live SSE clients) with a reference
   * count: two clients watching one run keep it subscribed until BOTH
   * disconnect. A completed run with a watching client stays polled; a run
   * nobody watches and that is not executing is never polled again. */
  private readonly subscriptions = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(
    private readonly options: {
      broker: RuntimeDeliveryBroker;
      /** Active run ids (running/paused/stopping) — the only historical
       * population the poll ever scans. */
      listActiveRunIds: () => string[];
      intervalMs?: number;
      /** Per-run poll failure hook. The error is reported here and the
       * next tick retries the run; it never stops the timer. */
      onPollError?: (runId: string, error: Error) => void;
    },
  ) {}

  /** §audit PERF-05: keep polling this run while a live client watches it.
   * Reference-counted: N subscriptions require N unsubscribes before the
   * run stops being polled. */
  subscribe(runId: string, replayTail?: number): void {
    if (replayTail !== undefined) this.options.broker.initializeCursorIfAbsent(runId, replayTail);
    this.options.broker.catchUpRun(runId);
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
    this.options.broker.catchUpRun(runId);
  }
}
