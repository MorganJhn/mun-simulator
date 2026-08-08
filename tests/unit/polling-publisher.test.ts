import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqlitePollingPublisher } from '../../packages/application/src/polling-publisher.js';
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

/**
 * In-memory RuntimeEventStore with per-run controllable failure.
 *
 * Note: the publisher seeds delivery cursors at the current tail on start,
 * so events appended BEFORE start() are history (delivered by SSE replay,
 * never live polling). Tests must append events AFTER start() to observe
 * fanout.
 */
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

/** Fake projector that can be made to throw once. */
class FakeProjector {
  syncedThrough = new Map<string, number>();
  failOnce = false;
  syncTo(runId: string, upto: number): void {
    if (this.failOnce) {
      this.failOnce = false;
      throw new Error('projection failure');
    }
    this.syncedThrough.set(runId, upto);
  }
}

const store = new FakeStore();
const projector = new FakeProjector();
const errors: Array<{ runId: string; error: Error }> = [];
let activeRunIds: string[] = [];
let publisher: SqlitePollingPublisher;

beforeEach(() => {
  store.events.clear();
  store.failLatestFor.clear();
  projector.failOnce = false;
  projector.syncedThrough.clear();
  errors.length = 0;
  activeRunIds = [];
  publisher = new SqlitePollingPublisher({
    store,
    listActiveRunIds: () => activeRunIds,
    intervalMs: 1000,
    onPollError: (runId, error) => errors.push({ runId, error }),
  });
  publisher.attachProjector(projector as unknown as CommitteeStreamProjector);
  vi.useFakeTimers();
});

afterEach(() => {
  publisher.stop();
  vi.useRealTimers();
});

describe('SqlitePollingPublisher resilience (§7.1)', () => {
  it('a failing run does not suppress the other runs and does not stop the timer', () => {
    activeRunIds = ['run-a', 'run-b'];
    const fanout: RuntimeEvent[] = [];
    publisher.on((item) => fanout.push(item));
    publisher.start();

    // New events land after start; run-a's store reads start failing.
    store.events.set('run-a', [event('run-a', 1)]);
    store.events.set('run-b', [event('run-b', 1)]);
    store.failLatestFor.add('run-a');
    vi.advanceTimersByTime(1000);

    // Only run-a reported; run-b was still polled and fanned.
    expect(errors).toEqual([{ runId: 'run-a', error: expect.any(Error) }]);
    expect(fanout.map((item) => item.runId)).toEqual(['run-b']);

    // The timer is still alive: the next tick retries run-a.
    store.failLatestFor.delete('run-a');
    vi.advanceTimersByTime(1000);
    expect(fanout.map((item) => item.runId)).toEqual(['run-b', 'run-a']);
  });

  it('keeps the timer armed across many consecutive failures; only stop() clears it', () => {
    activeRunIds = ['run-a'];
    publisher.start();

    store.events.set('run-a', [event('run-a', 1)]);
    store.failLatestFor.add('run-a');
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

  it('a projection failure is reported and the run is retried next tick', () => {
    activeRunIds = ['run-a'];
    const fanout: RuntimeEvent[] = [];
    publisher.on((item) => fanout.push(item));
    publisher.start();

    store.events.set('run-a', [event('run-a', 1)]);
    projector.failOnce = true;
    vi.advanceTimersByTime(1000);
    expect(errors).toHaveLength(1);
    expect(fanout).toHaveLength(0);

    // Next tick: projection succeeds, the event is fanned.
    vi.advanceTimersByTime(1000);
    expect(fanout).toHaveLength(1);
    expect(fanout[0]!.streamSeq).toBe(1);
  });
});

describe('SqlitePollingPublisher subscription ref-counting (§7.2)', () => {
  it('two subscribers require two unsubscribes before polling stops', () => {
    const fanout: RuntimeEvent[] = [];
    publisher.on((item) => fanout.push(item));
    publisher.start();

    publisher.subscribe('run-x');
    publisher.subscribe('run-x');
    // First tick seeds the delivery cursor at the (empty) tail; a completed
    // run (not active) with a watching client stays polled.
    vi.advanceTimersByTime(1000);

    store.events.set('run-x', [event('run-x', 1)]);
    vi.advanceTimersByTime(1000);
    expect(fanout).toHaveLength(1);

    // One unsubscribe: still subscribed, so new events still fan.
    publisher.unsubscribe('run-x');
    store.events.set('run-x', [event('run-x', 1), event('run-x', 2)]);
    vi.advanceTimersByTime(1000);
    expect(fanout.map((item) => item.streamSeq)).toEqual([1, 2]);

    // Second unsubscribe: no subscribers and not active — never polled again.
    publisher.unsubscribe('run-x');
    store.events.set('run-x', [event('run-x', 1), event('run-x', 2), event('run-x', 3)]);
    vi.advanceTimersByTime(1000);
    expect(fanout.map((item) => item.streamSeq)).toEqual([1, 2]);
  });

  it('unsubscribe of a run with no subscription is a no-op', () => {
    publisher.start();
    expect(() => publisher.unsubscribe('run-y')).not.toThrow();
  });
});
