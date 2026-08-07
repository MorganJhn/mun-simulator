import { ChevronRight } from 'lucide-react';
import type { WorkspaceSurface } from '../../workspace-model.js';
import { surfaceLabel } from '../../workspace-model.js';

export type WorkspaceHeaderProps = {
  surface: WorkspaceSurface;
  /** Concise status line, e.g. "Live · Session 2 · Consultation of the Whole". */
  status?: string | undefined;
  primaryActions?: React.ReactNode;
  secondaryActions?: React.ReactNode;
};

/** Shared workspace header (ui-revamp §9.1): breadcrumb/surface label,
 * surface title, concise status, primary actions. Never repeats the global
 * application title. */
export function WorkspaceHeader({ surface, status, primaryActions, secondaryActions }: WorkspaceHeaderProps) {
  return (
    <header className="ws-header">
      <div className="ws-header__identity">
        <div className="ws-header__crumb">{surfaceLabel(surface)}</div>
        <div className="ws-header__title-row">
          <h2 className="ws-header__title">{surfaceTitle(surface)}</h2>
          {status ? <span className="ws-header__status">{status}</span> : null}
        </div>
      </div>
      <div className="ws-header__actions">
        {primaryActions}
        {secondaryActions}
      </div>
    </header>
  );
}

function surfaceTitle(surface: WorkspaceSurface): string {
  switch (surface.kind) {
    case 'proceedings':
      return 'Committee proceedings';
    case 'substream_lobby':
      return 'Deliberation substreams';
    case 'substream':
      return 'Negotiation room';
    case 'documents':
      return 'Committee documents';
    case 'document':
      return 'Document workspace';
  }
}
