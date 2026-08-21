import { useQuery } from '@tanstack/react-query';
import type { ProviderModelSummary } from '../types.js';
import { apiRequest } from './client.js';

export const catalogKeys = {
  all: ['catalog'] as const,
  list: ['catalog', 'list'] as const,
};

export type CatalogProvider = {
  providerId: string;
  providerName: string;
  models: ProviderModelSummary[];
};

export type CatalogResponse = {
  providers: CatalogProvider[];
};

export function useModelCatalog() {
  return useQuery({
    queryKey: catalogKeys.list,
    queryFn: () => apiRequest<CatalogResponse>('/api/v1/models/catalog'),
  });
}
