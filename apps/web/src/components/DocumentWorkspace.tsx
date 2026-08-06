import type { SubstreamDocument, SubstreamSummary } from '../types.js';
import { InlineNotice } from './primitives.js';
import '../styles/substreams.css';

export type DocumentWorkspaceProps = {
  document: SubstreamDocument | undefined;
  room: SubstreamSummary;
};

/** Working-paper workspace summary: title, topic, current revision, and the
 * primary-room note. Accepted document operations are committed atomically
 * with their owning step, so the room detail carries only the revision
 * counter, not the operation list. */
export function DocumentWorkspace({ document, room }: DocumentWorkspaceProps) {
  if (!document) {
    return <InlineNotice title="No working paper">This room has no linked document yet.</InlineNotice>;
  }
  const isPrimary = document.primaryRoomId === room.id;
  return (
    <div className="substream-document">
      <span className="substream-document__title">{document.title}</span>
      <span className="substream-document__topic">{document.topic}</span>
      <span className="substream-document__meta">
        <span>Revision {document.currentRevision}</span>
        <span>{isPrimary ? 'Primary workspace of this room' : 'Shared working paper'}</span>
      </span>
    </div>
  );
}
