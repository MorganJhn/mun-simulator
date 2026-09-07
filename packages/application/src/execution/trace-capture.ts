/**
 * §trace-storage-lean: the engine stores every conversation message as its
 * own provider_messages row (normalized_content), so persisting the full
 * wire request body a second time duplicates the conversation on disk —
 * measured at 119 MB of a 278 MB provider run (85% identical prefix between
 * consecutive requests). Lean capture stores the wire ENVELOPE only
 * (adapter/endpoint/model/params) and drops the messages array;
 * MUN_TRACE_RETENTION=full restores verbatim capture for audit runs.
 */
const LEAN_MODE = ((): 'lean' | 'full' => {
  const value = process.env.MUN_TRACE_RETENTION;
  return value === 'full' ? 'full' : 'lean';
})();

/** Wire-request keys that can carry large conversation bodies. */
const MESSAGE_ARRAY_KEYS = new Set(['messages', 'input', 'prompt', 'contents']);

/**
 * Return the raw request JSON to persist for one provider call.
 * lean: drop message-array keys from the top level and from `.payload` /
 * `.body` (pi-ai style envelopes), keeping a message count so replay
 * debugging still knows the request shape. full: verbatim.
 */
export function leanTraceCapture(rawRequest: unknown): string {
  const verbatim = rawRequest === undefined || rawRequest === null ? null : JSON.stringify(rawRequest);
  if (LEAN_MODE === 'full' || verbatim === null) return verbatim ?? '';
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(verbatim) as Record<string, unknown>; } catch { return verbatim; }
  const count = (value: unknown): number => (Array.isArray(value) ? value.length : 0);
  const strip = (container: Record<string, unknown>): void => {
    for (const key of MESSAGE_ARRAY_KEYS) {
      if (Array.isArray(container[key])) { container[`${key}_count`] = count(container[key]); delete container[key]; }
    }
  };
  strip(parsed);
  for (const nested of ['payload', 'body']) {
    const inner = parsed[nested];
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      strip(inner as Record<string, unknown>);
      // Only keep the now-empty wrapper if the request had nothing else.
      if (Object.keys(inner as Record<string, unknown>).length === 0) delete parsed[nested];
    }
  }
  return JSON.stringify(parsed);
}
