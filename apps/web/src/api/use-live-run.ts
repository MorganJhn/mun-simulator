/**
 * §15.1: the App shell keeps NO SSE/live protocol implementation. This hook
 * owns the entire EventSource lifecycle for one run — ticket mint, reconnect
 * cursor, LiveEnvelopeSink, moment patching, and keepalive/close handlers —
 * and exposes nothing but the (runId, queryClient) wiring.
 *
 * §corrective F1: one durable runtime sequence → one `live.update` envelope
 * carrying the moment delta, optional substream delta, and the semantic
 * signals. Every envelope is processed IDENTICALLY (no first-message special
 * case). §corrective S2: a LiveEnvelopeSink owns the received-vs-applied
 * split — explicit reconnects open `?after=<applied>` (never the receive
 * watermark, never a snapshot's latestStreamSeq), so a recreated EventSource
 * replays only what was truly lost. Invalid tickets fail with 403 on the
 * server — the stream never silently downgrades to public.
 */
import { useEffect } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { LiveEnvelopeSink } from './live-envelope-sink.js';
import { applyMomentBatchToCaches, invalidationKeys } from './live-cache.js';
import { operatorToken, request } from '../lib.js';
import type { LiveUpdateEnvelope, StreamMoment } from '../types.js';

export function useLiveRun({ runId, queryClient }: { runId: string | undefined; queryClient: QueryClient }): void {
  useEffect(() => {
    if (!runId) return;
    let disposed = false;
    let stream: EventSource | null = null;
    let retryTimer: number | undefined;
    // §corrective S2: the receive/applied split lives in a LiveEnvelopeSink
    // per run — the reconnect cursor (?after=) is the highest sequence whose
    // COMPLETE envelope effects (moment patches + signal invalidations) were
    // applied locally, advanced only when the stream disconnects and the
    // buffered effects drain synchronously. A stream snapshot's
    // latestStreamSeq is NEVER promoted into the cursor (it reflects the
    // server's projection, not the client's applied effects); replayed
    // duplicates are dropped exactly-once.
    const pendingKeys = new Set<string>();
    let flushTimer: number | undefined;
    const flushInvalidations = () => {
      if (flushTimer !== undefined) { window.clearTimeout(flushTimer); flushTimer = undefined; }
      if (pendingKeys.size === 0) return;
      const keys = [...pendingKeys].map((keyText) => JSON.parse(keyText) as string[]);
      pendingKeys.clear();
      for (const key of keys) void queryClient.invalidateQueries({ queryKey: key });
    };
    const scheduleInvalidate = (key: readonly unknown[]) => {
      pendingKeys.add(JSON.stringify(key));
      if (flushTimer !== undefined) return;
      flushTimer = window.setTimeout(flushInvalidations, 250);
    };
    // Moment deltas are merged in batches: a connect replay re-renders the
    // whole stream view hundreds of times otherwise (each patch changes the
    // moments array). The cache effects are the pure functions in
    // live-cache.ts (§15.2).
    const patchMoments = (batch: StreamMoment[]) => {
      applyMomentBatchToCaches(queryClient, runId, batch);
    };
    // §corrective S2: one sink per run — the reconnect cursor survives
    // EventSource recreations, and every disconnect drains the buffered
    // effects synchronously before the cursor advances.
    const sink = new LiveEnvelopeSink({
      patchMoments,
      scheduleInvalidations: (signals) => {
        for (const key of invalidationKeys(runId, signals)) scheduleInvalidate(key);
      },
      flushInvalidations,
    });
    const handle = (message: MessageEvent<string>) => {
      let envelope: LiveUpdateEnvelope | undefined;
      try {
        envelope = JSON.parse(message.data) as LiveUpdateEnvelope;
      } catch {
        return;
      }
      if (envelope === undefined) return;
      sink.onEnvelope(envelope);
    };
    const openWith = (url: string) => {
      if (disposed) return;
      const source = new EventSource(url);
      source.addEventListener('live.update', handle);
      source.onerror = () => {
        source.close();
        source.removeEventListener('live.update', handle);
        // §corrective S2: a disconnect drains the buffered envelope effects
        // NOW — an already-received sequence is never discarded, and the
        // recreated stream's ?after= cursor (sink.reconnectCursor) skips
        // only what was truly applied.
        sink.drain();
        if (!disposed && retryTimer === undefined) retryTimer = window.setTimeout(connect, 1000);
      };
      stream = source;
    };
    const connect = () => {
      if (disposed) return;
      retryTimer = undefined;
      // §corrective S2: the resume cursor is the client's APPLIED sequence
      // (sink.reconnectCursor). The server replays only (cursor, tail] —
      // never the full run. A stream snapshot's latestStreamSeq is not
      // promoted here: it reflects the server's projection, and promoting
      // it would skip envelopes whose local effects never ran.
      const token = operatorToken();
      if (!token) {
        openWith(`/api/v2/runs/${runId}/live?after=${sink.reconnectCursor}`);
        return;
      }
      void request<{ ticket: string }>(`/api/v1/runs/${runId}/stream-ticket`, { method: 'POST', body: JSON.stringify({}) })
        .then(({ ticket }) => openWith(`/api/v2/runs/${runId}/live?after=${sink.reconnectCursor}&ticket=${encodeURIComponent(ticket)}`))
        .catch(() => {
          if (!disposed && retryTimer === undefined) retryTimer = window.setTimeout(connect, 2000);
        });
    };
    connect();
    return () => {
      disposed = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      if (flushTimer !== undefined) window.clearTimeout(flushTimer);
      stream?.close();
      stream = null;
      sink.dispose();
    };
  }, [runId, queryClient]);
  // queryClient is a module-level singleton (stable identity); runId is the
  // only changing input.
}
