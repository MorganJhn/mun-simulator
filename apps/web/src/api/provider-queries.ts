import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CustomProviderMutation, ProviderModelSummary, ProviderProbeResult, ProviderRefreshResult, ProviderSummary } from '../types.js';
import { apiRequest } from './client.js';
import { catalogKeys } from './catalog-queries.js';
export const providerKeys = {
  all: ['providers'] as const,
  list: ['providers', 'list'] as const,
  models: (providerId: string) => ['providers', providerId, 'models'] as const,
  reasoning: (providerId: string, modelId: string) => ['providers', providerId, 'models', modelId, 'reasoning'] as const,
};

export function useProviders() {
  return useQuery({
    queryKey: providerKeys.list,
    queryFn: () => apiRequest<{ providers: ProviderSummary[] }>('/api/v1/providers').then((r) => r.providers),
  });
}

export function useProviderModels(providerId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: providerKeys.models(providerId ?? ''),
    queryFn: () => apiRequest<{ models: ProviderModelSummary[] }>(`/api/v1/providers/${encodeURIComponent(providerId!)}` + '/models').then((r) => r.models),
    enabled: Boolean(providerId) && enabled,
  });
}

export function useReasoningLevels(providerId: string | undefined, modelId: string | undefined) {
  return useQuery({
    queryKey: providerKeys.reasoning(providerId ?? '', modelId ?? ''),
    queryFn: () => apiRequest<{ reasoningLevels: string[] }>(`/api/v1/providers/${encodeURIComponent(providerId!)}` + `/models/${encodeURIComponent(modelId!)}` + '/reasoning-levels').then((r) => r.reasoningLevels),
    enabled: Boolean(providerId) && Boolean(modelId),
  });
}

export function useSaveCredential() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ providerId, apiKey }: { providerId: string; apiKey: string }) =>
      apiRequest<ProviderSummary>(`/api/v1/providers/${encodeURIComponent(providerId)}/credential`, { method: 'PUT', body: JSON.stringify({ apiKey }) }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: providerKeys.all });
      void qc.invalidateQueries({ queryKey: catalogKeys.all });
    },
  });
}
export function useDeleteCredential() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ providerId }: { providerId: string }) =>
      apiRequest<void>(`/api/v1/providers/${encodeURIComponent(providerId)}/credential`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: providerKeys.all });
      void qc.invalidateQueries({ queryKey: catalogKeys.all });
    },
  });
}
export function useConfigureCustomProvider() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CustomProviderMutation) =>
      apiRequest<ProviderSummary>('/api/v1/providers/custom-openai', { method: 'PUT', body: JSON.stringify(input) }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: providerKeys.all });
      void qc.invalidateQueries({ queryKey: catalogKeys.all });
    },
  });
}
export function useRefreshModels() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ providerId }: { providerId: string }) =>
      apiRequest<ProviderRefreshResult>(`/api/v1/providers/${encodeURIComponent(providerId)}/models/refresh`, { method: 'POST' }),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: providerKeys.models(vars.providerId) });
      void qc.invalidateQueries({ queryKey: providerKeys.list });
      void qc.invalidateQueries({ queryKey: catalogKeys.all });
    },
  });
}

export function useProbeProvider() {
  return useMutation({
    mutationFn: ({ providerId, modelId }: { providerId: string; modelId: string }) =>
      apiRequest<ProviderProbeResult>(`/api/v1/providers/${encodeURIComponent(providerId)}/probes`, { method: 'POST', body: JSON.stringify({ modelId }) }),
  });
}
