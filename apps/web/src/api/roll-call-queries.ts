import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RollCallSessionView } from '../types.js';
import { apiRequest } from './client.js';
import { workspaceKeys } from './query-keys.js';

export function useRollCall(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.rollCall(runId ?? ''),
    queryFn: () => apiRequest<RollCallSessionView | null>(`/api/v1/runs/${runId}/roll-call`),
    enabled: Boolean(runId),
    refetchInterval: 4000,
  });
}

export function useCloseRollCall(runId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => apiRequest(`/api/v1/runs/${runId}/roll-call/close`, { method: 'POST' }),
    onSuccess: () => {
      if (!runId) return;
      void qc.invalidateQueries({ queryKey: workspaceKeys.rollCall(runId) });
      void qc.invalidateQueries({ queryKey: ['workspace', runId] });
    },
  });
}
