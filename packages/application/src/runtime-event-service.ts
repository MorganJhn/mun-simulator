/**
 * Runtime event service (revision directive §5.1, post-9afd2cc §1-§2).
 *
 * Durable runtime_events are authoritative. Live publication is retryable
 * delivery. `published` is a CONTIGUOUS process-local publication high-water:
 * this service never publishes sequence N before every durable event in the
 * process's delivery interval below N has been published in order.
 */
import type { LivePublisher, RuntimeEventStore } from '../../ports/src/index.js';
import type {
  ControlEventType,
  NewRuntimeEvent,
  RuntimeEvent,
} from '../../domain/src/runtime-event.js';

const PUBLISH_PAGE_SIZE = 1000;

export class RuntimeEventService {
  /**
   * Highest contiguous runtime sequence this service has handed to the
   * LivePublisher for each run.
   *
   * This is NOT a "largest seen" watermark.
   */
  private readonly published = new Map<string, number>();

  constructor(
    readonly store: RuntimeEventStore,
    private readonly publisher: LivePublisher,
  ) {}

  latestSeq(runId: string): number {
    return this.store.latestSequence(runId);
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    return this.publisher.on(listener);
  }

  emit(input: NewRuntimeEvent): RuntimeEvent {
    const event = this.store.append(input);
    this.publish(event);
    return event;
  }

  /** Append without publication when projection dependencies are not ready. */
  append(input: NewRuntimeEvent): RuntimeEvent {
    return this.store.append(input);
  }

  /** Publish an event previously appended via append(). */
  publishStaged(event: RuntimeEvent): void {
    this.publish(event);
  }

  emitMany(inputs: NewRuntimeEvent[]): RuntimeEvent[] {
    const events = this.store.appendMany(inputs);
    const last = events.at(-1);
    if (last !== undefined) this.publish(last);
    return events;
  }

  /**
   * Seed a restarted process at the current durable tail without publishing
   * historical events. Historical delivery belongs to SSE durable replay.
   */
  seedPublicationCursorAtTail(runId: string): number {
    const tail = this.store.latestSequence(runId);
    this.published.set(runId, tail);
    return tail;
  }

  /**
   * Publish the durable range (afterExclusive, throughInclusive] in strict
   * stream_seq order, paging until the captured target is reached.
   */
  publishStoredRange(
    runId: string,
    afterExclusive: number,
    throughInclusive: number,
  ): number {
    const durableTail = this.store.latestSequence(runId);
    const target = Math.min(throughInclusive, durableTail);

    const known = this.published.get(runId);
    let cursor = known === undefined
      ? afterExclusive
      : Math.max(afterExclusive, known);

    if (cursor >= target) {
      if (known === undefined) this.published.set(runId, cursor);
      return cursor;
    }

    while (cursor < target) {
      const pageLimit = Math.min(PUBLISH_PAGE_SIZE, target - cursor);
      const page = this.store.list(runId, cursor, pageLimit);

      if (page.length === 0) {
        // Never manufacture progress across a missing durable row.
        break;
      }

      for (const event of page) {
        if (event.streamSeq > target) break;

        const expected = cursor + 1;
        if (event.streamSeq !== expected) {
          // Never certify/publish across a durable sequence gap.
          return cursor;
        }

        this.publisher.publish(event);
        cursor = event.streamSeq;
        this.published.set(runId, cursor);
      }
    }

    return cursor;
  }

  /**
   * Catch up from this process's contiguous publication high-water to a
   * captured durable tail. The entire interval is paged; one 1000-row page
   * is not sufficient.
   */
  catchUpFrom(runId: string): void {
    const known = this.published.get(runId);

    if (known === undefined) {
      // Restart semantics: old history is SSE replay history.
      this.seedPublicationCursorAtTail(runId);
      return;
    }

    const tail = this.store.latestSequence(runId);
    this.publishStoredRange(runId, known, tail);
  }

  runStatusChanged(runId: string, from: string, to: string): RuntimeEvent {
    return this.emit({
      runId,
      eventType: 'run.status_changed',
      authority: 'observational',
      visibility: 'system',
      channel: 'control',
      status: to,
      summary: `Run status changed from ${from} to ${to}.`,
      payload: { from, to },
    });
  }

  controlRequested(runId: string, eventType: ControlEventType, requestId: string): RuntimeEvent {
    return this.emit({
      runId,
      eventType,
      authority: 'observational',
      visibility: 'system',
      channel: 'control',
      summary: `${eventType} accepted.`,
      payload: {
        action: eventType.replace(/^control\./, ''),
        requestId,
      },
    });
  }

  /**
   * Publish one newly observed event. Once a local high-water exists, every
   * later publication gap-fills from that high-water.
   */
  private publish(event: RuntimeEvent): void {
    const known = this.published.get(event.runId);
    const afterExclusive = known ?? (event.streamSeq - 1);

    this.publishStoredRange(
      event.runId,
      afterExclusive,
      event.streamSeq,
    );
  }
}
