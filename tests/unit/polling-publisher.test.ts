import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqlitePollingPublisher } from '../../packages/application/src/polling-publisher.js';
import type { RuntimeDeliveryBroker } from '../../packages/application/src/runtime-delivery-broker.js';
import type { RuntimeEvent } from '../../packages/domain/src/runtime-event.js';
import type { RuntimeEventStore } from '../../packages/ports/src/index.js';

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

/** In-memory RuntimeEventStore with per-run controllable failure. */
class FakeStore implements RuntimeEventStore {
  readonly events = new Map<string, RuntimeEvent[]>();
  failLatestFor = new Set<string>();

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
    if (this.failLatestFor.has(runId)) throw new Error('store closed');
    return (this.events.get(runId) ?? []).filter((item) => item.streamSeq > afterStreamSeq).slice(0, limit);
  }
  latestSequence(runId: string): number {
    if (this.failLatestFor.has(runId)) throw new Error('store closed');
    return this.events.get(runId)?.at(-1)?.streamSeq ?? 0;
  }
}

/**
 * Fake broker with per-run controllable catch-up failure. The publisher's
 * contract is: report failures, never stop the timer, keep polling every
 * subscribed/active run every tick.
 */
class FakeBroker implements RuntimeDeliveryBroker {
  readonly listeners = new Set<(delivery: { event: RuntimeEvent; delta: Record<string, unknown> }) => void>();
  readonly fanout: RuntimeEvent[] = [];
  readonly catchUps = new Map<string, number>();
  readonly deliveredUpTo = new Map<string, number>();
  failCatchUpFor = new Set<string>();

  constructor(private readonly store: FakeStore) {}

