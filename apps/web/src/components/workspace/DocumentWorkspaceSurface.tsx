import { useMemo, useState } from 'react';
import { ArrowLeft, FileText, Lock } from 'lucide-react';
import type { CommitteeDocumentView, Delegate } from '../../types.js';
import { useDocument, useDocumentContributions, useDocumentRevisions } from '../../api/document-queries.js';
import { useRunDocumentTemplates } from '../../api/template-queries.js';
import {
  DOCUMENT_TABS,
  documentEditModeLabel,
  documentStatusTone,
  toDocumentSummary,
  type DocumentTab,
} from '../../view-models/documents.js';
import { EmptyState, InlineNotice, StatusIndicator, Tabs } from '../primitives.js';
import { PrintDocumentViewer } from '../PrintDocumentViewer.js';

export type DocumentWorkspaceSurfaceProps = {
  runId: string | undefined;
  documentId: string | undefined;
  documents: CommitteeDocumentView[];
  delegates: Delegate[];
  onBack: () => void;
};

/** First-class document workspace (ui-revamp §9.6): header, status/role
 * summary, structured content, and tabs. Tabs appear only when the backend
 * exposes their data — operations/conflicts/roles render an explicit
 * unavailable state rather than invented content (§19.4). */
export function DocumentWorkspaceSurface({ runId, documentId, documents, delegates, onBack }: DocumentWorkspaceSurfaceProps) {
  const [tab, setTab] = useState<DocumentTab>('Document');

  const document = useMemo(() => documents.find((item) => item.id === documentId), [documents, documentId]);

  const detail = useDocument(runId, documentId);
  const revisions = useDocumentRevisions(runId, documentId);
  const contributions = useDocumentContributions(runId, documentId);
  const templates = useRunDocumentTemplates(runId);

  const active = detail.data ?? document;
  if (!active) {
    return (
      <div className="ws-surface ws-surface--document">
        <EmptyState icon={<FileText size={20} />} title="Document unavailable" text="The document could not be loaded or is unavailable." />
      </div>
    );
  }

  const vm = toDocumentSummary(active);
  const countryOf = (delegateId: string | null): string =>
    delegates.find((delegate) => delegate.id === delegateId)?.country ?? '—';
  const latest = revisions.data?.find((revision) => revision.revision === active.currentRevision) ?? revisions.data?.at(-1);
  const template = templates.data?.find((item) => item.documentType === active.documentType);
  const tone = documentStatusTone(active);
  const reviewPending = active.status === 'submitted';

  return (
    <div className="ws-surface ws-surface--document">
      <header className="document-workspace__header">
        <button type="button" className="btn btn--ghost btn--sm" onClick={onBack}><ArrowLeft size={14} aria-hidden="true" />All documents</button>
        <div className="document-workspace__identity">
          <h2 className="document-workspace__title">{vm.typeLabel}</h2>
          <div className="document-workspace__meta">
            <StatusIndicator
              tone={tone === 'success' ? 'success' : tone === 'danger' ? 'danger' : tone === 'warning' ? 'warning' : 'neutral'}
              label={`${vm.visibilityLabel} · ${vm.statusLabel}`}
            />
            <span className="document-workspace__fact">{vm.typeLabel} · Rev {vm.revision}</span>
            <span className="document-workspace__fact">{documentEditModeLabel(active.editMode)}</span>
            {vm.approvedFrozen ? (
              <span className="document-workspace__frozen"><Lock size={12} aria-hidden="true" /> Approved and frozen</span>
            ) : null}
            {vm.rejection ? <span className="document-workspace__rejected">Rejected: {vm.rejection.summary}</span> : null}
          </div>
        </div>
      </header>

      <Tabs
        tabs={DOCUMENT_TABS.map((id) => ({ id, label: id }))}
        active={tab}
        onChange={(id) => setTab(id as DocumentTab)}
        ariaLabel="Document sections"
      />

      <div className={`document-workspace__body${tab === 'Document' ? ' is-document-tab' : ''}`}>
        {tab === 'Document' ? (
          <div className="document-workspace__content">
            <dl className="document-workspace__facts">
              <div><dt>Owner</dt><dd>{countryOf(active.ownerDelegateId)}</dd></div>
              <div><dt>Visibility</dt><dd>{vm.visibilityLabel}</dd></div>
              <div><dt>Workflow</dt><dd>{vm.workflowLabel}</dd></div>
              <div><dt>Primary room</dt><dd>{active.primaryRoomId ? active.primaryRoomId.slice(0, 12) : '—'}</dd></div>
            </dl>
            {latest && template ? (
              <PrintDocumentViewer
                revision={latest}
                template={template}
                contributions={contributions.data ?? []}
                delegates={delegates}
                ownerDelegateId={active.ownerDelegateId}
              />
            ) : latest && templates.isLoading ? (
              <InlineNotice title="Preparing print view">Loading the run's document template snapshot…</InlineNotice>
            ) : latest ? (
              <InlineNotice title="Template snapshot unavailable" tone="warning">This run does not have a snapshot for this document type.</InlineNotice>
            ) : (
              <InlineNotice title="No committed revision content">The document has no committed revision to display.</InlineNotice>
            )}
          </div>
        ) : null}
        {tab === 'Revisions' ? (
          <div className="document-workspace__revisions">
            {revisions.isLoading ? <p className="document-workspace__muted">Loading revisions…</p> : null}
            {revisions.isError ? <InlineNotice title="Revisions unavailable" tone="warning">The revision history could not be loaded.</InlineNotice> : null}
            {(revisions.data ?? []).length === 0 && !revisions.isLoading && !revisions.isError ? (
              <InlineNotice title="No revisions">This document has no committed revisions.</InlineNotice>
            ) : null}
            {(revisions.data ?? []).map((revision) => (
              <div key={revision.revision} className="document-workspace__revision">
                <span className="document-workspace__revision-num">Rev {revision.revision}</span>
                <span className="document-workspace__revision-hash mono">{revision.contentHash.slice(0, 10)}…</span>
                {revision.revision === active.currentRevision ? <span className="document-workspace__revision-current">Current</span> : null}
              </div>
            ))}
          </div>
        ) : null}
        {tab === 'Review' ? (
          reviewPending ? (
            <InlineNotice title="Review pending" tone="info">
              This document is submitted for review. Chair approval or rejection is available from the Chair actions sheet with the exact revision expectation.
            </InlineNotice>
          ) : (
            <InlineNotice title="No review pending">This document is not in a review-pending state.</InlineNotice>
          )
        ) : null}
        {tab === 'Operations' || tab === 'Conflicts' || tab === 'Roles' ? (
          <InlineNotice title={`${tab} unavailable`}>
            The backend does not expose {tab.toLowerCase()} data for this document in the current contract. Nothing is fabricated here (§19.4).
          </InlineNotice>
        ) : null}
      </div>
    </div>
  );
}
