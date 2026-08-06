/**
 * Cancellation and absolute-deadline primitives (remediation directive §5).
 *
 * Every provider request, retry, and backoff receives one externally
 * controlled AbortSignal and one absolute opportunity deadline. The
 * per-request timeout is always clamped to the remaining deadline; the
 * deadline is never reset by a retry.
 */

/** The absolute opportunity deadline expired before the provider responded. */
export class OpportunityDeadlineExceededError extends Error {
  constructor() {
    super('The opportunity deadline expired before the provider could respond.');
    this.name = 'OpportunityDeadlineExceededError';
  }
}

/** Milliseconds left until the absolute deadline (0 when expired). */
export function remainingMs(deadlineAt: number): number {
  return Math.max(0, deadlineAt - Date.now());
}

/**
 * Compose an externally controlled parent signal with a deadline timer into
 * one request signal. The caller MUST call `dispose()` after the request
 * settles to remove listeners and clear the timer.
 */
export function requestSignal(
  parent: AbortSignal,
  remainingMsValue: number,
): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new OpportunityDeadlineExceededError()), remainingMsValue);
  const forward = (): void => controller.abort(parent.reason);
  if (parent.aborted) forward();
  else parent.addEventListener('abort', forward, { once: true });
  const dispose = (): void => {
    clearTimeout(timer);
    parent.removeEventListener('abort', forward);
  };
  return { signal: controller.signal, dispose };
}

/** Sleep that rejects immediately when the signal aborts. */
export async function abortableSleep(durationMs: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReasonError(signal.reason));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, durationMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortReasonError(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** A standard AbortError carrying the abort reason (classifies as cancelled). */
export function abortReasonError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const error = new DOMException('The step attempt was aborted.', 'AbortError');
  return error;
}