  subscribe(listener: (delivery: { event: RuntimeEvent; delta: Record<string, unknown> }) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  publishThrough(_runId: string, _throughInclusive: number): number {
    return 0;
  }
  publishRange(_runId: string, _afterExclusive: number, _throughInclusive: number): number {
    return 0;
  }
  catchUpRun(runId: string, _throughInclusive?: number): number {
    if (this.failCatchUpFor.has(runId)) throw new Error('store closed');
    this.catchUps.set(runId, (this.catchUps.get(runId) ?? 0) + 1);
    const events = this.store.list(runId, this.deliveredUpTo.get(runId) ?? 0, 1000);
    for (const item of events) {
      for (const listener of [...this.listeners]) listener({ event: item, delta: {} });
      this.fanout.push(item);
      this.deliveredUpTo.set(runId, item.streamSeq);
    }
    return this.deliveredUpTo.get(runId) ?? 0;
  }
  seedAtTail(runId: string): number {
    return this.store.latestSequence(runId);
  }
  initializeCursorIfAbsent(runId: string, replayTail: number): number {
    if (!this.deliveredUpTo.has(runId)) this.deliveredUpTo.set(runId, replayTail);
    return this.deliveredUpTo.get(runId)!;
  }
  cursor(_runId: string): number {
    return 0;
  }
}

const store = new FakeStore();
const broker = new FakeBroker(store);
const errors: Array<{ runId: string; error: Error }> = [];
let activeRunIds: string[] = [];
let publisher: SqlitePollingPublisher;

beforeEach(() => {
  store.events.clear();
  store.failLatestFor.clear();
  broker.failCatchUpFor.clear();
  broker.fanout.length = 0;
  broker.catchUps.clear();
  errors.length = 0;
  activeRunIds = [];
  publisher = new SqlitePollingPublisher({
    broker,
    listActiveRunIds: () => activeRunIds,
    intervalMs: 1000,
    onPollError: (runId, error) => errors.push({ runId, error }),
  });
  vi.useFakeTimers();
});

afterEach(() => {
  publisher.stop();
  vi.useRealTimers();
});

describe('SqlitePollingPublisher resilience (§7.1)', () => {
  it('a failing run does not suppress the other runs and does not stop the timer', () => {
    activeRunIds = ['run-a', 'run-b'];
    publisher.start();

    // New events land after start; run-a's catch-up starts failing.
    store.events.set('run-a', [event('run-a', 1)]);
    store.events.set('run-b', [event('run-b', 1)]);
    broker.failCatchUpFor.add('run-a');
    vi.advanceTimersByTime(1000);

    // Only run-a reported; run-b was still polled and fanned.
    expect(errors).toEqual([{ runId: 'run-a', error: expect.any(Error) }]);
    expect(broker.fanout.map((item) => item.runId)).toEqual(['run-b']);

    // The timer is still alive: the next tick retries run-a.
    broker.failCatchUpFor.delete('run-a');
    vi.advanceTimersByTime(1000);
    expect(broker.fanout.map((item) => item.runId)).toEqual(['run-b', 'run-a']);
  });

  it('keeps the timer armed across many consecutive failures; only stop() clears it', () => {
    activeRunIds = ['run-a'];
    publisher.start();

    store.events.set('run-a', [event('run-a', 1)]);
    broker.failCatchUpFor.add('run-a');
    for (let tick = 0; tick < 5; tick += 1) {
      vi.advanceTimersByTime(1000);
    }
    expect(errors).toHaveLength(5);
    expect(errors.every((item) => item.runId === 'run-a')).toBe(true);

    // Explicit stop is the only thing that clears the timer.
    publisher.stop();
    vi.advanceTimersByTime(5000);
    expect(errors).toHaveLength(5);
  });
});

describe('SqlitePollingPublisher subscription ref-counting (§7.2)', () => {
  it('two subscribers require two unsubscribes before polling stops', () => {
    publisher.start();

    publisher.subscribe('run-x');
    publisher.subscribe('run-x');
    // First tick: a completed run (not active) with a watching client stays
    // polled; the subscription catch-up runs before the tick.
    expect(broker.catchUps.get('run-x')).toBe(2);
    vi.advanceTimersByTime(1000);

    store.events.set('run-x', [event('run-x', 1)]);
    vi.advanceTimersByTime(1000);
    expect(broker.fanout).toHaveLength(1);

    // One unsubscribe: still subscribed, so new events still fan.
    publisher.unsubscribe('run-x');
    store.events.set('run-x', [event('run-x', 1), event('run-x', 2)]);
    vi.advanceTimersByTime(1000);
    expect(broker.fanout.map((item) => item.streamSeq)).toEqual([1, 2]);

    // Second unsubscribe: no subscribers and not active — never polled again.
    publisher.unsubscribe('run-x');
    vi.advanceTimersByTime(1000);
    expect(broker.catchUps.get('run-x')).toBe(5);
    store.events.set('run-x', [event('run-x', 1), event('run-x', 2), event('run-x', 3)]);
    vi.advanceTimersByTime(1000);
    expect(broker.fanout.map((item) => item.streamSeq)).toEqual([1, 2]);
  });

  it('unsubscribe of a run with no subscription is a no-op', () => {
    publisher.start();
    expect(() => publisher.unsubscribe('run-y')).not.toThrow();
  });
});

describe('SqlitePollingPublisher poller resilience (§18.5)', () => {
  it('a transient discovery failure is reported and never stops the timer', () => {
    let discoveryCalls = 0;
    const localPublisher = new SqlitePollingPublisher({
      broker,
      listActiveRunIds: () => {
        discoveryCalls += 1;
        if (discoveryCalls === 1) throw new Error('store closed');
        return activeRunIds;
      },
      intervalMs: 1000,
      onPollError: (runId, error) => errors.push({ runId, error }),
    });
    localPublisher.start();

    // First tick: discovering the run set itself fails. The error is
    // reported with the '*' run id and the timer stays armed.
    store.events.set('run-discovery', [event('run-discovery', 1)]);
    activeRunIds = ['run-discovery'];
    vi.advanceTimersByTime(1000);
    expect(errors).toEqual([{ runId: '*', error: expect.any(Error) }]);
    expect(broker.fanout).toHaveLength(0);

    // Next tick: discovery recovers and the run is polled normally.
    vi.advanceTimersByTime(1000);
    expect(broker.fanout.map((item) => item.runId)).toEqual(['run-discovery']);
    localPublisher.stop();
  });

  it('a completed subscribed run keeps being polled every tick while subscribed', () => {
    publisher.start();
    // run-done is NOT active (completed) — only the live subscription keeps
    // it in the poll set.
    publisher.subscribe('run-done');
    expect(broker.catchUps.get('run-done')).toBe(1); // subscribe catch-up

    store.events.set('run-done', [event('run-done', 1), event('run-done', 2)]);
    vi.advanceTimersByTime(1000);
    expect(broker.fanout.map((item) => item.streamSeq)).toEqual([1, 2]);

    // Even with NO new events, the completed run is polled on every tick
    // (the catch-up is still invoked — a completed run can accrue durable
    // events through any writer, so polling must continue).
    const before = broker.catchUps.get('run-done')!;
    vi.advanceTimersByTime(1000);
    vi.advanceTimersByTime(1000);
    expect(broker.catchUps.get('run-done')).toBe(before + 2);

    // New events landing while subscribed still fan out.
    store.events.set('run-done', [event('run-done', 1), event('run-done', 2), event('run-done', 3)]);
    vi.advanceTimersByTime(1000);
    expect(broker.fanout.map((item) => item.streamSeq)).toEqual([1, 2, 3]);
    publisher.unsubscribe('run-done');
  });

  it('unsubscribing the last client stops extra completed-run polling', () => {
    publisher.start();
    publisher.subscribe('run-finished');
    store.events.set('run-finished', [event('run-finished', 1)]);
    vi.advanceTimersByTime(1000);
    expect(broker.fanout.map((item) => item.streamSeq)).toEqual([1]);

    // Last client leaves: the completed run is no longer polled at all.
    publisher.unsubscribe('run-finished');
    const frozen = broker.catchUps.get('run-finished')!;
    store.events.set('run-finished', [event('run-finished', 1), event('run-finished', 2), event('run-finished', 3)]);
    vi.advanceTimersByTime(3000);
    // No extra catch-ups ran and the new events never fanned out.
    expect(broker.catchUps.get('run-finished')).toBe(frozen);
    expect(broker.fanout.map((item) => item.streamSeq)).toEqual([1]);
  });
});
