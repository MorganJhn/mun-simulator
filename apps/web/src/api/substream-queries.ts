import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  SubstreamActionBody,
  SubstreamActionResponse,
  SubstreamDetail,
  SubstreamMembersResponse,
  SubstreamMessagesResponse,
  SubstreamSubmissionBody,
  SubstreamSubmissionResponse,
  SubstreamSummary,
} from '../types.js';
import { apiRequest } from './client.js';
import { workspaceFamily, workspaceKeys } from './query-keys.js';

/** Represented-delegate header — a SELECTION among the caller's delegate
 * grants (§remediation 5): the server resolves it through the principal's
 * grants and rejects a delegate the principal may not represent. The
 * operator may represent any roster delegate (explicit impersonation). */
function representedHeader(delegateId: string | undefined): Record<string, string> {
  return delegateId ? { 'X-MUN-Delegate': delegateId } : {};
}

/** Lobby — operator console always reads the full operator-visible set;
 * server-side visibility filtering is unchanged. */
export function useSubstreams<T = { rooms: SubstreamSummary[] }>(runId: string | undefined, options?: { select?: (lobby: { rooms: SubstreamSummary[] }) => T }) {
  return useQuery({
    queryKey: workspaceKeys.substreams(runId ?? ''),
    queryFn: () => apiRequest<{ rooms: SubstreamSummary[] }>(`/api/v2/runs/${runId}/substreams`),
    enabled: Boolean(runId),
    ...(options?.select ? { select: options.select } : {}),
  });
}

/** Selected room detail — fetched only when a room is selected (§19.1). */
export function useSubstream(runId: string | undefined, roomId: string | undefined, representedDelegateId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.substream(runId ?? '', roomId ?? '', representedDelegateId),
    queryFn: () => apiRequest<SubstreamDetail>(`/api/v2/runs/${runId}/substreams/${roomId}`, {
      headers: representedHeader(representedDelegateId),
    }),
    enabled: Boolean(runId && roomId),
  });
}

/** Room messages — §corrective S10 (§12.3/§12.6): three EXPLICIT modes,
 * never an automatic chase of history:
 *   - tail: one request on room open (latest page);
 *   - older: one request per explicit "load earlier" click (before=oldest);
 *   - newer: the live poll (after=latestSeen) — returns only new messages.
 * The poll cursor is the newest roomSeq SEEN, so polling never refetches
 * history. */
export function useSubstreamMessagesTail(runId: string | undefined, roomId: string | undefined, representedDelegateId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.substreamMessages(runId ?? '', roomId ?? '', representedDelegateId, 'tail', null),
    queryFn: () => apiRequest<SubstreamMessagesResponse>(`/api/v2/runs/${runId}/substreams/${roomId}/messages?limit=200`, {
      headers: representedHeader(representedDelegateId),
    }),
    enabled: Boolean(runId && roomId),
  });
}

export function useSubstreamMessagesOlder(runId: string | undefined, roomId: string | undefined, representedDelegateId: string | undefined, before: number | null, enabled: boolean) {
  return useQuery({
    queryKey: workspaceKeys.substreamMessages(runId ?? '', roomId ?? '', representedDelegateId, 'older', before),
    queryFn: () => apiRequest<SubstreamMessagesResponse>(`/api/v2/runs/${runId}/substreams/${roomId}/messages?before=${before}&limit=200`, {
      headers: representedHeader(representedDelegateId),
    }),
    enabled: Boolean(runId && roomId && enabled && before !== null),
    // §perf: an older page is an immutable history snapshot — cache it for
    // the session, never revalidate (same pattern as historical stream pages).
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnMount: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
}

export function useSubstreamMessagesNewer(runId: string | undefined, roomId: string | undefined, representedDelegateId: string | undefined, after: number, refetchInterval: number | false = 2000) {
  return useQuery({
    queryKey: workspaceKeys.substreamMessages(runId ?? '', roomId ?? '', representedDelegateId, 'newer', after),
    queryFn: () => apiRequest<SubstreamMessagesResponse>(`/api/v2/runs/${runId}/substreams/${roomId}/messages?after=${after}&limit=200`, {
      headers: representedHeader(representedDelegateId),
    }),
    enabled: Boolean(runId && roomId),
    refetchInterval,
  });
}

export function useSubstreamMembers(runId: string | undefined, roomId: string | undefined, representedDelegateId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.substreamMembers(runId ?? '', roomId ?? '', representedDelegateId),
    queryFn: () => apiRequest<SubstreamMembersResponse>(`/api/v2/runs/${runId}/substreams/${roomId}/members`, {
      headers: representedHeader(representedDelegateId),
    }),
    enabled: Boolean(runId && roomId),
  });
}

function invalidateSubstreams(queryClient: ReturnType<typeof useQueryClient>, runId: string | undefined) {
  if (!runId) return;
  void queryClient.invalidateQueries({ queryKey: workspaceKeys.substreams(runId) });
  void queryClient.invalidateQueries({ queryKey: workspaceFamily(runId, 'substream') });
}

/** Room action (join/enter/leave). Writes remain authorized through the
 * authenticated operator principal and represented-delegate selection. */
export function useSubstreamAction(runId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ roomId, representedDelegateId, commandId, body }: {
      roomId: string;
      representedDelegateId: string | undefined;
      commandId: string;
      body: SubstreamActionBody;
    }) => {
      if (!runId) throw new Error('No run selected.');
      return apiRequest<SubstreamActionResponse>(`/api/v2/runs/${runId}/substreams/${roomId}/actions`, {
        method: 'POST',
        headers: { 'Idempotency-Key': commandId, ...representedHeader(representedDelegateId) },
        body: JSON.stringify(body),
      });
    },
    onSuccess: () => invalidateSubstreams(queryClient, runId),
  });
}

/** Room turn submission (form-built, never raw JSON by default — §15.4). */
export function useSubstreamSubmission(runId: string | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ roomId, representedDelegateId, commandId, body }: {
      roomId: string;
      representedDelegateId: string | undefined;
      commandId: string;
      body: SubstreamSubmissionBody;
    }) => {
      if (!runId) throw new Error('No run selected.');
      return apiRequest<SubstreamSubmissionResponse>(`/api/v2/runs/${runId}/substreams/${roomId}/submissions`, {
        method: 'POST',
        headers: { 'Idempotency-Key': commandId, ...representedHeader(representedDelegateId) },
        body: JSON.stringify(body),
      });
    },
    onSuccess: () => invalidateSubstreams(queryClient, runId),
  });
}
