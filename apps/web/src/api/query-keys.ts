/** Centralized query keys (ui-revamp §19.2): no scattered key arrays. */

/** §audit PERF-15/§corrective F2: the server clamps a snapshot page to 200
 * moments; the default screen loads exactly one page (the latest tail) and
 * older pages on demand via opaque keyset cursors. Defined here — NOT in
 * workspace-queries.ts — so the pure live-cache module (which must stay free
 * of React/hooks imports) can share the constant without a cycle.
 *
 * §post-remediation Revision B: both paging constants accept a runtime
 * override via localStorage (`munStreamPageSize`, `munMaxRetainedOlderPages`)
 * so the e2e can cross the retention cap with a scaled-down budget; the
 * production default stays 200 moments / 12 older pages. The values are read
 * once at module load (before any page fetch).
 *
 * §revision 2.0 E: production paging budgets are NOT user-scalable. The
 * override is honored ONLY in test builds (vitest MODE=test, or the e2e
 * build with VITE_E2E=1), and even there it is CLAMPED DOWNWARD — a browser
 * can shrink the budget, never raise it. Production ignores localStorage
 * paging overrides entirely, so the bounded-runtime invariant cannot be
 * defeated through browser storage. */
export function resolveScaledConstant(raw: string | null, fallback: number, allowScaling: boolean): number {
  if (!allowScaling) return fallback;
  if (raw === null) return fallback;
  const requested = Number(raw);
  if (!Number.isFinite(requested) || requested <= 0) return fallback;
  // Clamp DOWNWARD only: tests may scale limits down, never up.
  return Math.min(fallback, Math.floor(requested));
}

/** True only in test builds: vitest MODE is 'test'; the e2e dev/preview
 * server defines VITE_E2E=1 (apps/web/vite.e2e.config.ts / vite.prod.config.ts).
 * Production (vite.config.ts plain builds) is never test mode. */
const allowScaledPaging = (() => {
  if (typeof import.meta === 'undefined') return false;
  const env = (import.meta as { env?: Record<string, string | undefined> }).env;
  return env?.MODE === 'test' || env?.VITE_E2E === '1';
})();

function scaledConstant(name: string, fallback: number): number {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    return resolveScaledConstant(localStorage.getItem(name), fallback, allowScaledPaging);
  } catch {
    return fallback;
  }
}

export const STREAM_PAGE_SIZE = scaledConstant('munStreamPageSize', 200);

/** §36/§post-remediation Revision B: the maximum number of RETAINED older
 * pages. Beyond the cap, Load-earlier is refused and the UI shows the
 * limit notice (rewind/jump remains the deep-history path). No page is
 * ever evicted, so the loaded window is always contiguous with the live
 * edge. */
export const MAX_RETAINED_OLDER_PAGES = scaledConstant('munMaxRetainedOlderPages', 12);

/** §revision 2.0 D: the HISTORICAL navigation window cap (total pages:
 * anchor + older + newer). Fixed — never localStorage-overridable: the
 * historical viewport must stay bounded regardless of test seams, and deep
 * history is reached by direct anchoring, not by accumulating pages. */
export const MAX_HISTORICAL_WINDOW_PAGES = 5;

export const runKeys = {
  all: ['runs'] as const,
  run: (runId: string) => ['runs', runId] as const,
  scenarios: ['scenarios'] as const,
  scenario: (scenarioId: string) => ['scenarios', scenarioId] as const,
  settings: ['settings'] as const,
  documentTemplates: ['document-templates'] as const,
  runDocumentTemplates: (runId: string) => ['runs', runId, 'document-templates'] as const,
  export: (runId: string) => ['exports', runId] as const,
  /** Fast per-run health (§audit PERF-09): shared by the Runs registry and
   * the workspace integrity line. */
  integrity: (runId: string) => ['integrity', runId] as const,
  /** Deep integrity report — Diagnostics integrity tab only (on-demand). */
  integrityReport: (runId: string) => ['integrity', runId, 'report'] as const,
  sourceSearchConfig: ['source-search', 'config'] as const,
  sourceIndex: (scenarioId: string) => ['source-search', 'scenario', scenarioId] as const,
};

export const extensionKeys = { all: ['extensions'] as const, catalog: ['extensions', 'catalog'] as const };

/** §audit PERF-14: one motion view per (run, motion); motions are immutable
 * after commit, so consumers may cache aggressively. */
export const motionKeys = {
  motion: (runId: string, motionId: string) => ['motions', runId, motionId] as const,
};

/** Prefix key for react-query prefix-matching invalidations, e.g.
 * `invalidateQueries({ queryKey: workspaceFamily(runId, 'activity') })`
 * refreshes every activity query of the run. Exact query keys live with the
 * family functions above/below; this is the only sanctioned way to address a
 * whole family (PERF-12: no ad-hoc key literals outside this file). */
export function workspaceFamily(runId: string, family: string): readonly string[] {
  return ['workspace', runId, family];
}

