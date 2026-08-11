import { useMemo } from 'react';
import { Files, GitBranch, MessagesSquare, ScrollText } from 'lucide-react';
import type { CommitteeDocumentView, SubstreamSummary } from '../../types.js';
import type { WorkspaceSurface } from '../../workspace-model.js';

export type WorkspaceResourceNavProps = {
  surface: WorkspaceSurface;
  onNavigate: (surface: WorkspaceSurface) => void;
  substreams: SubstreamSummary[];
  documents: CommitteeDocumentView[];
};

/** Compact resource switcher inside the Committee workspace (ui-revamp §8.4):
 * Proceedings | Substreams | Documents — local navigation, never a generic
 * route sidebar. Counts are context-sensitive quick items, not a dashboard. */
export function WorkspaceResourceNav({ surface, onNavigate, substreams, documents }: WorkspaceResourceNavProps) {
  const activeRooms = useMemo(() => substreams.filter((room) => room.status === 'active').length, [substreams]);
  const reviewPending = useMemo(() => documents.filter((document) => document.status === 'submitted').length, [documents]);

  const items: Array<{ key: string; label: string; icon: React.ReactNode; count?: number | undefined; active: boolean; go: WorkspaceSurface }> = [
    { key: 'journey', label: 'Journey', icon: <GitBranch size={14} aria-hidden="true" />, active: surface.kind === 'journey', go: { kind: 'journey' } },
    { key: 'proceedings', label: 'Proceedings', icon: <ScrollText size={14} aria-hidden="true" />, active: surface.kind === 'proceedings', go: { kind: 'proceedings' } },
    {
      key: 'substreams',
      label: 'Substreams',
      icon: <MessagesSquare size={14} aria-hidden="true" />,
      count: activeRooms > 0 ? activeRooms : undefined,
      active: surface.kind === 'substream_lobby' || surface.kind === 'substream',
      go: { kind: 'substream_lobby' },
    },
    {
      key: 'documents',
      label: 'Documents',
      icon: <Files size={14} aria-hidden="true" />,
      count: reviewPending > 0 ? reviewPending : undefined,
      active: surface.kind === 'documents' || surface.kind === 'document',
      go: { kind: 'documents' },
    },
  ];

  return (
    <nav className="ws-resource-nav" aria-label="Workspace surfaces">
      <div className="ws-section__label">Resources</div>
      <div className="ws-resource-nav__list" role="tablist" aria-label="Committee resources">
        {items.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={item.active}
            className={`ws-resource-nav__item${item.active ? ' is-active' : ''}`}
            onClick={() => onNavigate(item.go)}
          >
            <span className="ws-resource-nav__icon">{item.icon}</span>
            <span className="ws-resource-nav__label">{item.label}</span>
            {item.count !== undefined ? <span className="ws-resource-nav__count">{item.count} active</span> : null}
          </button>
        ))}
      </div>
    </nav>
  );
}
