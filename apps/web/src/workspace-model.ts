import type { ApiView } from './api/client.js';

/** Workspace surface state (ui-revamp §7.2): Proceedings, Substreams, and
 * Documents are modes of the same Committee workspace — never separate apps
 * and never a bottom panel. */
export type WorkspaceSurface =
  | { kind: 'proceedings' }
  | { kind: 'substream_lobby' }
  | { kind: 'substream'; roomId: string }
  | { kind: 'documents' }
  | { kind: 'document'; documentId: string };

/** Inspector selection (ui-revamp §7.3): routing never infers meaning from a
 * generic id. Selection and surface are separate concerns. */
export type InspectorSelection =
  | { kind: 'activity'; activityId: string }
  | { kind: 'delegate'; delegateId: string }
  | { kind: 'public_event'; eventId: string }
  | { kind: 'step'; stepId: string }
  | { kind: 'motion'; motionId: string }
  | { kind: 'substream'; roomId: string }
  | { kind: 'document'; documentId: string }
  | { kind: 'participation'; opportunityId: string }
  | { kind: 'sessions' }
  | { kind: 'none' };

export type WorkspaceSurfaceAction =
  | { type: 'open_proceedings' }
  | { type: 'open_substream_lobby' }
  | { type: 'open_substream'; roomId: string }
  | { type: 'open_documents' }
  | { type: 'open_document'; documentId: string }
  | { type: 'back' }
  | { type: 'reset' };

/** Pure surface reducer — unit tested (ui-revamp §25.1). */
export function workspaceSurfaceReducer(state: WorkspaceSurface, action: WorkspaceSurfaceAction): WorkspaceSurface {
  switch (action.type) {
    case 'open_proceedings':
      return { kind: 'proceedings' };
    case 'open_substream_lobby':
      return { kind: 'substream_lobby' };
    case 'open_substream':
      return { kind: 'substream', roomId: action.roomId };
    case 'open_documents':
      return { kind: 'documents' };
    case 'open_document':
      return { kind: 'document', documentId: action.documentId };
    case 'back':
      if (state.kind === 'substream') return { kind: 'substream_lobby' };
      if (state.kind === 'document') return { kind: 'documents' };
      return { kind: 'proceedings' };
    case 'reset':
      return { kind: 'proceedings' };
  }
}

/** Inspector kinds that may not stay open in Public View (ui-revamp §7.7):
 * activity traces, delegates, steps, rooms, private documents, participation.
 * Public events and motions are public-record objects. */
const PRIVATE_INSPECTOR_KINDS: Record<string, true> = {
  activity: true,
  delegate: true,
  step: true,
  substream: true,
  document: true,
  participation: true,
};

/** Public View selection clearing — pure, unit tested (§7.7, §24.5). */
export function clearPrivateSelection(selection: InspectorSelection, view: ApiView): InspectorSelection {
  if (view !== 'public') return selection;
  return selection.kind !== 'none' && PRIVATE_INSPECTOR_KINDS[selection.kind] === true ? { kind: 'none' } : selection;
}

/** Public View surface forcing (§7.7): private surfaces collapse to a
 * public-safe surface (proceedings; the documents surface renders only
 * backend-visible documents). */
export function publicSafeSurface(surface: WorkspaceSurface, view: ApiView): WorkspaceSurface {
  if (view !== 'public') return surface;
  if (surface.kind === 'substream_lobby' || surface.kind === 'substream') return { kind: 'proceedings' };
  if (surface.kind === 'document') return { kind: 'documents' };
  return surface;
}

/** The inspector selection implied by a workspace surface, when opening a
 * surface should also select it (ui-revamp §7.3: selecting a room may open
 * the room surface). Returns 'none' for surfaces with no inspector object. */
export function inspectorSelectionForSurface(surface: WorkspaceSurface): InspectorSelection {
  switch (surface.kind) {
    case 'substream':
      return { kind: 'substream', roomId: surface.roomId };
    case 'document':
      return { kind: 'document', documentId: surface.documentId };
    default:
      return { kind: 'none' };
  }
}

/** Humanized surface label for the workspace header. */
export function surfaceLabel(surface: WorkspaceSurface): string {
  switch (surface.kind) {
    case 'proceedings':
      return 'Proceedings';
    case 'substream_lobby':
      return 'Substreams';
    case 'substream':
      return 'Substream room';
    case 'documents':
      return 'Documents';
    case 'document':
      return 'Document workspace';
  }
}
