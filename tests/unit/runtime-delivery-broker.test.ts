import { describe, expect, it } from 'vitest';
import { SqliteRuntimeDeliveryBroker, type RuntimeDelivery } from '../../packages/application/src/runtime-delivery-broker.js';
import { RuntimeEventService } from '../../packages/application/src/runtime-event-service.js';
import type { RuntimeEvent } from '../../packages/domain/src/runtime-event.js';
import type { RuntimeEventStore } from '../../packages/ports/src/index.js';
import type { CommitteeStreamProjector } from '../../packages/application/src/stream-projector.js';

function event(runId: string, streamSeq: number): RuntimeEvent {
  return {
    id: `${runId}-${streamSeq}`,
    runId,
    streamSeq,
    eventType: 'test.event',
    authority: 'observational',
    visibility: 'system',
    channel: 'technical',
    occurredAt: new Date().toISOString(),
    payload: {},
  };
}

class FakeStore implements RuntimeEventStore {
  readonly events = new Map<string, RuntimeEvent[]>();
  append(_input: Parameters<RuntimeEventStore['append']>[0]): RuntimeEvent {
    throw new Error('not used');
  }
  appendMany(): RuntimeEvent[] {
    throw new Error('not used');
  }
  ensureRun(): void {
    throw new Error('not used');
  }
  list(runId: string, afterStreamSeq: number, limit: number): RuntimeEvent[] {
    return (this.events.get(runId) ?? []).filter((item) => item.streamSeq > afterStreamSeq).slice(0, limit);
  }
  latestSequence(runId: string): number {
    return this.events.get(runId)?.at(-1)?.streamSeq ?? 0;
  }
}

class AppendableFakeStore extends FakeStore {
  append(input: Parameters<RuntimeEventStore['append']>[0]): RuntimeEvent {
    const events = this.events.get(input.runId) ?? [];
    const appended = event(input.runId, events.length + 1);
    this.events.set(input.runId, [...events, appended]);
    return appended;
  }
}

/** Records every projector application; can fail the first application. */
class FakeProjector {
  applied: Array<{ runId: string; streamSeq: number }> = [];
  failNext = false;
  applyForSse = (eventToApply: RuntimeEvent): Record<string, unknown> => {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('projection failure');
    }
    this.applied.push({ runId: eventToApply.runId, streamSeq: eventToApply.streamSeq });
    return { streamSeq: eventToApply.streamSeq };
  };
}

function setup() {
  const store = new FakeStore();
  const projector = new FakeProjector();
  const broker = new SqliteRuntimeDeliveryBroker(store);
  broker.attachProjector(projector as unknown as CommitteeStreamProjector);
  const delivered: RuntimeDelivery[] = [];
  broker.subscribe((delivery) => delivered.push(delivery));
  return { store, projector, broker, delivered };
}

