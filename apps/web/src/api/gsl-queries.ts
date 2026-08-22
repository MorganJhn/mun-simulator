import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { GslQueueView } from '../types.js';
import { apiRequest } from './client.js';
import { workspaceKeys } from './query-keys.js';

export function useGsl(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.gsl(runId ?? ''),
    queryFn: () => apiRequest<GslQueueView | null>(`/api/v1/runs/${runId}/gsl`),
    enabled: Boolean(runId),
    refetchInterval: 4000,
  });
}

export function useGslApprove(runId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { delegateId: string; position: number }) =>
      apiRequest(`/api/v1/runs/${runId}/gsl/approve`, {
        method: 'POST',
        body: JSON.stringify({ delegate_id: vars.delegateId, position: vars.position }),
      }),
    onSuccess: () => {
      if (!runId) return;
      void qc.invalidateQueries({ queryKey: workspaceKeys.gsl(runId) });
    },
  });
}

export function useGslRemove(runId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (delegateId: string) =>
      apiRequest(`/api/v1/runs/${runId}/gsl/remove`, {
        method: 'POST',
        body: JSON.stringify({ delegate_id: delegateId }),
      }),
    onSuccess: () => {
      if (!runId) return;
      void qc.invalidateQueries({ queryKey: workspaceKeys.gsl(runId) });
    },
  });
}
