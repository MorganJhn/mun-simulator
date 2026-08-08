/**
 * §corrective S2: received-vs-applied live envelope tracking.
 *
 * The reconnect cursor must be the highest runtime sequence whose COMPLETE
 * envelope effects (moment patches + signal invalidations) have been applied
 * locally — never the raw receive cursor. Envelope effects are coalesced
 * into debounced batches (a connect replay re-renders the whole stream view
 * otherwise); a disconnect mid-buffer must drain everything synchronously
 * BEFORE the reconnect cursor advances, so a recreated EventSource opened
 * with `?after=<cursor>` replays only what was truly lost, and replayed
 * duplicates are ignored exactly-once (idempotent replay).
 */
import type { LiveSignal, LiveUpdateEnvelope, StreamMoment } from '../types.js';

export interface LiveEnvelopeSinkCallbacks {
  /** Apply one batch of buffered moment deltas (live-edge cache + loaded
   * stream-page caches, with revision guards). Called synchronously by
   * drain() on disconnect — the patch must be safe to run mid-render. */
  patchMoments(batch: StreamMoment[]): void;
  /** Coalesce query-key invalidations for the given envelope signals. */
  scheduleInvalidations(signals: readonly LiveSignal[]): void;
  /** Run the pending invalidations NOW (disconnect drain). */
  flushInvalidations(): void;
}

export class LiveEnvelopeSink {
  /** Highest sequence RECEIVED (dedupe watermark). */
  private received = 0;
  /** Highest sequence whose complete effects are APPLIED — the reconnect
   * cursor. Advanced only by drain() (and initial state). */
  private applied = 0;
  private readonly momentBuffer: StreamMoment[] = [];
  private patchTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly callbacks: LiveEnvelopeSinkCallbacks, private readonly debounceMs = 250) {}

  /** §corrective S2: the reconnect cursor — never promoted from a stream
   * snapshot, only ever advanced past effects that actually ran. */
  get reconnectCursor(): number {
    return this.applied;
  }

  onEnvelope(envelope: LiveUpdateEnvelope): void {
    if (this.disposed || typeof envelope.streamSeq !== 'number') return;
    // Duplicate replay (reconnect overlap, server redelivery) is idempotent:
    // a sequence at or below the receive watermark is dropped entirely.
    if (envelope.streamSeq <= this.received) return;
    this.received = envelope.streamSeq;
    if (envelope.momentDelta !== undefined) {
      this.momentBuffer.push(envelope.momentDelta.moment);
      if (this.patchTimer === undefined) {
        this.patchTimer = setTimeout(() => {
          this.patchTimer = undefined;
          this.flushMoments();
        }, this.debounceMs);
      }
    }
    if ((envelope.signals ?? []).length > 0) this.callbacks.scheduleInvalidations(envelope.signals!);
  }

  /** §corrective S2: synchronously apply every buffered effect and advance
   * the reconnect cursor to the receive watermark. Called on disconnect —
   * an already-received envelope is never discarded by the reconnect. */
  drain(): void {
    if (this.disposed) return;
    if (this.patchTimer !== undefined) {
      clearTimeout(this.patchTimer);
      this.patchTimer = undefined;
    }
    this.flushMoments();
    this.callbacks.flushInvalidations();
    this.applied = this.received;
  }

  /** No further envelopes are accepted; pending timers are cleared. */
  dispose(): void {
    this.disposed = true;
    if (this.patchTimer !== undefined) clearTimeout(this.patchTimer);
    this.patchTimer = undefined;
  }

  private flushMoments(): void {
    if (this.momentBuffer.length === 0) return;
    const batch = this.momentBuffer.splice(0, this.momentBuffer.length);
    this.callbacks.patchMoments(batch);
  }
}