describe('SqliteRuntimeDeliveryBroker (§8)', () => {
  it('does not publish an appended event until its outer transaction commits', () => {
    const store = new AppendableFakeStore();
    const broker = new SqliteRuntimeDeliveryBroker(store);
    const delivered: RuntimeDelivery[] = [];
    broker.subscribe((delivery) => delivered.push(delivery));
    const callbacks: Array<() => void> = [];
    const spine = new RuntimeEventService(store, broker, { afterCommit: (callback) => callbacks.push(callback) });

    spine.emit({ runId: 'run-a', eventType: 'test.event', authority: 'observational', visibility: 'system', channel: 'technical', payload: {} });
    expect(delivered).toEqual([]);

    for (const callback of callbacks) callback();
    expect(delivered.map((item) => item.event.streamSeq)).toEqual([1]);
  });

  it('publishThrough delivers the arriving event and contiguous above, in order', () => {
    const { store, broker, delivered } = setup();
    store.events.set('run-a', [event('run-a', 1), event('run-a', 2), event('run-a', 3)]);

    const cursor = broker.publishThrough('run-a', 3);

    expect(cursor).toBe(3);
    expect(delivered.map((item) => item.event.streamSeq)).toEqual([3]);
    // History below the arriving event is SSE replay territory.
    expect(broker.cursor('run-a')).toBe(3);

    // A second arriving event fans immediately.
    store.events.set('run-a', [event('run-a', 1), event('run-a', 2), event('run-a', 3), event('run-a', 4)]);
    broker.publishThrough('run-a', 4);
    expect(delivered.map((item) => item.event.streamSeq)).toEqual([3, 4]);
  });

  it('catchUpRun with no cursor seeds at the tail: history is never fanned', () => {
    const { store, broker, delivered } = setup();
    store.events.set('run-a', [event('run-a', 1), event('run-a', 2)]);

    const cursor = broker.catchUpRun('run-a');

    expect(cursor).toBe(2);
    expect(delivered).toHaveLength(0);

    // New durable events after the seed fan on the next catch-up.
    store.events.set('run-a', [event('run-a', 1), event('run-a', 2), event('run-a', 3)]);
    broker.catchUpRun('run-a');
    expect(delivered.map((item) => item.event.streamSeq)).toEqual([3]);
  });

  it('initializes an absent cursor at a captured replay tail and catches later events', () => {
    const { store, broker, delivered } = setup();
    store.events.set('run-a', [event('run-a', 1), event('run-a', 2), event('run-a', 3)]);

    // An SSE connection captured tail 2. Another process committed 3 before
    // this process began its first catch-up.
    broker.initializeCursorIfAbsent('run-a', 2);
    broker.catchUpRun('run-a');

    expect(delivered.map((item) => item.event.streamSeq)).toEqual([3]);
  });

  it('never delivers across a durable sequence gap; retry delivers once the gap fills', () => {
    const { store, broker, delivered } = setup();
    // Cursor established at 1 by normal delivery.
    store.events.set('run-a', [event('run-a', 1)]);
    broker.publishThrough('run-a', 1);
    expect(delivered.map((item) => item.event.streamSeq)).toEqual([1]);

    // Durable events 3,4 appear but 2 is missing: nothing above the gap may
    // be delivered.
    store.events.set('run-a', [event('run-a', 1), event('run-a', 3), event('run-a', 4)]);
    const cursor = broker.catchUpRun('run-a');

    expect(cursor).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(broker.cursor('run-a')).toBe(1);

    // Gap fills (durable append of 2): the next catch-up delivers 2..4.
    store.events.set('run-a', [event('run-a', 1), event('run-a', 2), event('run-a', 3), event('run-a', 4)]);
    broker.catchUpRun('run-a');
    expect(delivered.map((item) => item.event.streamSeq)).toEqual([1, 2, 3, 4]);
  });

  it('a projection failure blocks advance and fanout; the next catch-up retries', () => {
    const { store, projector, broker, delivered } = setup();
    store.events.set('run-a', [event('run-a', 1)]);

    projector.failNext = true;
    const cursor = broker.publishThrough('run-a', 1);

    expect(cursor).toBe(0);
    expect(delivered).toHaveLength(0);
    expect(broker.cursor('run-a')).toBe(0);

    broker.catchUpRun('run-a');
    expect(delivered.map((item) => item.event.streamSeq)).toEqual([1]);
    expect(projector.applied).toEqual([{ runId: 'run-a', streamSeq: 1 }]);
  });

  it('publishRange delivers (after, through] from an explicit caller tail', () => {
    const { store, broker, delivered } = setup();
    store.events.set('run-a', [event('run-a', 1), event('run-a', 2), event('run-a', 3), event('run-a', 4)]);

    const cursor = broker.publishRange('run-a', 1, 4);

    expect(cursor).toBe(4);
    expect(delivered.map((item) => item.event.streamSeq)).toEqual([2, 3, 4]);
  });

  it('a failing listener never stalls delivery to other listeners or the cursor', () => {
    const { store, broker, delivered } = setup();
    broker.subscribe(() => {
      throw new Error('listener failure');
    });
    store.events.set('run-a', [event('run-a', 1)]);

    const cursor = broker.publishThrough('run-a', 1);

    expect(cursor).toBe(1);
    expect(delivered.map((item) => item.event.streamSeq)).toEqual([1]);
  });
});
