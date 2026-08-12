/**
 * Committee document domain model (§ Phase 3 — collaborative document
 * foundation).
 *
 * Documents are immutable-revision, operation-based: content only ever
 * changes by committing a new revision produced from a settled batch of
 * document operations. This module holds the read model, the phase-lock
 * policy, role rules, and status transitions — pure, no I/O.
 */
import type { StructuredDocumentContent } from './document-templates.js';
export type CommitteeDocumentType = 'position_paper' | 'working_paper' | 'draft_resolution';

export type CommitteeDocumentStatus =
  | 'draft'
  | 'active'
  | 'consolidating'
  | 'submitted'
  | 'approved'
  | 'rejected'
  | 'withdrawn'
  | 'superseded';

export type DocumentEditMode =
  | 'editable'
  | 'comments_only'
  | 'read_only'
  | 'frozen';

/** Who may see the document. Private = owner + operators only. */
export type DocumentVisibilityScope = 'public' | 'committee' | 'private';

/** Which workflow governs the document (position papers never convert). */
export type DocumentWorkflowKind = 'standard' | 'position_paper';

export interface ResolutionSubclause {
  id: string;
  orderKey: string;
  text: string;
  revision: number;
}

export interface ResolutionClause {
  id: string;
  kind: 'preambulatory' | 'operative';
  orderKey: string;
  text: string;
  revision: number;
  subclauses: ResolutionSubclause[];
}

export interface ResolutionDocumentContent {
  title: string;
  topic: string;
  preambulatoryClauses: ResolutionClause[];
  operativeClauses: ResolutionClause[];
}

export interface DocumentBranchHeadView {
  runId: string;
  branchId: string;
  documentId: string;
  status: CommitteeDocumentStatus;
  editMode: DocumentEditMode;
  /** Resolved from the head revision's immutable content (branch-correct —
   * title/topic are branch state carried by the head's revision pointer). */
  title: string;
  topic: string;
  currentRevision: number;
  submittedRevision: number | null;
  submittedContentHash: string | null;
  submittedStepId: string | null;
  reviewedStepId: string | null;
  approvedStepId: string | null;
  rejectionCode: string | null;
  rejectionSummary: string | null;
  assignedSymbol: string | null;
  updatedAt: string;
}

export interface CommitteeDocumentView {
  id: string;
  runId: string;
  documentType: CommitteeDocumentType;
  status: CommitteeDocumentStatus;
  editMode: DocumentEditMode;
  ownerDelegateId: string | null;
  primaryRoomId: string | null;
  currentRevision: number;
  submittedRevision: number | null;
  submittedContentHash: string | null;
  createdByDelegateId: string;
  createdStepSeq: number;
  createdAt: string;
  updatedAt: string;
  visibilityScope: DocumentVisibilityScope;
  workflowKind: DocumentWorkflowKind;
  rejectionCode: string | null;
  rejectionSummary: string | null;
  /** v2 Task 4: mutable branch fields ride the active branch head. */
  assignedSymbol: string | null;
  submittedStepId: string | null;
  reviewedStepId: string | null;
  approvedStepId: string | null;
}

export interface CommitteeDocumentRevisionView {
  id: string;
  documentId: string;
  revision: number;
  parentRevision: number | null;
  content: ResolutionDocumentContent;
  contentHash: string;
  settlementCycle: number | null;
  committedStepId: string | null;
  createdAt: string;
  /** Canonical template projection consumed by external agents and the
   * print viewer. Legacy clause fields remain the settlement substrate. */
  structuredContent?: StructuredDocumentContent;
}

/** Document roles beyond the owner (owner lives in owner_delegate_id). */
export type DocumentRole = 'sponsor' | 'signatory';

// ---------------------------------------------------------------------------
// Phase-lock policy (§ Phase 3)
// ---------------------------------------------------------------------------

export interface DocumentLockPolicy {
  editableContexts: Set<'preparation' | 'unmoderated_caucus' | 'document_consolidation'>;
  submittedRevisionPolicy: 'immutable';
  approvedDraftResolutionPolicy: 'frozen';
}

export const DEFAULT_DOCUMENT_LOCK_POLICY: DocumentLockPolicy = {
  editableContexts: new Set(['preparation', 'unmoderated_caucus', 'document_consolidation']),
  submittedRevisionPolicy: 'immutable',
  approvedDraftResolutionPolicy: 'frozen',
};

export interface EditModeInput {
  document: Pick<CommitteeDocumentView, 'documentType' | 'status'>;
  context: string;
  finalCycle: boolean;
  isSponsor: boolean;
}

/** § Phase 3: the authoritative edit-mode mapping. The backend enforces it;
 * UI controls are never the gate. */
export function editModeFor(input: EditModeInput): DocumentEditMode {
  if (input.document.documentType === 'draft_resolution' && input.document.status === 'approved') {
    return 'frozen';
  }
  if (input.document.status === 'submitted') {
    return 'read_only';
  }
  if (input.context === 'document_consolidation' && input.isSponsor) {
    return 'editable';
  }
  if (input.context === 'unmoderated_caucus') {
    return input.finalCycle && !input.isSponsor ? 'comments_only' : 'editable';
  }
  if (input.document.documentType === 'position_paper' && input.context === 'preparation') {
    return 'editable';
  }
  return 'comments_only';
}

// ---------------------------------------------------------------------------
// Status transitions
// ---------------------------------------------------------------------------

const STATUS_TRANSITIONS: Record<CommitteeDocumentStatus, ReadonlySet<CommitteeDocumentStatus>> = {
  draft: new Set(['active', 'consolidating', 'submitted', 'withdrawn']),
  active: new Set(['consolidating', 'submitted', 'withdrawn']),
  consolidating: new Set(['active', 'submitted', 'withdrawn']),
  submitted: new Set(['approved', 'rejected', 'active']), // 'active' = revisable rejection
  approved: new Set(['superseded']),
  rejected: new Set(['active', 'withdrawn']),
  withdrawn: new Set(),
  superseded: new Set(),
};

/** § Phase 3: submissions and approvals are irreversible once applied; a
 * rejected (revisable) candidate may return to active drafting. */
export function canTransitionStatus(from: CommitteeDocumentStatus, to: CommitteeDocumentStatus): boolean {
  return STATUS_TRANSITIONS[from]?.has(to) ?? false;
}

export function defaultStatusFor(_documentType: CommitteeDocumentType): CommitteeDocumentStatus {
  return 'draft';
}

export function defaultVisibilityFor(documentType: CommitteeDocumentType): DocumentVisibilityScope {
  switch (documentType) {
    case 'position_paper':
      return 'private';
    case 'working_paper':
      return 'committee';
    case 'draft_resolution':
      return 'public';
  }
}

export function defaultWorkflowFor(documentType: CommitteeDocumentType): DocumentWorkflowKind {
  return documentType === 'position_paper' ? 'position_paper' : 'standard';
}

// ---------------------------------------------------------------------------
// Role rules
// ---------------------------------------------------------------------------

export interface RoleChangeInput {
  documentType: CommitteeDocumentType;
  role: DocumentRole;
  action: 'add' | 'remove';
}

export type RoleChangeValidation =
  | { ok: true }
  | { ok: false; code: string; message: string };

/** § Phase 3: position papers have one owner and no sponsors or signatories;
 * they are never converted into draft resolutions. */
export function validateRoleChange(input: RoleChangeInput): RoleChangeValidation {
  if (input.documentType === 'position_paper') {
    return { ok: false, code: 'position_paper_roles_prohibited', message: 'Position papers have one owner and no sponsors or signatories.' };
  }
  return { ok: true };
}
