import type { CommitteeDocumentView } from '../types.js';

/** Document status/edit-mode labels (ui-revamp §14.1). Pure — unit tested. */

const STATUS_LABEL: Record<string, string> = {
  draft: 'Draft',
  submitted: 'Submitted',
  approved: 'Approved',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
};

export function documentStatusLabel(status: string | undefined): string {
  return STATUS_LABEL[status ?? ''] ?? status?.replaceAll('_', ' ') ?? '—';
}

const EDIT_MODE_LABEL: Record<string, string> = {
  editable: 'Editable',
  read_only: 'Read only',
  frozen: 'Frozen',
};

export function documentEditModeLabel(editMode: string | undefined): string {
  return EDIT_MODE_LABEL[editMode ?? ''] ?? editMode?.replaceAll('_', ' ') ?? '—';
}

/** §audit WEB-06: the authoritative three-state visibility scope. Every
 * non-public document is NOT "Private" — committee scope is its own state.
 */
export function documentScopeLabel(scope: CommitteeDocumentView['visibilityScope']): string {
  return scope === 'public' ? 'Public' : scope === 'committee' ? 'Committee' : 'Private';
}

export type DocumentTone = 'neutral' | 'success' | 'warning' | 'danger' | 'private';

/** Status tone for badges: approved=success, rejected=danger, private scope
 * uses the private tone; submitted is a warning (pending review). */
export function documentStatusTone(document: Pick<CommitteeDocumentView, 'status' | 'visibilityScope'>): DocumentTone {
  if (document.visibilityScope === 'private') return 'private';
  switch (document.status) {
    case 'approved':
      return 'success';
    case 'rejected':
      return 'danger';
    case 'submitted':
      return 'warning';
    default:
      return 'neutral';
  }
}

export type DocumentSummaryVm = {
  id: string;
  documentType: string;
  typeLabel: string;
  statusLabel: string;
  editModeLabel: string;
  revision: number;
  submittedRevision: number | null;
  approvedFrozen: boolean;
  visibilityLabel: string;
  workflowLabel: string;
  rejection: { code: string; summary: string } | null;
};

/** Dense documents-landing row model (§9.5). */
export function toDocumentSummary(document: CommitteeDocumentView): DocumentSummaryVm {
  return {
    id: document.id,
    documentType: document.documentType,
    typeLabel: document.documentType.replaceAll('_', ' '),
    statusLabel: documentStatusLabel(document.status),
    editModeLabel: documentEditModeLabel(document.editMode),
    revision: document.currentRevision,
    submittedRevision: document.submittedRevision,
    approvedFrozen: document.status === 'approved' && document.editMode === 'frozen',
    visibilityLabel: documentScopeLabel(document.visibilityScope),
    workflowLabel: document.workflowKind.replaceAll('_', ' ') || '—',
    rejection: document.rejectionCode ? { code: document.rejectionCode, summary: document.rejectionSummary ?? '' } : null,
  };
}

export const DOCUMENT_TABS = ['Document', 'Revisions', 'Operations', 'Conflicts', 'Roles', 'Review'] as const;
export type DocumentTab = (typeof DOCUMENT_TABS)[number];
