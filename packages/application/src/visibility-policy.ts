/**
 * Central visibility policy (audit §6 / PRIV-01 / PRIV-02).
 *
 * One authoritative answer for "who may see what" across document events,
 * document reads, delegate prompts/state inspection, and room discovery.
 * Every surface consults this module instead of encoding its own subset of
 * the privacy rules.
 *
 * Document scope semantics (locked):
 * - public:    public/spectator + delegates + operator;
 * - committee: committee participants (any roster delegate) + operator, but
 *              NOT public spectators/exports unless explicitly intended;
 * - private:   owning delegate / authorized principal + operator only.
 *
 * Transport note: the runtime/trace event model has no committee class, so
 * committee-scope events travel as delegate_private (operator stream only,
 * never the public projection). The delegate-facing read surfaces use
 * delegateCanViewDocument below instead of raw event visibility.
 */
import type { DocumentVisibilityScope } from '../../domain/src/documents.js';
import type { Visibility } from '../../contracts/src/index.js';

export interface VisibilityDocument {
  visibilityScope: DocumentVisibilityScope;
  ownerDelegateId: string | null;
  createdByDelegateId: string | null;
}

export interface VisibilityRoom {
  access: 'open' | 'invite_only';
  memberDelegateIds?: string[];
  creatorDelegateId?: string | null;
}

/** The event visibility class for a document lifecycle event.
 * 'public' scope stays public; committee/private never enter the public
 * committee stream. */
export function documentEventVisibility(document: VisibilityDocument, _actor: string | null): Extract<Visibility, 'public' | 'delegate_private'> {
  switch (document.visibilityScope) {
    case 'public':
      return 'public';
    case 'committee':
    case 'private':
      return 'delegate_private';
  }
}

/** May a delegate (or spectator with delegateId === null) view this document? */
export function delegateCanViewDocument(document: VisibilityDocument, delegateId: string | null): boolean {
  switch (document.visibilityScope) {
    case 'public':
      return true;
    case 'committee':
      // Committee participants = every roster delegate; spectators never.
      return delegateId !== null;
    case 'private':
      if (delegateId === null) return false;
      return document.ownerDelegateId === delegateId || document.createdByDelegateId === delegateId;
  }
}

/** May a delegate discover (and therefore enter/read) a deliberation room? */
export function delegateCanDiscoverRoom(room: VisibilityRoom, delegateId: string): boolean {
  if (room.access === 'open') return true;
  if (room.memberDelegateIds?.includes(delegateId)) return true;
  return room.creatorDelegateId === delegateId;
}
