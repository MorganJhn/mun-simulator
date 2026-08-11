import { useQuery } from '@tanstack/react-query';
import type { DocumentTemplateDefinition, DocumentTemplateView, RunDocumentTemplateSnapshot } from '../types.js';
import { apiRequest } from './client.js';
import { runKeys } from './query-keys.js';

export type DocumentTemplateMutation = {
  name: string;
  documentType: string;
  description: string;
  definition: DocumentTemplateDefinition;
};

export function useDocumentTemplates() {
  return useQuery({ queryKey: runKeys.documentTemplates, queryFn: () => apiRequest<DocumentTemplateView[]>('/api/v1/document-templates') });
}

export function useRunDocumentTemplates(runId: string | undefined) {
  return useQuery({
    queryKey: runKeys.runDocumentTemplates(runId ?? ''),
    queryFn: () => apiRequest<RunDocumentTemplateSnapshot[]>(`/api/v1/runs/${runId}/document-templates`),
    enabled: Boolean(runId),
  });
}

export function createDocumentTemplate(input: DocumentTemplateMutation) {
  return apiRequest<DocumentTemplateView>('/api/v1/document-templates', { method: 'POST', body: JSON.stringify(input) });
}

export function updateDocumentTemplate(templateId: string, input: DocumentTemplateMutation) {
  return apiRequest<DocumentTemplateView>(`/api/v1/document-templates/${templateId}`, { method: 'PUT', body: JSON.stringify(input) });
}

export function deleteDocumentTemplate(templateId: string) {
  return apiRequest<void>(`/api/v1/document-templates/${templateId}`, { method: 'DELETE' });
}
