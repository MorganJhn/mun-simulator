/**
 * Runtime event service (revision directive §5.1, post-9afd2cc §1-§2).
 *
 * Durable runtime_events are authoritative. This service owns the DURABLE
 * APPEND API only; ordered publication, projection application, and local
 * fanout are owned by the RuntimeDeliveryBroker (§8 of the overnight plan).
 * The broker's process cursor is the single delivery high-water — there is
 * no second `published` map here anymore.
 */
import type { RuntimeEventStore } from '../../ports/src/index.js';
import type {
  ControlEventType,
  NewRuntimeEvent,
  RuntimeEvent,
} from '../../domain/src/runtime-event.js';
import type { RuntimeDeliveryBroker } from './runtime-delivery-broker.js';

export class RuntimeEventService {
  constructor(
    readonly store: RuntimeEventStore,
    private readonly delivery: RuntimeDeliveryBroker,
    private readonly transactionHost?: { afterCommit(callback: () => void): void },
  ) {}

  latestSeq(runId: string): number {
    return this.store.latestSequence(runId);
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    return this.delivery.subscribe(({ event }) => listener(event));
  }

  emit(input: NewRuntimeEvent): RuntimeEvent {
    const event = this.store.append(input);
    this.publishStaged(event);
    return event;
  }

  /** Append without publication when projection dependencies are not ready. */
  append(input: NewRuntimeEvent): RuntimeEvent {
    return this.store.append(input);
  }

  /** Publish an event previously appended via append(). */
  publishStaged(event: RuntimeEvent): void {
    this.afterCommit(() => this.delivery.publishThrough(event.runId, event.streamSeq));
  }

  emitMany(inputs: NewRuntimeEvent[]): RuntimeEvent[] {
    const events = this.store.appendMany(inputs);
    const last = events.at(-1);
    if (last !== undefined) this.afterCommit(() => this.delivery.publishThrough(last.runId, last.streamSeq));
    return events;
  }

  /**
   * Publish the durable range (afterExclusive, throughInclusive] in strict
   * stream_seq order. The broker's own cursor makes `afterExclusive`
   * advisory (the caller captured the tail before its own commit); delivery
   * always continues from the broker cursor.
   */
  publishStoredRange(
    runId: string,
    afterExclusive: number,
    throughInclusive: number,
  ): number {
    return this.delivery.publishRange(runId, afterExclusive, throughInclusive);
  }

  /**
   * Catch up from this process's contiguous delivery high-water to the
   * durable tail.
   */
  catchUpFrom(runId: string): void {
    this.delivery.catchUpRun(runId);
  }

  /**
   * Seed a restarted process at the current durable tail without publishing
   * historical events. Historical delivery belongs to SSE durable replay.
   */
  seedPublicationCursorAtTail(runId: string): number {
    return this.delivery.seedAtTail(runId);
  }

  private afterCommit(callback: () => void): void {
    if (this.transactionHost === undefined) callback();
    else this.transactionHost.afterCommit(callback);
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
}
