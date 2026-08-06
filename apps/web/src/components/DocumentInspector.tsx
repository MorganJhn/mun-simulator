/**
 * §Phase-7 DocumentInspector — the right-rail view for a selected committee
 * document: status facts, current revision content (title + clauses), and
 * the presentation history for draft resolutions.
 */
import { useEffect, useState } from 'react';
import { FileText, X } from 'lucide-react';
import type { CommitteeDocumentRevisionView, CommitteeDocumentView, Delegate, PresentationHistoryEntry } from '../types.js';
import { request, title } from '../lib.js';

export type DocumentInspectorProps = {
  runId: string;
  document: CommitteeDocumentView;
  delegates: Delegate[];
  onClose: () => void;
};

const STATUS_LABELS: Record<string, string> = {
  draft: 'Draft',
  submitted: 'Submitted',
  approved: 'Approved',
  rejected: 'Rejected',
  returned: 'Returned for revision',
};

export function DocumentInspector({ runId, document, delegates, onClose }: DocumentInspectorProps) {
  const [revisions, setRevisions] = useState<CommitteeDocumentRevisionView[] | undefined>(undefined);
  const [presentations, setPresentations] = useState<PresentationHistoryEntry[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const [revisionRows, presentationRows] = await Promise.all([
          request<CommitteeDocumentRevisionView[]>(`/api/v2/runs/${runId}/documents/${document.id}/revisions`),
          document.documentType === 'draft_resolution'
            ? request<PresentationHistoryEntry[]>(`/api/v2/runs/${runId}/documents/${document.id}/presentations`).catch(() => [])
            : Promise.resolve([]),
        ]);
        if (!alive) return;
        setRevisions(revisionRows);
        setPresentations(presentationRows);
      } catch (caught) {
        if (alive) setError(caught instanceof Error ? caught.message : String(caught));
      }
    })();
    return () => { alive = false; };
  }, [runId, document.id, document.documentType]);

  const owner = delegates.find((item) => item.id === document.ownerDelegateId);
  const current = revisions?.find((item) => item.revision === document.currentRevision);

  return (
    <div className="inspector document-inspector">
      <div className="inspector__header">
        <div className="inspector__title-row">
          <FileText size={16} />
          <span>Document {document.id.slice(-8)}</span>
          <button type="button" className="inspector__close" onClick={onClose} aria-label="Close document inspector"><X size={15} /></button>
        </div>
        <div className="inspector__meta">
          <span className={`document-inspector__status document-inspector__status--${document.status}`}>{STATUS_LABELS[document.status] ?? document.status}</span>
          <span className="inspector__muted">{title(document.documentType)}{document.editMode === 'frozen' ? ' · frozen' : ''}</span>
        </div>
      </div>
      <div className="inspector__body">
        <dl className="document-inspector__facts">
          <div><dt>Revision</dt><dd>{document.currentRevision}{document.submittedRevision !== null ? ` (submitted ${document.submittedRevision})` : ''}</dd></div>
          <div><dt>Owner</dt><dd>{owner ? owner.country : '—'}</dd></div>
          <div><dt>Created</dt><dd>Step {document.createdStepSeq}</dd></div>
          {document.rejectionCode ? <div><dt>Rejection</dt><dd>{document.rejectionCode}{document.rejectionSummary ? ` — ${document.rejectionSummary}` : ''}</dd></div> : null}
        </dl>
        {error ? <p className="document-inspector__error">{error}</p> : null}
        {current ? (
          <div className="document-inspector__content">
            <h4 className="document-inspector__title">{current.content.title}</h4>
            {current.content.topic && current.content.topic !== current.content.title ? <p className="document-inspector__topic">{current.content.topic}</p> : null}
            {current.content.preambulatoryClauses.length > 0 ? (
              <div className="document-inspector__clauses">
                <h5>Preambulatory</h5>
                {current.content.preambulatoryClauses.map((clause) => <p key={clause.id} className="document-inspector__clause">{clause.text}</p>)}
              </div>
            ) : null}
            {current.content.operativeClauses.length > 0 ? (
              <div className="document-inspector__clauses">
                <h5>Operative</h5>
                {current.content.operativeClauses.map((clause, index) => <p key={clause.id} className="document-inspector__clause"><span className="document-inspector__clause-index">{index + 1}.</span> {clause.text}</p>)}
              </div>
            ) : null}
          </div>
        ) : null}
        {presentations && presentations.length > 0 ? (
          <div className="document-inspector__presentations">
            <h5>Presentations</h5>
            {presentations.map((entry) => (
              <p key={entry.sessionId} className="document-inspector__presentation">
                {title(entry.stage)} ({entry.status}){entry.committed.length > 0 ? ` — revision ${entry.committed.map((item) => item.revision).join(', ')}` : ''}
              </p>
            ))}
          </div>
        ) : null}
        {revisions && revisions.length > 1 ? <p className="inspector__muted">{revisions.length} revisions total</p> : null}
      </div>
    </div>
  );
}
