/**
 * §corrective S2: received-vs-applied SSE acknowledgement semantics.
 *
 * The reconnect cursor must be the highest runtime sequence whose COMPLETE
 * envelope effects (moment patches + signal invalidations) have been applied
 * locally. Regression scenario: receive N → disconnect before the buffered
 * flush → reconnect → N is still applied exactly once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveEnvelopeSink } from '../../apps/web/src/api/live-envelope-sink.js';
import type { LiveUpdateEnvelope, StreamMoment } from '../../apps/web/src/types.js';

function envelope(seq: number, kind: 'added' | 'updated' = 'added', signals: string[] = []): LiveUpdateEnvelope {
  const moment: StreamMoment = {
    id: `smo_test_${seq}`,
    runId: 'run_test',
    firstStreamSeq: seq,
    lastStreamSeq: seq,
    revision: 1,
    projectionVersion: 4,
    kind: 'proceeding',
    hierarchyLevel: 'secondary',
    visibility: 'public',
    status: 'completed',
    title: `Moment ${seq}`,
    metadata: {},
    startedAt: '2026-08-08T00:00:00.000Z',
    completedAt: '2026-08-08T00:00:00.000Z',
  };
  return {
    runId: 'run_test',
    streamSeq: seq,
    occurredAt: '2026-08-08T00:00:00.000Z',
    runtimeEvent: {} as LiveUpdateEnvelope['runtimeEvent'],
    momentDelta: { kind, moment },
    signals: signals as LiveUpdateEnvelope['signals'],
  };
}

describe('LiveEnvelopeSink (§corrective S2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('receive N → disconnect before buffered flush → reconnect: N applied exactly once', () => {
    const patches: StreamMoment[][] = [];
    const invalidated: string[][] = [];
    const sink = new LiveEnvelopeSink({
      patchMoments: (batch) => patches.push(batch),
      scheduleInvalidations: (signals) => invalidated.push(signals.map(String)),
      flushInvalidations: () => {
        // In the App wiring the pending invalidations run now; the sink
        // contract only requires the callback to be invoked.
        invalidated.push(['__flushed__']);
      },
    });

    // Receive N while the effects are still buffered (no timers advanced).
    sink.onEnvelope(envelope(42, 'added', ['motion.updated']));
    expect(sink.reconnectCursor).toBe(0); // NOT advanced on receive
    expect(patches).toHaveLength(0); // buffered, not yet applied

    // Disconnect: the sink drains synchronously and advances the cursor.
    sink.drain();
    expect(patches).toHaveLength(1);
    expect(patches[0]!.map((m) => m.id)).toEqual(['smo_test_42']);
    expect(invalidated).toContainEqual(['__flushed__']);
    expect(sink.reconnectCursor).toBe(42);

    // Reconnect: the server replays (42, tail] — duplicates at or below the
    // watermark are dropped, so N's effects run exactly once.
    sink.onEnvelope(envelope(42, 'added', ['motion.updated']));
    sink.onEnvelope(envelope(43, 'added'));
    expect(patches).toHaveLength(1); // 42 not re-applied
    expect(sink.reconnectCursor).toBe(42); // cursor still the drained watermark
  });

  it('a normal buffered flush applies the batch, and the cursor only advances on drain', () => {
    const patches: StreamMoment[][] = [];
    const sink = new LiveEnvelopeSink({ patchMoments: (batch) => patches.push(batch), scheduleInvalidations: () => {}, flushInvalidations: () => {} });
    sink.onEnvelope(envelope(10));
    sink.onEnvelope(envelope(11));
    vi.advanceTimersByTime(250); // debounce fires → one coalesced batch
    expect(patches).toHaveLength(1);
    expect(patches[0]!.map((m) => m.id)).toEqual(['smo_test_10', 'smo_test_11']);
    // The applied watermark lags until a disconnect drain — the cursor is
    // only ever read at reconnect time, after drain().
    expect(sink.reconnectCursor).toBe(0);
    sink.drain();
    expect(sink.reconnectCursor).toBe(11);
  });

  it('replay and duplicate envelopes are deduplicated exactly-once (ordering is the server contract)', () => {
    const patches: StreamMoment[][] = [];
    const sink = new LiveEnvelopeSink({ patchMoments: (batch) => patches.push(batch), scheduleInvalidations: () => {}, flushInvalidations: () => {} });
    sink.onEnvelope(envelope(5));
    sink.onEnvelope(envelope(3)); // stale duplicate
    sink.onEnvelope(envelope(5)); // duplicate replay
    sink.onEnvelope(envelope(7));
    sink.drain();
    expect(patches.flat().map((m) => m.id)).toEqual(['smo_test_5', 'smo_test_7']);
    expect(sink.reconnectCursor).toBe(7);
  });

  it('dispose stops accepting envelopes and clears the pending timer', () => {
    const patches: StreamMoment[][] = [];
    const sink = new LiveEnvelopeSink({ patchMoments: (batch) => patches.push(batch), scheduleInvalidations: () => {}, flushInvalidations: () => {} });
    sink.onEnvelope(envelope(1));
    sink.dispose();
    vi.advanceTimersByTime(1000);
    expect(patches).toHaveLength(0); // timer cleared
    sink.onEnvelope(envelope(2));
    sink.drain();
    expect(patches).toHaveLength(0); // disposed sink ignores everything
  });
});
