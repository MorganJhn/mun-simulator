/**
 * RuntimeDeliveryBroker — the ONE process-local owner of ordered delivery.
 *
 * Consolidates the two delivery high-waters that previously lived apart:
 * - `RuntimeEventService.published` (append-time publication), and
 * - `SqlitePollingPublisher.cursors` (poll-time publication).
 *
 * This broker owns the process delivery cursor per run and the ordered
 * local fanout. For every delivered event it applies the stream projector
 * EXACTLY ONCE (for delivery) and ships the resulting `RuntimeDelivery`
 * (event + moment delta) to subscribers. Nothing else may call the
 * projector for the live edge:
 *
 *   durable event sequence -> projection application -> ordered fanout -> cursor
 *
 * Invariants:
 * - the cursor never advances across a durable sequence gap (a missing
 *   lower event blocks delivery; the next catch-up retries);
 * - the cursor never advances across a projection application failure (the
 *   event is not fanned; the next catch-up retries from the same offset);
 * - a listener failure never stalls delivery of subsequent events;
 * - history below a freshly seeded cursor is delivered by SSE durable
 *   replay, never by this broker.
 */
import type { RuntimeEventStore } from '../../ports/src/index.js';
import type { RuntimeEvent } from '../../domain/src/runtime-event.js';
import type { CommitteeStreamProjector, MomentDelta } from './stream-projector.js';

export type { MomentDelta };

export interface RuntimeDelivery {
  event: RuntimeEvent;
  delta: MomentDelta;
}

export interface RuntimeDeliveryBroker {
  subscribe(listener: (delivery: RuntimeDelivery) => void): () => void;
  /** Deliver the just-appended event and everything contiguous above the
   * process cursor, ending at `throughInclusive`. With no cursor yet, the
   * broker seeds just behind `throughInclusive` (the arriving event IS new;
   * older history is SSE replay territory). */
  publishThrough(runId: string, throughInclusive: number): number;
  /** Deliver the durable range (afterExclusive, throughInclusive] when the
   * caller captured the tail itself (step-committer ordering path). */
  publishRange(runId: string, afterExclusive: number, throughInclusive: number): number;
  /** Catch the run up to the durable tail (or an explicit target) from the
   * current cursor. With no cursor yet, seed at the tail (history is SSE
   * replay territory) and deliver nothing. */
  catchUpRun(runId: string, throughInclusive?: number): number;
  /** Seed the process cursor at the current durable tail. */
  seedAtTail(runId: string): number;
  /** Set an absent cursor to an already-captured replay tail. Never moves an
   * existing cursor backward. */
  initializeCursorIfAbsent(runId: string, replayTail: number): number;
  /** Highest contiguous stream_seq delivered by this process. */
  cursor(runId: string): number;
  /** Wiring hook for the concrete broker's projector (spine<->projector
   * construction cycle). Custom brokers may omit it. */
  attachProjector?(projector: CommitteeStreamProjector): void;
}

const DELIVERY_PAGE_SIZE = 1000;

export class SqliteRuntimeDeliveryBroker implements RuntimeDeliveryBroker {
  private readonly listeners = new Set<(delivery: RuntimeDelivery) => void>();
  private readonly cursors = new Map<string, number>();
  private projector: CommitteeStreamProjector | undefined;

  constructor(private readonly store: RuntimeEventStore) {}

  /** The projector is wired after construction (spine <-> projector cycle). */
  attachProjector(projector: CommitteeStreamProjector): void {
    this.projector = projector;
  }

  subscribe(listener: (delivery: RuntimeDelivery) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  cursor(runId: string): number {
    return this.cursors.get(runId) ?? 0;
  }

  seedAtTail(runId: string): number {
    const tail = this.store.latestSequence(runId);
    this.cursors.set(runId, tail);
    return tail;
  }

  initializeCursorIfAbsent(runId: string, replayTail: number): number {
    if (!this.cursors.has(runId)) this.cursors.set(runId, replayTail);
    return this.cursor(runId);
  }

  publishThrough(runId: string, throughInclusive: number): number {
    if (!this.cursors.has(runId)) {
      // The arriving event is new: start just behind it so it is delivered.
      // Anything below that is pre-existing history (SSE replay territory).
      this.cursors.set(runId, Math.max(0, throughInclusive - 1));
    }
    return this.advance(runId, throughInclusive);
  }

  publishRange(runId: string, afterExclusive: number, throughInclusive: number): number {
    const known = this.cursors.get(runId);
    if (known === undefined) this.cursors.set(runId, afterExclusive);
    return this.advance(runId, throughInclusive);
  }

  catchUpRun(runId: string, throughInclusive?: number): number {
    if (!this.cursors.has(runId)) {
      // Restart semantics: old history is SSE replay history, never a live
      // delivery flood.
      this.seedAtTail(runId);
    }
    const target = throughInclusive ?? this.store.latestSequence(runId);
    return this.advance(runId, target);
  }

  private advance(runId: string, throughInclusive: number): number {
    let cursor = this.cursors.get(runId) ?? 0;

    while (cursor < throughInclusive) {
      const remaining = throughInclusive - cursor;
      const page = this.store.list(runId, cursor, Math.min(DELIVERY_PAGE_SIZE, remaining));
      if (page.length === 0) break;

      for (const event of page) {
        if (event.streamSeq > throughInclusive) break;

        const expected = cursor + 1;
        if (event.streamSeq !== expected) {
          // Never deliver across a durable sequence gap.
          return cursor;
        }

        let delta: MomentDelta = {};
        if (this.projector !== undefined) {
          try {
            delta = this.projector.applyForSse(event);
          } catch {
            // Projection failure: do not advance, do not fan. The next
            // catch-up retries from the same offset.
            return cursor;
          }
        }

        cursor = event.streamSeq;
        this.cursors.set(runId, cursor);

        const delivery: RuntimeDelivery = { event, delta };
        for (const listener of [...this.listeners]) {
          try {
            listener(delivery);
          } catch {
            // A listener failure must never stall delivery.
          }
        }
      }
    }

    return cursor;
  }
}
