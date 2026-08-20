import { useMemo } from 'react';
import { ChevronRight } from 'lucide-react';
import { FilesIcon } from '@phosphor-icons/react/dist/csr/Files';
import type { CommitteeDocumentView, Delegate } from '../../types.js';
import { documentStatusTone, toDocumentSummary } from '../../view-models/documents.js';
import { prefetchDocument } from '../../api/workspace-queries.js';
import { SkeletonRows, StatusIndicator } from '../primitives.js';
import { WorkspaceQuietState } from './WorkspaceQuietState.js';

export type DocumentsSurfaceProps = {
  documents: CommitteeDocumentView[];
  delegates: Delegate[];
  onSelectDocument: (documentId: string) => void;
  isLoading?: boolean;
  runId?: string | undefined;
};

/** Documents landing surface (ui-revamp §9.5): grouped dense rows with
 * status, revision, visibility, sponsors — a first-class workspace, not a
 * left-rail list. Public View renders only backend-visible documents. */
export function DocumentsSurface({ documents, delegates, onSelectDocument, isLoading, runId }: DocumentsSurfaceProps) {
  const groups = useMemo(() => {
    const byStatus = new Map<string, CommitteeDocumentView[]>();
    for (const document of documents) {
      const key = document.status === 'approved' ? 'Approved' : document.status === 'submitted' ? 'Review pending' : document.status === 'rejected' ? 'Rejected' : 'Working papers';
      const list = byStatus.get(key);
      if (list) list.push(document);
      else byStatus.set(key, [document]);
    }
    const order = ['Approved', 'Review pending', 'Working papers', 'Rejected'];
    return [...byStatus.entries()].sort((a, b) => {
      const ai = order.indexOf(a[0]);
      const bi = order.indexOf(b[0]);
      return (ai === -1 ? order.length : ai) - (bi === -1 ? order.length : bi);
    });
  }, [documents]);

  const countryOf = (delegateId: string | null): string =>
    delegates.find((delegate) => delegate.id === delegateId)?.country ?? '—';

  if (isLoading) {
    return (
      <div className="ws-surface ws-surface--documents">
        <SkeletonRows rows={5} />
      </div>
    );
  }

  if (documents.length === 0) {
    return (
      <div className="ws-surface ws-surface--documents">
        <WorkspaceQuietState
          icon={<FilesIcon size={22} weight="duotone" />}
          title="No committee documents yet"
          description="Drafts, submitted papers, and approved documents will enter this ledger automatically."
          trigger="A delegate creates a working paper"
        />
      </div>
    );
  }

  return (
    <div className="ws-surface ws-surface--documents">
      {groups.map(([label, docs]) => (
        <section key={label} className="documents-surface__group" aria-label={label}>
          <h3 className="documents-surface__group-label">{label} ({docs.length})</h3>
          <div className="documents-surface__list">
            {docs.map((document) => {
              const vm = toDocumentSummary(document);
              const tone = documentStatusTone(document);
              return (
                <button key={document.id} type="button" className="documents-surface__row" onClick={() => onSelectDocument(document.id)} onMouseEnter={() => { if (runId) prefetchDocument(runId, document.id); }}>
                  <div className="documents-surface__identity">
                    <span className="documents-surface__title">{vm.typeLabel}</span>
                    <span className="documents-surface__type">{vm.workflowLabel} · created step {document.createdStepSeq}</span>
                  </div>
                  <div className="documents-surface__meta">
                    <StatusIndicator
                      tone={tone === 'success' ? 'success' : tone === 'danger' ? 'danger' : tone === 'warning' ? 'warning' : tone === 'private' ? 'warning' : 'neutral'}
                      label={tone === 'private' ? `Private · ${vm.statusLabel}` : vm.statusLabel}
                    />
                    <span className="documents-surface__revision">Rev {vm.revision}{vm.submittedRevision !== null ? ` · submitted ${vm.submittedRevision}` : ''}</span>
                    {vm.approvedFrozen ? <span className="documents-surface__frozen">Frozen</span> : null}
                    <span className="documents-surface__owner">{countryOf(document.ownerDelegateId)}</span>
                  </div>
                  <ChevronRight size={15} className="documents-surface__chevron" aria-hidden="true" />
                </button>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
