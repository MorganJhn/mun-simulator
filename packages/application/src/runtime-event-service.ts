/**
 * Runtime event service (revision directive §5.1): appends lifecycle events
 * to the durable store and fans them out in-process. The store is the source
 * of truth; publication is an optimization (§10.2).
 */
import type { LivePublisher, RuntimeEventStore } from '../../ports/src/index.js';
import type { ControlEventType, NewRuntimeEvent, RuntimeEvent } from '../../domain/src/runtime-event.js';

export class RuntimeEventService {
  /** Per-run watermark of events already fanned out in this process. */
  private readonly published = new Map<string, number>();

  constructor(readonly store: RuntimeEventStore, private readonly publisher: LivePublisher) {}

  latestSeq(runId: string): number { return this.store.latestSequence(runId); }

  /** Subscribe to every event fanned out in this process (§10.2). */
  subscribe(listener: (event: RuntimeEvent) => void): () => void { return this.publisher.on(listener); }

  emit(input: NewRuntimeEvent): RuntimeEvent {
    const event = this.store.append(input);
    this.publish(event);
    return event;
  }

  /** §corrective S1: append a durable event WITHOUT fanning it out. The
   * caller publishes it via publishStaged() once every FK dependency the
   * live projection references (e.g. the step_attempts row) is committed in
   * the surrounding transaction — a live listener that folds the event into
   * the projection before its referenced rows exist would fail the moment
   * write and leave a permanently skipped sequence. */
  append(input: NewRuntimeEvent): RuntimeEvent { return this.store.append(input); }

  /** §corrective S1: fan out an event previously appended via append() and
   * advance the process watermark. */
  publishStaged(event: RuntimeEvent): void { this.publish(event); }

  emitMany(inputs: NewRuntimeEvent[]): RuntimeEvent[] {
    const events = this.store.appendMany(inputs);
    for (const event of events) this.publish(event);
    return events;
  }

  /**
   * §ARCH-06: seed the in-process publication cursor at the store tail —
   * nothing is published. Events committed before this process connected
   * are intentionally NOT live-fanned-out; subscribers observe them via
   * durable SSE replay from the store. Returns the tail sequence.
   */
  seedPublicationCursorAtTail(runId: string): number {
    const tail = this.store.latestSequence(runId);
    this.published.set(runId, tail);
    return tail;
  }

  /**
   * §ARCH-06: publish every stored event after the process watermark.
   * The first call per run seeds the cursor at the current tail (see
   * seedPublicationCursorAtTail) — the run's pre-connection history is
   * left to durable replay — then fans out everything committed since.
   */
  catchUpFrom(runId: string): void {
    const watermark = this.published.get(runId) ?? this.seedPublicationCursorAtTail(runId);
    for (const event of this.store.list(runId, watermark, 1000)) this.publish(event);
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
      payload: { action: eventType.replace(/^control\./, ''), requestId },
    });
  }

  private publish(event: RuntimeEvent): void {
    this.publisher.publish(event);
    this.published.set(event.runId, event.streamSeq);
  }
}
