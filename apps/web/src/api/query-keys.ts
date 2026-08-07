/** Centralized query keys (ui-revamp §19.2): no scattered key arrays. */

export const runKeys = {
  all: ['runs'] as const,
  run: (runId: string) => ['runs', runId] as const,
  scenarios: ['scenarios'] as const,
  settings: ['settings'] as const,
  export: (runId: string) => ['exports', runId] as const,
  integrity: (runId: string) => ['integrity', runId] as const,
};

export const workspaceKeys = {
  /** v2 server moments (paged snapshot + live SSE patches). */
  stream: (runId: string) => ['workspace', runId, 'stream'] as const,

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

  substreams: (runId: string) => ['workspace', runId, 'substreams'] as const,
  substream: (runId: string, roomId: string, delegateId?: string) => ['workspace', runId, 'substream', roomId, delegateId ?? ''] as const,
  substreamMessages: (runId: string, roomId: string, delegateId?: string) => ['workspace', runId, 'substream', roomId, delegateId ?? '', 'messages'] as const,
  substreamMembers: (runId: string, roomId: string, delegateId?: string) => ['workspace', runId, 'substream', roomId, delegateId ?? '', 'members'] as const,

  participation: (runId: string) => ['workspace', runId, 'participation'] as const,
  controllers: (runId: string) => ['workspace', runId, 'controllers'] as const,
  opportunities: (runId: string, delegateId: string) => ['workspace', runId, 'opportunities', delegateId] as const,
};

/** Private-scoped query key segments (position 2 within workspace keys).
 * Public View must disable + remove these from the client cache. The
 * server-filtered keys (events, steps, state, control, delegates, stream,
 * documents, substreams lobby) stay enabled in public mode. */
const PRIVATE_KEY_SEGMENTS: Record<string, true> = {
  invocations: true,
  'tool-calls': true,
  context: true,
  traces: true,
  activity: true,
  'activity-trace': true,
  'delegate-debug': true,
  'step-detail': true,
  'chair-capabilities': true,
  'chair-commands': true,
  substream: true, // room detail/messages/members carry private room data
  participation: true,
  controllers: true,
  opportunities: true,
};

/** True when the query key belongs to a private-scoped workspace query. */
export function isPrivateQueryKey(key: readonly unknown[]): boolean {
  return key.length >= 3 && key[0] === 'workspace' && PRIVATE_KEY_SEGMENTS[String(key[2])] === true;
}
