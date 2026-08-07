import { useEffect, useState } from 'react';

/** §audit PERF-16: ONE module-level 1 s ticker shared by every elapsed-time
 * consumer (stream tickers, play-by-play elapsed, roster rows). The interval
 * starts on the first subscriber and stops when the last one unsubscribes —
 * a busy page with ten tickers pays for a single timer. */

const TICK_MS = 1000;

const subscribers = new Set<(now: number) => void>();
let intervalId: number | undefined;

function tick() {
  const now = Date.now();
  for (const subscriber of subscribers) subscriber(now);
}

function start() {
  if (intervalId === undefined) intervalId = window.setInterval(tick, TICK_MS);
}

function stop() {
  if (intervalId !== undefined && subscribers.size === 0) {
    window.clearInterval(intervalId);
    intervalId = undefined;
  }
}

/** Current epoch millis, re-rendered on the shared 1 s tick. Non-default
 * intervals fall back to a private timer (no consumer uses one today). */
export function useNow(intervalMs = TICK_MS): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (intervalMs === TICK_MS) {
      subscribers.add(setNow);
      start();
      return () => {
        subscribers.delete(setNow);
        stop();
      };
    }
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}
