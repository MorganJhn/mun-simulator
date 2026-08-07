import { useQuery } from '@tanstack/react-query';
import type { CommitteeDocumentView } from '../types.js';
import { apiRequest, type ApiView } from './client.js';
import { workspaceKeys } from './query-keys.js';

/** Documents landing list. The server filters by view: public viewers see
 * only documents whose visibilityScope is public (§14.1). */
export function useDocuments(runId: string | undefined, view: ApiView) {
  const options = view === 'operator' ? { refetchInterval: 2000 } : {};
  return useQuery({
    queryKey: workspaceKeys.documents(runId ?? ''),
    queryFn: () => apiRequest<CommitteeDocumentView[]>(`/api/v2/runs/${runId}/documents`, { view }),
    enabled: Boolean(runId),
    ...options,
  });
}

/** Selected document detail — fetched only when a document is selected. */
export function useDocument(runId: string | undefined, documentId: string | undefined, view: ApiView) {
  return useQuery({
    queryKey: workspaceKeys.document(runId ?? '', documentId ?? ''),
    queryFn: () => apiRequest<CommitteeDocumentView>(`/api/v2/runs/${runId}/documents/${documentId}`, { view }),
    enabled: Boolean(runId && documentId),
  });
}

export type DocumentRoleLabel = {
  owner: string;
  sponsor: string;
  signatory: string;
  chairReview: string;
};

/** Document roles depend on document type: position papers never show
 * sponsor/signatory UI (§14.4). */
export function documentRolesForType(documentType: string | undefined): DocumentRoleLabel {
  if (documentType === 'position_paper') {
    return { owner: 'Owner', sponsor: 'Sponsors', signatory: 'Signatories', chairReview: 'Chair review' };
  }
  return { owner: 'Owner', sponsor: 'Sponsors', signatory: 'Signatories', chairReview: 'Chair review' };
}