export const workspaceKeys = {
  /** v2 server moments (paged snapshot + live SSE patches). Branch-aware: branchId after family so prefix still matches. */
  stream: (runId: string, branchId?: string | null) => ['workspace', runId, 'stream', branchId ?? ''] as const,

  /** One bounded page of the materialized stream snapshot (§corrective F2).
   * Pages are addressed by an OPAQUE KEYSET CURSOR (never a numeric offset):
   * the live tail grows while older pages stay anchored, and offsets would
   * shift underneath already-loaded pages. Branch-aware. */
  streamPage: (runId: string, branchId: string | null | undefined, cursor: string, limit: number) => ['workspace', runId, 'stream-page', branchId ?? '', cursor, limit] as const,

  /** §revision 2.0 D: the direct historical anchor — one committed step
   * resolved to its first stream moment (persisted lookup; the response
   * also carries the bounded anchor page ending at that moment). Branch-aware. */
  streamAnchor: (runId: string, branchId: string | null | undefined, stepSeq: number) => ['workspace', runId, 'stream-anchor', branchId ?? '', stepSeq] as const,

  /** §revision 2.0 D: one page of the HISTORICAL window. A separate family
   * from `stream-page` so live SSE patches and live signal invalidations
   * never mutate the historical viewport — historical pages are immutable
   * snapshots that only change through explicit earlier/newer paging. Branch-aware. */
  historicalStreamPage: (runId: string, branchId: string | null | undefined, cursor: string, limit: number) => ['workspace', runId, 'historical-stream-page', branchId ?? '', cursor, limit] as const,

  /** Provider call records (Diagnostics · Calls tab only). */
  calls: (runId: string) => ['workspace', runId, 'calls'] as const,

  /** v1 committed record layer the stream view model reads. Branch-aware for active projection; audit keeps raw run_id. */
  events: (runId: string, branchId?: string | null) => ['workspace', runId, 'events', branchId ?? ''] as const,
  steps: (runId: string, branchId?: string | null) => ['workspace', runId, 'steps', branchId ?? ''] as const,
  state: ((runId: string, branchIdOrStepSeq?: string | number | null, stepSeq?: number) => {
    if (typeof branchIdOrStepSeq === 'number') return ['workspace', runId, 'state', '', branchIdOrStepSeq] as const;
    return ['workspace', runId, 'state', (branchIdOrStepSeq as string | null) ?? '', stepSeq ?? 0] as const;
  }) as unknown as (runId: string, branchId?: string | null, stepSeq?: number) => readonly [string, string, string, string, number],

  control: (runId: string) => ['workspace', runId, 'control'] as const,
  delegates: (runId: string) => ['workspace', runId, 'delegates'] as const,
  preparation: (runId: string) => ['workspace', runId, 'preparation'] as const,
  preparationFeed: (runId: string, delegateIds: string[]) => ['workspace', runId, 'preparation-feed', [...delegateIds].sort().join(',')] as const,
  invocations: (runId: string) => ['workspace', runId, 'invocations'] as const,
  toolCalls: (runId: string) => ['workspace', runId, 'tool-calls'] as const,
  context: (runId: string) => ['workspace', runId, 'context'] as const,
  traces: (runId: string) => ['workspace', runId, 'traces'] as const,
  /** Slim stream view (reasoning + tool summaries, no bodies) — the hot
   * per-step path; detail surfaces keep the full `traces` key. */
  streamTraces: (runId: string) => ['workspace', runId, 'traces', 'stream'] as const,

  activity: (runId: string, activityId: string) => ['workspace', runId, 'activity', activityId] as const,
  activityTrace: (runId: string, activityId: string) => ['workspace', runId, 'activity-trace', activityId] as const,
  stepDetail: (runId: string, stepId: string) => ['workspace', runId, 'step-detail', stepId] as const,
  delegateDebug: (runId: string, delegateId: string, stepSeq?: number) => ['workspace', runId, 'delegate-debug', delegateId, stepSeq ?? 0] as const,

  chairCapabilities: (runId: string) => ['workspace', runId, 'chair-capabilities'] as const,
  chairCommands: (runId: string) => ['workspace', runId, 'chair-commands'] as const,

  documents: (runId: string) => ['workspace', runId, 'documents'] as const,
  document: (runId: string, documentId: string) => ['workspace', runId, 'document', documentId] as const,
  documentRevisions: (runId: string, documentId: string) => ['workspace', runId, 'document-revisions', documentId] as const,
  documentPresentations: (runId: string, documentId: string) => ['workspace', runId, 'document-presentations', documentId] as const,
  documentContributions: (runId: string, documentId: string) => ['workspace', runId, 'document-contributions', documentId] as const,

  substreams: (runId: string) => ['workspace', runId, 'substreams'] as const,
  substream: (runId: string, roomId: string, delegateId?: string) => ['workspace', runId, 'substream', roomId, delegateId ?? ''] as const,
  substreamMessages: (runId: string, roomId: string, delegateId: string | undefined, mode: string, cursor: number | null) => ['workspace', runId, 'substream', roomId, delegateId ?? '', 'messages', mode, cursor ?? 0] as const,
  substreamMembers: (runId: string, roomId: string, delegateId?: string) => ['workspace', runId, 'substream', roomId, delegateId ?? '', 'members'] as const,

  participation: (runId: string) => ['workspace', runId, 'participation'] as const,
  controllers: (runId: string) => ['workspace', runId, 'controllers'] as const,
  opportunities: (runId: string, delegateId: string) => ['workspace', runId, 'opportunities', delegateId] as const,
  guidance: (runId: string) => ['workspace', runId, 'guidance'] as const,
  notes: (runId: string, delegateId?: string) => ['workspace', runId, 'notes', delegateId ?? 'all'] as const,

  /** §Phase-6 question queue (§17.2): raw draft-resolution questions for one
   * presentation session — public-record data. */
  presentationQuestions: (runId: string, sessionId: string) => ['workspace', runId ?? '', 'presentation-questions', sessionId ?? ''] as const,

  /** Task 6: roll call + GSL views */
  rollCall: (runId: string) => ['workspace', runId, 'roll-call'] as const,
  gsl: (runId: string) => ['workspace', runId, 'gsl'] as const,
};
