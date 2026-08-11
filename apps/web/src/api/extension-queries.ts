import { useQuery } from '@tanstack/react-query';
import type { ExtensionCatalog } from '../../../../packages/contracts/src/extensions.js';
import { apiRequest } from './client.js';
import { extensionKeys } from './query-keys.js';

export function useExtensionCatalog() {
  return useQuery({ queryKey: extensionKeys.catalog, queryFn: () => apiRequest<ExtensionCatalog>('/api/v1/extensions/catalog'), staleTime: Number.POSITIVE_INFINITY });
}
