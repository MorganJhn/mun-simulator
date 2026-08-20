import { useQuery } from '@tanstack/react-query';
import type { CommitteeDocumentRevisionView, CommitteeDocumentView, DocumentContributionView, PresentationHistoryEntry } from '../types.js';
import type { PresentationQuestionRow } from '../view-models/presentation.js';
import { apiRequest } from './client.js';
import { workspaceKeys } from './query-keys.js';

/** Documents landing list. The operator console always reads the full
 * operator-visible set; server-side visibility filtering is unchanged. */
export function useDocuments(runId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.documents(runId ?? ''),
    queryFn: () => apiRequest<CommitteeDocumentView[]>(`/api/v2/runs/${runId}/documents`),
    enabled: Boolean(runId),
    staleTime: 30_000,
    refetchInterval: 2000,
  });
}

/** Selected document detail — fetched only when a document is selected. */
export function useDocument(runId: string | undefined, documentId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.document(runId ?? '', documentId ?? ''),
    queryFn: () => apiRequest<CommitteeDocumentView>(`/api/v2/runs/${runId}/documents/${documentId}`),
    enabled: Boolean(runId && documentId),
  });
}

/** Selected document revision history — fetched only when a document is
 * selected (document workspace + inspector). */
export function useDocumentRevisions(runId: string | undefined, documentId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.documentRevisions(runId ?? '', documentId ?? ''),
    queryFn: () => apiRequest<CommitteeDocumentRevisionView[]>(`/api/v2/runs/${runId}/documents/${documentId}/revisions`),
    enabled: Boolean(runId && documentId),
  });
}

/** Presentation history of a draft resolution — fetched only when the
 * document is selected AND is a draft resolution. */
export function useDocumentPresentations(runId: string | undefined, documentId: string | undefined, enabledExtra: boolean) {
  return useQuery({
    queryKey: workspaceKeys.documentPresentations(runId ?? '', documentId ?? ''),
    queryFn: () => apiRequest<PresentationHistoryEntry[]>(`/api/v2/runs/${runId}/documents/${documentId}/presentations`),
    enabled: Boolean(runId && documentId && enabledExtra),
  });
}

export function useDocumentContributions(runId: string | undefined, documentId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.documentContributions(runId ?? '', documentId ?? ''),
    queryFn: () => apiRequest<DocumentContributionView[]>(`/api/v2/runs/${runId}/documents/${documentId}/contributions`),
    enabled: Boolean(runId && documentId),
  });
}

/** §Phase-6 question queue (§17.2): raw `draft_resolution_questions` rows
 * for one presentation session. The rows are public-record data; the query
 * key stays out of any private segment map. */
export function usePresentationQuestions(runId: string | undefined, sessionId: string | undefined) {
  return useQuery({
    queryKey: workspaceKeys.presentationQuestions(runId ?? '', sessionId ?? ''),
    queryFn: () => apiRequest<PresentationQuestionRow[]>(`/api/v2/runs/${runId}/sessions/${sessionId}/questions`),
    enabled: Boolean(runId && sessionId),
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
