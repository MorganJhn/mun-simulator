import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SourceIndexStatus, SourceSearchConfigView } from '../types.js';
import { apiRequest } from './client.js';
import { runKeys } from './query-keys.js';

export function useSourceIndexStatus(scenarioId: string, enabled: boolean) {
  return useQuery({
    queryKey: runKeys.sourceIndex(scenarioId),
    queryFn: () => apiRequest<SourceIndexStatus>(`/api/v1/scenarios/${scenarioId}/source-index`),
    enabled: enabled && scenarioId.length > 0,
    refetchInterval: (query) => query.state.data?.state === 'indexing' ? 500 : false,
  });
}

export function useScheduleSourceIndex() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (scenarioId: string) => apiRequest<SourceIndexStatus>(
      `/api/v1/scenarios/${scenarioId}/source-index`,
      { method: 'POST' },
    ),
    onSuccess: (status) => queryClient.setQueryData(runKeys.sourceIndex(status.scenarioId), status),
  });
}

export function useSourceSearchConfig() {
  return useQuery({
    queryKey: runKeys.sourceSearchConfig,
    queryFn: () => apiRequest<SourceSearchConfigView>('/api/v1/source-search/config'),
    staleTime: Infinity,
  });
}
