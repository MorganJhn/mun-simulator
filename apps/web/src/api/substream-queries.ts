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
import { apiRequest, type ApiView } from './client.js';
import { workspaceKeys } from './query-keys.js';

/** Represented-delegate header — the CURRENT spoofable transport seam.
 * [REMEDIATION] revision-instruction.md §5 replaces X-MUN-Delegate with
 * server-derived delegate grants; this function is the single place to swap
 * the header for the grant-resolved actor. Do not expand its authority. */
function representedHeader(delegateId: string | undefined): Record<string, string> {
  return delegateId ? { 'X-MUN-Delegate': delegateId } : {};
}

/** Lobby — view-filtered by the server (§15.2). */
export function useSubstreams(runId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.substreams(runId ?? ''),
    queryFn: () => apiRequest<{ rooms: SubstreamSummary[] }>(`/api/v2/runs/${runId}/substreams`, { view }),
    enabled: Boolean(runId),
  });
}

/** Selected room detail — fetched only when a room is selected (§19.1). */
export function useSubstream(runId: string | undefined, roomId: string | undefined, representedDelegateId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.substream(runId ?? '', roomId ?? '', representedDelegateId),
    queryFn: () => apiRequest<SubstreamDetail>(`/api/v2/runs/${runId}/substreams/${roomId}`, {
      view,
      headers: representedHeader(representedDelegateId),
    }),
    enabled: Boolean(runId && roomId) && view === 'operator',
  });
}

/** Room messages — incremental by room sequence (§24.4); the room surface
 * polls only the selected room. */
export function useSubstreamMessages(runId: string | undefined, roomId: string | undefined, representedDelegateId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.substreamMessages(runId ?? '', roomId ?? '', representedDelegateId),
    queryFn: () => apiRequest<SubstreamMessagesResponse>(`/api/v2/runs/${runId}/substreams/${roomId}/messages?after=0&limit=200`, {
      view,
      headers: representedHeader(representedDelegateId),
    }),
    enabled: Boolean(runId && roomId) && view === 'operator',
    refetchInterval: 2000,
  });
}

export function useSubstreamMembers(runId: string | undefined, roomId: string | undefined, representedDelegateId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.substreamMembers(runId ?? '', roomId ?? '', representedDelegateId),
    queryFn: () => apiRequest<SubstreamMembersResponse>(`/api/v2/runs/${runId}/substreams/${roomId}/members`, {
      view,
      headers: representedHeader(representedDelegateId),
    }),
    enabled: Boolean(runId && roomId) && view === 'operator',
  });
}

function invalidateSubstreams(queryClient: ReturnType<typeof useQueryClient>, runId: string | undefined) {
  if (!runId) return;
  void queryClient.invalidateQueries({ queryKey: ['workspace', runId, 'substreams'] });
  void queryClient.invalidateQueries({ queryKey: ['workspace', runId, 'substream'] });
}

/** Room action (join/enter/leave). */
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
        view: 'operator',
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
        view: 'operator',
        headers: { 'Idempotency-Key': commandId, ...representedHeader(representedDelegateId) },
        body: JSON.stringify(body),
      });
    },
    onSuccess: () => invalidateSubstreams(queryClient, runId),
  });
}
