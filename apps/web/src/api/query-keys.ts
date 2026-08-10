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
 * once at module load (before any page fetch). */
function scaledConstant(name: string, fallback: number): number {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(name);
    if (raw === null) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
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

export const runKeys = {
  all: ['runs'] as const,
  run: (runId: string) => ['runs', runId] as const,
  scenarios: ['scenarios'] as const,
  scenario: (scenarioId: string) => ['scenarios', scenarioId] as const,
  settings: ['settings'] as const,
  export: (runId: string) => ['exports', runId] as const,
  /** Fast per-run health (§audit PERF-09): shared by the Runs registry and
   * the workspace integrity line. */
  integrity: (runId: string) => ['integrity', runId] as const,
  /** Deep integrity report — Diagnostics integrity tab only (on-demand). */
  integrityReport: (runId: string) => ['integrity', runId, 'report'] as const,
};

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
  /** v2 server moments (paged snapshot + live SSE patches). The live edge
   * cache holds the LATEST page; older pages are per-(offset, limit). */
  stream: (runId: string) => ['workspace', runId, 'stream'] as const,

  /** One bounded page of the materialized stream snapshot (§corrective F2).
   * Pages are addressed by an OPAQUE KEYSET CURSOR (never a numeric offset):
   * the live tail grows while older pages stay anchored, and offsets would
   * shift underneath already-loaded pages. */
  streamPage: (runId: string, cursor: string, limit: number) => ['workspace', runId, 'stream-page', cursor, limit] as const,

  /** Provider call records (Diagnostics · Calls tab only). */
  calls: (runId: string) => ['workspace', runId, 'calls'] as const,

  /** v1 committed record layer the stream view model reads. */
  events: (runId: string) => ['workspace', runId, 'events'] as const,
  steps: (runId: string) => ['workspace', runId, 'steps'] as const,
  state: (runId: string, stepSeq?: number) => ['workspace', runId, 'state', stepSeq ?? 0] as const,
  control: (runId: string) => ['workspace', runId, 'control'] as const,
  delegates: (runId: string) => ['workspace', runId, 'delegates'] as const,
  invocations: (runId: string) => ['workspace', runId, 'invocations'] as const,
  toolCalls: (runId: string) => ['workspace', runId, 'tool-calls'] as const,
  context: (runId: string) => ['workspace', runId, 'context'] as const,
  traces: (runId: string) => ['workspace', runId, 'traces'] as const,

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
};
